/**
 * Cloudflare Pages Function: /api/support/notify
 * Transactional email notification handler for support ticket events
 *
 * Security (SEC-06, SEC-07, SEC-10, SEC-15, SEC-20, SEC-24):
 * - Dormant by default (`SUPPORT_EMAIL_ENABLED !== 'true'`).
 * - Strict CORS allowlist (never reflects arbitrary Origin).
 * - Cryptographic Firebase Auth ID Token verification via Web Crypto & Google JWKs.
 * - Authoritative staff verification via `/admins/{uid}` in named Firestore database.
 * - Authoritative ticket & recipient email lookup directly from Firestore `/supportTickets/{ticketId}`
 *   (NEVER trusts client-supplied email recipients or ticket metadata).
 * - Strict HTTPS + `*.zoho.*` hostname allowlist for Zoho OAuth/Mail REST endpoints + fetch timeouts.
 * - Per-UID/IP rate limiting + persistent cross-instance deduplication in the named Firestore database.
 * - Structured redacted logging + request correlation ID (`X-Request-Id`).
 */

import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  fetchAuthoritativeSupportTicketViaFirestoreRest,
  getFirestoreRestBaseUrl,
  requireSupportCaller,
  verifyAdminInFirestoreRest
} from '../../../src/lib/serverAuth';
import {
  buildCorsHeaders,
  handleCorsPreflight,
  readBoundedJsonBody,
  type CorsEnvConfig
} from '../../../src/lib/serverCors';
import { validateZohoEndpointUrl } from '../../../src/lib/envSecurity';
import {
  DEFAULT_SUPPORT_NOTIFY_LIMITS,
  extractSafeClientIp,
  IsolateRateLimiterRegistry,
  resolveRateLimitConfigFromEnv,
  type CloudflareKvNamespaceLike,
  type RateLimitRuleConfig
} from '../../../src/lib/rateLimiter';
import {
  createSafeHttpErrorPayload,
  createSecureLogger,
  getOrCreateRequestId
} from '../../../src/lib/secureLogger';

interface Env extends CorsEnvConfig {
  FIREBASE_PROJECT_ID?: string;
  FIRESTORE_DATABASE_ID?: string;
  FIREBASE_API_KEY?: string;
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  RATE_LIMIT_KV?: CloudflareKvNamespaceLike;
  ZOHO_CLIENT_ID?: string;
  ZOHO_CLIENT_SECRET?: string;
  ZOHO_REFRESH_TOKEN?: string;
  ZOHO_MAIL_ACCOUNT_ID?: string;
  ZOHO_REGION?: string;
  ZOHO_ACCOUNTS_URL?: string;
  ZOHO_MAIL_API_BASE?: string;
  ZOHO_MAIL_FROM?: string;
  ZOHO_SUPPORT_INBOX?: string;
  SUPPORT_EMAIL_ENABLED?: string;
  [key: string]: any;
}

interface EventContext<Env, P extends string = any, Data = any> {
  request: Request;
  functionPath: string;
  waitUntil: (promise: Promise<any>) => void;
  next: (input?: Request | string, init?: RequestInit) => Promise<Response>;
  env: Env;
  params: Record<P, string | string[]>;
  data: Data;
}

export type PagesFunction<
  Env = unknown,
  Params extends string = any,
  Data extends Record<string, unknown> = Record<string, unknown>
> = (context: EventContext<Env, Params, Data>) => Response | Promise<Response>;

const OFFICIAL_SUPPORT_EMAIL = 'info@la3ibkw.com';
const MAX_SUPPORT_PAYLOAD_BYTES = 64 * 1024;
const ALLOWED_EVENTS = new Set(['ticket_created', 'user_reply', 'support_reply', 'ticket_resolved']);
const VALID_EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}$/;
const ZOHO_FETCH_TIMEOUT_MS = 10_000;

const logger = createSecureLogger('cf:support-notify');

// In-memory cache for fast layer-1 deduplication per edge worker instance
const edgeDeduplicationMap = new Map<string, number>();

const supportRateLimiterRegistry = new IsolateRateLimiterRegistry();
let testBaseSupportRules: Partial<RateLimitRuleConfig> | undefined;

export function _resetSupportNotifyStateForTests(customRules?: Partial<RateLimitRuleConfig>): void {
  edgeDeduplicationMap.clear();
  testBaseSupportRules = customRules ? { ...customRules } : undefined;
  supportRateLimiterRegistry.resetForTests();
}

function sanitizeEmailAddress(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\r\n\u0000]/g, '').trim();
  if (!VALID_EMAIL_RE.test(cleaned)) return null;
  return cleaned;
}

function sanitizeHeaderLine(raw: string | undefined, maxLen = 180): string {
  return String(raw || '')
    .replace(/[\r\n\u0000]/g, ' ')
    .trim()
    .slice(0, maxLen);
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = ZOHO_FETCH_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function checkPersistentDeduplication(
  projectId: string,
  databaseId: string,
  token: string,
  dedupId: string,
  ticketId: string,
  userId: string,
  event: string,
  requestId: string
): Promise<{ isDuplicate: boolean }> {
  const now = Date.now();
  const lastTime = edgeDeduplicationMap.get(dedupId);
  if (lastTime && now - lastTime < 15000) {
    return { isDuplicate: true };
  }
  edgeDeduplicationMap.set(dedupId, now);
  if (edgeDeduplicationMap.size > 2000) {
    for (const [k, ts] of edgeDeduplicationMap.entries()) {
      if (now - ts > 60000) edgeDeduplicationMap.delete(k);
    }
  }

  try {
    const baseUrl = getFirestoreRestBaseUrl(projectId, databaseId);
    const firestoreUrl = `${baseUrl}/supportNotifications/${encodeURIComponent(dedupId)}`;

    const checkRes = await fetch(firestoreUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });

    if (checkRes.ok) {
      return { isDuplicate: true };
    }

    await fetch(`${baseUrl}/supportNotifications?documentId=${encodeURIComponent(dedupId)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        fields: {
          id: { stringValue: dedupId },
          ticketId: { stringValue: ticketId },
          userId: { stringValue: userId },
          event: { stringValue: event },
          createdAt: { stringValue: new Date().toISOString() }
        }
      })
    });

    return { isDuplicate: false };
  } catch (err) {
    logger.warn('persistent_dedup_check_notice', { ticketId, event, error: err }, requestId);
    return { isDuplicate: false };
  }
}

/* ==========================================================================
 * Zoho Mail REST API & OAuth 2.0 Integration (Dormant unless enabled)
 * ========================================================================== */

let cachedZohoAccessToken: string | null = null;
let zohoTokenExpiresAt = 0;
let cachedZohoAccountId: string | null = null;

export function resolveValidatedZohoEndpoints(env: Env):
  | { ok: true; accountsUrl: string; mailApiBase: string }
  | { ok: false; error: string } {
  if (env.ZOHO_ACCOUNTS_URL || env.ZOHO_MAIL_API_BASE) {
    const accCheck = validateZohoEndpointUrl(env.ZOHO_ACCOUNTS_URL, 'ZOHO_ACCOUNTS_URL');
    const mailCheck = validateZohoEndpointUrl(env.ZOHO_MAIL_API_BASE, 'ZOHO_MAIL_API_BASE');
    if (!accCheck.valid || !accCheck.normalizedUrl || !mailCheck.valid || !mailCheck.normalizedUrl) {
      return {
        ok: false,
        error: accCheck.reason || mailCheck.reason || 'Invalid Zoho HTTPS endpoint configuration.'
      };
    }
    return {
      ok: true,
      accountsUrl: accCheck.normalizedUrl,
      mailApiBase: mailCheck.normalizedUrl
    };
  }

  const region = (env.ZOHO_REGION || 'com').toLowerCase().trim();
  switch (region) {
    case 'eu':
      return { ok: true, accountsUrl: 'https://accounts.zoho.eu', mailApiBase: 'https://mail.zoho.eu/api' };
    case 'in':
      return { ok: true, accountsUrl: 'https://accounts.zoho.in', mailApiBase: 'https://mail.zoho.in/api' };
    case 'com.au':
    case 'au':
      return { ok: true, accountsUrl: 'https://accounts.zoho.com.au', mailApiBase: 'https://mail.zoho.com.au/api' };
    case 'com.sa':
    case 'sa':
    case 'me':
      return { ok: true, accountsUrl: 'https://accounts.zoho.com.sa', mailApiBase: 'https://mail.zoho.com.sa/api' };
    case 'ca':
      return { ok: true, accountsUrl: 'https://accounts.zoho.ca', mailApiBase: 'https://mail.zoho.ca/api' };
    case 'jp':
      return { ok: true, accountsUrl: 'https://accounts.zoho.jp', mailApiBase: 'https://mail.zoho.jp/api' };
    case 'com':
    default:
      return { ok: true, accountsUrl: 'https://accounts.zoho.com', mailApiBase: 'https://mail.zoho.com/api' };
  }
}

async function getZohoAccessToken(env: Env, accountsUrl: string): Promise<string | null> {
  const clientId = env.ZOHO_CLIENT_ID;
  const clientSecret = env.ZOHO_CLIENT_SECRET;
  const refreshToken = env.ZOHO_REFRESH_TOKEN;

  if (!clientId || !clientSecret || !refreshToken) {
    return null;
  }

  const now = Date.now();
  if (cachedZohoAccessToken && zohoTokenExpiresAt > now + 300000) {
    return cachedZohoAccessToken;
  }

  const tokenUrl = `${accountsUrl}/oauth/v2/token`;

  try {
    const params = new URLSearchParams();
    params.append('refresh_token', refreshToken);
    params.append('client_id', clientId);
    params.append('client_secret', clientSecret);
    params.append('grant_type', 'refresh_token');

    const res = await fetchWithTimeout(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    });

    if (!res.ok) {
      return null;
    }

    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      return null;
    }

    cachedZohoAccessToken = data.access_token;
    const expiresInSeconds = typeof data.expires_in === 'number' ? data.expires_in : 3600;
    zohoTokenExpiresAt = now + expiresInSeconds * 1000;

    return cachedZohoAccessToken;
  } catch {
    return null;
  }
}

async function getZohoAccountId(
  env: Env,
  mailApiBase: string,
  accessToken: string,
  fromAddress: string
): Promise<string | null> {
  if (env.ZOHO_MAIL_ACCOUNT_ID) {
    return env.ZOHO_MAIL_ACCOUNT_ID.trim();
  }

  if (cachedZohoAccountId) {
    return cachedZohoAccountId;
  }

  const accountsEndpoint = `${mailApiBase}/accounts`;

  try {
    const res = await fetchWithTimeout(accountsEndpoint, {
      method: 'GET',
      headers: {
        Authorization: `Zoho-oauthtoken ${accessToken}`,
        Accept: 'application/json'
      }
    });

    if (!res.ok) return null;

    const data = (await res.json()) as {
      data?: Array<{ accountId?: string; primaryEmailAddress?: string }>;
    };

    if (data.data && Array.isArray(data.data) && data.data.length > 0) {
      const matched =
        data.data.find((a) => (a.primaryEmailAddress || '').toLowerCase() === fromAddress.toLowerCase()) ||
        data.data[0];

      if (matched && matched.accountId) {
        cachedZohoAccountId = String(matched.accountId);
        return cachedZohoAccountId;
      }
    }

    return null;
  } catch {
    return null;
  }
}

async function sendZohoMailRestEmail(
  env: Env,
  params: {
    to: string;
    from: string;
    subject: string;
    html: string;
    replyTo?: string;
  },
  requestId: string
): Promise<{ success: boolean; message?: string }> {
  const endpoints = resolveValidatedZohoEndpoints(env);
  if (!endpoints.ok) {
    logger.error('zoho_endpoint_validation_failed', { reason: endpoints.error }, requestId);
    return {
      success: false,
      message: 'Support email provider endpoint configuration is invalid.'
    };
  }

  const safeTo = sanitizeEmailAddress(params.to);
  const safeFrom = sanitizeEmailAddress(params.from);
  const safeReplyTo = params.replyTo ? sanitizeEmailAddress(params.replyTo) : undefined;
  if (!safeTo || !safeFrom) {
    return {
      success: false,
      message: 'Invalid email recipient or sender address.'
    };
  }

  const accessToken = await getZohoAccessToken(env, endpoints.accountsUrl);
  if (!accessToken) {
    return {
      success: false,
      message: 'Support email provider credentials are not configured.'
    };
  }

  const accountId = await getZohoAccountId(env, endpoints.mailApiBase, accessToken, safeFrom);
  if (!accountId) {
    return {
      success: false,
      message: 'Could not resolve support email provider account.'
    };
  }

  const sendEndpoint = `${endpoints.mailApiBase}/accounts/${encodeURIComponent(accountId)}/messages`;

  try {
    const payload: Record<string, any> = {
      fromAddress: safeFrom,
      toAddress: safeTo,
      subject: sanitizeHeaderLine(params.subject, 180),
      content: params.html,
      mailFormat: 'html',
      action: 'send'
    };

    if (safeReplyTo) {
      payload.replyToAddress = safeReplyTo;
    }

    const res = await fetchWithTimeout(sendEndpoint, {
      method: 'POST',
      headers: {
        Authorization: `Zoho-oauthtoken ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (res.ok) {
      return { success: true, message: 'Dispatched successfully via Zoho Mail REST API' };
    }

    logger.warn('zoho_mail_rest_non_ok', { status: res.status }, requestId);
    return {
      success: false,
      message: 'Support email provider rejected the notification request.'
    };
  } catch (err) {
    logger.error('zoho_mail_rest_error', { error: err }, requestId);
    return {
      success: false,
      message: 'Support email delivery failed.'
    };
  }
}

function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function generateBilingualEmail(options: {
  headlineEn: string;
  headlineAr: string;
  leadEn: string;
  leadAr: string;
  ticketNumber: string;
  subject: string;
  category: string;
  status: string;
  priority?: string;
  messageBody?: string;
}): string {
  const { headlineEn, headlineAr, leadEn, leadAr, ticketNumber, subject, category, status, priority, messageBody } = options;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(ticketNumber)} - ${escapeHtml(headlineEn)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #F8FAFC; margin: 0; padding: 24px; color: #0F172A; }
    .card { max-width: 600px; margin: 0 auto; background: #FFFFFF; border-radius: 16px; border: 1px solid #E2E8F0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05); }
    .header { background: #06135B; padding: 24px 32px; color: #FFFFFF; }
    .logo { font-size: 20px; font-weight: 900; letter-spacing: -0.5px; }
    .logo span { color: #05BCD1; }
    .badge { display: inline-block; background: rgba(5, 188, 209, 0.15); color: #05BCD1; padding: 4px 10px; border-radius: 9999px; font-size: 11px; font-weight: 700; margin-top: 8px; border: 1px solid rgba(5, 188, 209, 0.3); }
    .content { padding: 32px; }
    .headline { font-size: 18px; font-weight: 800; color: #06135B; margin: 0 0 8px 0; }
    .lead { font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 20px 0; }
    .rtl-block { direction: rtl; text-align: right; margin-top: 16px; padding-top: 16px; border-top: 1px dashed #E2E8F0; font-family: 'Segoe UI', Tahoma, Arial, sans-serif; }
    .rtl-headline { font-size: 17px; font-weight: 800; color: #06135B; margin: 0 0 6px 0; }
    .rtl-lead { font-size: 14px; color: #475569; line-height: 1.6; margin: 0; }
    .meta-box { background: #F1F5F9; border-radius: 12px; padding: 16px; margin: 20px 0; font-size: 13px; }
    .meta-row { display: flex; justify-content: space-between; margin-bottom: 8px; }
    .meta-row:last-child { margin-bottom: 0; }
    .meta-label { color: #64748B; font-weight: 600; }
    .meta-value { color: #0F172A; font-weight: 700; }
    .message-box { background: #EEF3F9; border-left: 4px solid #3A60AA; padding: 16px; border-radius: 8px; margin: 20px 0; font-size: 13px; color: #1E293B; line-height: 1.6; white-space: pre-wrap; }
    .footer { background: #F8FAFC; padding: 20px 32px; border-top: 1px solid #E2E8F0; font-size: 11px; color: #94A3B8; text-align: center; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="logo">La3ib | <span>لاعب</span></div>
      <div class="badge">Ticket #${escapeHtml(ticketNumber)}</div>
    </div>
    <div class="content">
      <h2 class="headline">${escapeHtml(headlineEn)}</h2>
      <p class="lead">${escapeHtml(leadEn)}</p>
      <div class="meta-box">
        <div class="meta-row"><span class="meta-label">Subject / الموضوع:</span><span class="meta-value">${escapeHtml(subject)}</span></div>
        <div class="meta-row"><span class="meta-label">Category / التصنيف:</span><span class="meta-value">${escapeHtml(category.replace(/_/g, ' '))}</span></div>
        <div class="meta-row"><span class="meta-label">Status / الحالة:</span><span class="meta-value">${escapeHtml(status.toUpperCase())}</span></div>
        ${priority ? `<div class="meta-row"><span class="meta-label">Priority / الأولوية:</span><span class="meta-value">${escapeHtml(priority.toUpperCase())}</span></div>` : ''}
      </div>
      ${messageBody ? `<div class="message-box">${escapeHtml(messageBody)}</div>` : ''}
      <div class="rtl-block">
        <h3 class="rtl-headline">${escapeHtml(headlineAr)}</h3>
        <p class="rtl-lead">${escapeHtml(leadAr)}</p>
      </div>
    </div>
    <div class="footer">
      <p>La3ib Kuwait Sports Community • منصة تنظيم الرياضة في الكويت</p>
      <p>Need urgent assistance? Reply directly to this email or visit La3ib Help & Support.</p>
    </div>
  </div>
</body>
</html>`;
}

export const onRequestOptions: PagesFunction<Env> = async (context) => {
  return handleCorsPreflight(context.request, {
    env: context.env,
    allowedMethods: ['POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    allowCredentials: false
  });
};

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { request, env } = context;
  const requestId = getOrCreateRequestId(request.headers.get('X-Request-Id'));
  const { headers } = buildCorsHeaders(request, {
    env,
    allowedMethods: ['POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    allowCredentials: false
  });
  headers.set('X-Request-Id', requestId);

  const projectId = env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID;
  const databaseId = (env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();

  if (!databaseId || databaseId === '(default)') {
    logger.error('invalid_firestore_database_config', {}, requestId);
    return new Response(
      JSON.stringify(
        createSafeHttpErrorPayload({
          code: 'SERVER_CONFIG_ERROR',
          message: 'Support service database configuration is invalid.',
          requestId
        })
      ),
      { status: 503, headers }
    );
  }

  let releaseRateLimit: (() => void) | null = null;

  try {
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');

    // 1. Cryptographic token verification + account lifecycle check (SEC-15)
    const authResult = await requireSupportCaller(authHeader, {
      projectId,
      databaseId,
      firebaseApiKey: env.FIREBASE_API_KEY,
      checkLiveAccountStatus: Boolean(env.FIREBASE_API_KEY)
    });

    if (!authResult.ok) {
      return new Response(
        JSON.stringify({ success: false, code: authResult.code, error: authResult.error, requestId }),
        { status: authResult.statusCode, headers }
      );
    }

    const requesterUid = authResult.user.uid;

    // 2. Per-UID & per-IP rate limiting + atomic concurrency guard (isolate-cached across requests)
    const baseSupportRules: RateLimitRuleConfig = testBaseSupportRules
      ? { ...DEFAULT_SUPPORT_NOTIFY_LIMITS, ...testBaseSupportRules }
      : DEFAULT_SUPPORT_NOTIFY_LIMITS;
    const resolvedSupportRules = resolveRateLimitConfigFromEnv(baseSupportRules, env, 'SUPPORT_NOTIFY');
    const limiter = supportRateLimiterRegistry.getOrCreate({
      namespace: 'cf_support_notify',
      rules: resolvedSupportRules,
      env
    });

    const clientIp = extractSafeClientIp({
      cfConnectingIp: request.headers.get('CF-Connecting-IP'),
      xForwardedFor: request.headers.get('X-Forwarded-For'),
      trustProxy: false
    });

    const rateDecision = await limiter.acquire({ uid: requesterUid, clientIp });
    if (!rateDecision.allowed) {
      headers.set('Retry-After', String(rateDecision.retryAfterSeconds));
      return new Response(
        JSON.stringify(
          createSafeHttpErrorPayload({
            code: rateDecision.code,
            message: rateDecision.error,
            errorAr: rateDecision.errorAr,
            retryAfterSeconds: rateDecision.retryAfterSeconds,
            requestId
          })
        ),
        { status: 429, headers }
      );
    }
    releaseRateLimit = rateDecision.release;

    // 3. Bounded JSON payload validation
    const parsed = await readBoundedJsonBody<Record<string, any>>(request, MAX_SUPPORT_PAYLOAD_BYTES);
    if (!parsed.ok) {
      return new Response(
        JSON.stringify({ success: false, error: parsed.error, requestId }),
        { status: parsed.status, headers }
      );
    }

    const body = parsed.data;
    if (
      !body ||
      typeof body.event !== 'string' ||
      !ALLOWED_EVENTS.has(body.event) ||
      !body.ticket ||
      typeof body.ticket !== 'object' ||
      typeof body.ticket.id !== 'string' ||
      !body.ticket.id.trim()
    ) {
      return new Response(
        JSON.stringify({ success: false, error: 'Missing or invalid support ticket notification payload.', requestId }),
        { status: 400, headers }
      );
    }

    if (body.isInternalNote) {
      return new Response(
        JSON.stringify({ success: true, emailSent: false, message: 'Internal note skipped from email notification.' }),
        { status: 200, headers }
      );
    }

    // 4. Authoritative staff check via `/admins/{uid}` (NO hardcoded email!)
    let isStaff = false;
    if (authResult.user.emailVerified) {
      const staffCheck = await verifyAdminInFirestoreRest({
        uid: requesterUid,
        bearerToken: authResult.token,
        projectId,
        databaseId
      });
      isStaff = staffCheck.isAdmin;
    }

    if ((body.event === 'support_reply' || body.event === 'ticket_resolved') && !isStaff) {
      return new Response(
        JSON.stringify({ success: false, error: 'Access denied. Verified administrator privileges required.', requestId }),
        { status: 403, headers }
      );
    }

    // 5. Authoritative Firestore ticket fetch & ownership verification (NEVER trust client-supplied email/fields)
    const authoritativeFetch = await fetchAuthoritativeSupportTicketViaFirestoreRest({
      ticketId: body.ticket.id,
      bearerToken: authResult.token,
      projectId,
      databaseId
    });

    if (!authoritativeFetch.ok) {
      return new Response(
        JSON.stringify({ success: false, error: authoritativeFetch.error, requestId }),
        { status: authoritativeFetch.statusCode, headers }
      );
    }

    const ticket = authoritativeFetch.ticket;

    if ((body.event === 'ticket_created' || body.event === 'user_reply') && !isStaff) {
      if (ticket.userId !== requesterUid) {
        return new Response(
          JSON.stringify({ success: false, error: 'Access denied. You can only notify for your own support tickets.', requestId }),
          { status: 403, headers }
        );
      }
    }

    const safeMessageContent =
      typeof body.messageContent === 'string' ? body.messageContent.trim().slice(0, 4000) : '';
    const safeSenderName =
      typeof body.senderName === 'string' && body.senderName.trim()
        ? body.senderName.trim().slice(0, 100)
        : ticket.userName;

    // 6. Persistent cross-instance deduplication in named database
    const timeBucket = Math.floor(Date.now() / 15000);
    const dedupId = `${body.event}_${ticket.id}_${timeBucket}`;
    const dedupCheck = await checkPersistentDeduplication(
      projectId,
      databaseId,
      authResult.token,
      dedupId,
      ticket.id,
      requesterUid,
      body.event,
      requestId
    );

    if (dedupCheck.isDuplicate) {
      return new Response(
        JSON.stringify({
          success: true,
          emailSent: false,
          message: 'Duplicate notification suppressed (persistent cross-instance dedup).'
        }),
        { status: 200, headers }
      );
    }

    // 7. Backend configuration flag: disabled by default for launch (in-app only)
    const isEmailEnabled = env.SUPPORT_EMAIL_ENABLED === 'true';
    if (!isEmailEnabled) {
      return new Response(
        JSON.stringify({
          success: true,
          emailSent: false,
          ticketNumber: ticket.ticketNumber,
          message: 'Support email notifications are disabled for launch (SUPPORT_EMAIL_ENABLED=false).'
        }),
        { status: 200, headers }
      );
    }

    const supportInbox = sanitizeEmailAddress(env.ZOHO_SUPPORT_INBOX || OFFICIAL_SUPPORT_EMAIL) || OFFICIAL_SUPPORT_EMAIL;
    const fromEmail = sanitizeEmailAddress(env.ZOHO_MAIL_FROM || OFFICIAL_SUPPORT_EMAIL) || OFFICIAL_SUPPORT_EMAIL;
    const authoritativeRecipient = sanitizeEmailAddress(ticket.userEmail);

    let userEmailSent = false;
    let supportInboxEmailSent = false;
    let emailStatusMessage = '';

    switch (body.event) {
      case 'ticket_created': {
        let userSendResult: { success: boolean; message?: string } = { success: false, message: 'No valid recipient email.' };
        if (authoritativeRecipient) {
          const userSubject = `[La3ib Support] Ticket Received: ${ticket.ticketNumber} - ${ticket.subject}`;
          const userHtml = generateBilingualEmail({
            headlineEn: 'We have received your support request',
            headlineAr: 'تم استلام طلب المساعدة الخاص بك بنجاح',
            leadEn: `Hello ${ticket.userName || 'Athlete'}, thank you for contacting La3ib Support. Our team has received your ticket and is reviewing your request.`,
            leadAr: `مرحباً ${ticket.userName || 'يا كابتن'}، شكراً لتواصلك مع دعم منصة لعّيب. لقد استلم فريقنا تذكرتك وجارٍ مراجعتها بعناية.`,
            ticketNumber: ticket.ticketNumber,
            subject: ticket.subject || '',
            category: ticket.category || 'general_question',
            status: ticket.status || 'open',
            priority: ticket.priority,
            messageBody: ticket.description
          });

          userSendResult = await sendZohoMailRestEmail(
            env,
            {
              to: authoritativeRecipient,
              from: fromEmail,
              subject: userSubject,
              html: userHtml,
              replyTo: supportInbox
            },
            requestId
          );
          userEmailSent = userSendResult.success;
        }

        const adminSubject = `[New Support Ticket] ${ticket.ticketNumber} - ${ticket.subject}`;
        const adminHtml = generateBilingualEmail({
          headlineEn: `New Ticket Submitted by ${ticket.userName || 'Athlete'}`,
          headlineAr: `تذكرة دعم جديدة من اللاعب ${ticket.userName || 'لاعب'}`,
          leadEn: `A new ticket has been filed via ${ticket.origin === 'community_guidelines' ? 'Community Guidelines Violation Report' : 'Help & Support'}.`,
          leadAr: `تم تقديم تذكرة جديدة عبر ${ticket.origin === 'community_guidelines' ? 'بلاغ مخالفات إرشادات المجتمع' : 'المساعدة والدعم'}.`,
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject || '',
          category: ticket.category || 'general_question',
          status: ticket.status || 'open',
          priority: ticket.priority,
          messageBody: ticket.description
        });

        const adminSendResult = await sendZohoMailRestEmail(
          env,
          {
            to: supportInbox,
            from: fromEmail,
            subject: adminSubject,
            html: adminHtml,
            replyTo: authoritativeRecipient || undefined
          },
          requestId
        );
        supportInboxEmailSent = adminSendResult.success;
        emailStatusMessage = userSendResult.message || adminSendResult.message || 'Processed';
        break;
      }

      case 'support_reply': {
        const userSubject = `[La3ib Support] Reply on Ticket ${ticket.ticketNumber}: ${ticket.subject}`;
        const userHtml = generateBilingualEmail({
          headlineEn: 'Support Staff has replied to your ticket',
          headlineAr: 'قام فريق الدعم بالرد على تذكرتك',
          leadEn: `Hello ${ticket.userName || 'Athlete'}, our support team has posted an update regarding ticket #${ticket.ticketNumber}.`,
          leadAr: `مرحباً ${ticket.userName || 'يا كابتن'}، أرسل فريق الدعم رداً بخصوص التذكرة #${ticket.ticketNumber}.`,
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject || '',
          category: ticket.category || 'general_question',
          status: ticket.status || 'open',
          priority: ticket.priority,
          messageBody: safeMessageContent || 'Please open La3ib to review the full reply.'
        });

        const replyResult = authoritativeRecipient
          ? await sendZohoMailRestEmail(
              env,
              {
                to: authoritativeRecipient,
                from: fromEmail,
                subject: userSubject,
                html: userHtml,
                replyTo: supportInbox
              },
              requestId
            )
          : { success: false, message: 'No valid recipient email stored on ticket.' };
        userEmailSent = replyResult.success;
        emailStatusMessage = replyResult.message || 'Processed';
        break;
      }

      case 'user_reply': {
        const adminSubject = `[User Reply] ${ticket.ticketNumber} - ${ticket.subject}`;
        const adminHtml = generateBilingualEmail({
          headlineEn: `User Reply on Ticket ${ticket.ticketNumber}`,
          headlineAr: `رد جديد من المستخدم على التذكرة #${ticket.ticketNumber}`,
          leadEn: `${safeSenderName} has replied to their support ticket.`,
          leadAr: `قام ${safeSenderName} بإضافة رد جديد على التذكرة.`,
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject || '',
          category: ticket.category || 'general_question',
          status: ticket.status || 'open',
          priority: ticket.priority,
          messageBody: safeMessageContent || 'New user reply in ticket.'
        });

        const userReplyResult = await sendZohoMailRestEmail(
          env,
          {
            to: supportInbox,
            from: fromEmail,
            subject: adminSubject,
            html: adminHtml,
            replyTo: authoritativeRecipient || undefined
          },
          requestId
        );
        supportInboxEmailSent = userReplyResult.success;
        emailStatusMessage = userReplyResult.message || 'Processed';
        break;
      }

      case 'ticket_resolved': {
        const userSubject = `[La3ib Support] Ticket Resolved: ${ticket.ticketNumber}`;
        const userHtml = generateBilingualEmail({
          headlineEn: 'Your support ticket has been resolved',
          headlineAr: 'تم تحديد تذكرتك كـ محلولة',
          leadEn: `Hello ${ticket.userName || 'Athlete'}, ticket #${ticket.ticketNumber} has been marked as Resolved.`,
          leadAr: `مرحباً ${ticket.userName || 'يا كابتن'}، تم حل تذكرتك #${ticket.ticketNumber}.`,
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject || '',
          category: ticket.category || 'general_question',
          status: 'resolved',
          priority: ticket.priority
        });

        const resolveResult = authoritativeRecipient
          ? await sendZohoMailRestEmail(
              env,
              {
                to: authoritativeRecipient,
                from: fromEmail,
                subject: userSubject,
                html: userHtml,
                replyTo: supportInbox
              },
              requestId
            )
          : { success: false, message: 'No valid recipient email stored on ticket.' };
        userEmailSent = resolveResult.success;
        emailStatusMessage = resolveResult.message || 'Processed';
        break;
      }
    }

    const delivered = userEmailSent || supportInboxEmailSent;
    return new Response(
      JSON.stringify({
        success: delivered,
        emailSent: delivered,
        userEmailSent,
        supportInboxEmailSent,
        message: emailStatusMessage || 'Notification processed.'
      }),
      { status: delivered ? 200 : 502, headers }
    );
  } catch (err) {
    logger.error('support_notify_unhandled_error', { error: err }, requestId);
    return new Response(
      JSON.stringify(
        createSafeHttpErrorPayload({
          code: 'SUPPORT_NOTIFY_ERROR',
          message: 'Notification processing failed.',
          requestId
        })
      ),
      { status: 500, headers }
    );
  } finally {
    releaseRateLimit?.();
  }
};
