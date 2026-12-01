import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import crypto from 'crypto';
import { moderateText } from './src/lib/contentModeration.ts';
import { sendSupportEmail } from './src/lib/supportMail.ts';
import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  fetchAuthoritativeSupportTicketViaFirestoreRest,
  requireActiveUser,
  requireSupportCaller,
  verifyAdminInFirestoreRest
} from './src/lib/serverAuth.ts';
import { evaluateOrigin } from './src/lib/serverCors.ts';
import { buildSecurityHeaders } from './src/lib/securityHeaders.ts';
import { executeAdminAction } from './src/lib/adminOperations.ts';
import {
  BOOKING_EXTRACTION_MODEL,
  executeBookingExtractionWithGemini,
  resolveGeminiTimeoutMs,
  ScopedExtractionCache,
  validateBookingExtractionPayload,
  type GeminiInvokeFn
} from './src/lib/bookingExtractionSecurity.ts';
import {
  DEFAULT_BOOKING_EXTRACTION_LIMITS,
  DEFAULT_SUPPORT_NOTIFY_LIMITS,
  EndpointRateLimiter,
  extractSafeClientIp,
  resolveRateLimitConfigFromEnv,
  selectRateLimitStore,
  type RateLimitRuleConfig
} from './src/lib/rateLimiter.ts';
import {
  createSafeHttpErrorPayload,
  createSecureLogger,
  getOrCreateRequestId
} from './src/lib/secureLogger.ts';
import { validateServerEnvironment } from './src/lib/envSecurity.ts';
import {
  DEFAULT_STORAGE_DELETE_LIMITS,
  DEFAULT_STORAGE_DOWNLOAD_LIMITS,
  DEFAULT_STORAGE_PUBLIC_READ_LIMITS,
  DEFAULT_STORAGE_UPLOAD_LIMITS,
  MAX_SERVER_STORAGE_UPLOAD_BYTES,
  handleStorageDelete,
  handleStorageDownload,
  handleStoragePublicRead,
  handleStorageUpload
} from './src/lib/storageBroker.ts';
import {
  createInMemoryStorageAdapter,
  type StorageBackendAdapter
} from './src/lib/d1StorageAdapter.ts';
import { extractBearerToken, verifyFirebaseIdToken } from './src/lib/serverAuth.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const serverLogger = createSecureLogger('express-server');

// SEC-09: Rate limiters & per-UID SHA-256 extraction deduplication cache
let bookingRateLimiter = new EndpointRateLimiter({
  namespace: 'express_extract_booking',
  rules: resolveRateLimitConfigFromEnv(DEFAULT_BOOKING_EXTRACTION_LIMITS, process.env, 'BOOKING_EXTRACT'),
  store: selectRateLimitStore({
    FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    FIRESTORE_DATABASE_ID: process.env.FIRESTORE_DATABASE_ID
  })
});

let supportNotifyRateLimiter = new EndpointRateLimiter({
  namespace: 'express_support_notify',
  rules: DEFAULT_SUPPORT_NOTIFY_LIMITS
});

let storageUploadRateLimiter = new EndpointRateLimiter({
  namespace: 'express_storage_upload',
  rules: resolveRateLimitConfigFromEnv(DEFAULT_STORAGE_UPLOAD_LIMITS, process.env, 'STORAGE_UPLOAD')
});

let storageDownloadRateLimiter = new EndpointRateLimiter({
  namespace: 'express_storage_download',
  rules: resolveRateLimitConfigFromEnv(DEFAULT_STORAGE_DOWNLOAD_LIMITS, process.env, 'STORAGE_DOWNLOAD')
});

let storagePublicReadRateLimiter = new EndpointRateLimiter({
  namespace: 'express_storage_public',
  rules: resolveRateLimitConfigFromEnv(DEFAULT_STORAGE_PUBLIC_READ_LIMITS, process.env, 'STORAGE_PUBLIC')
});

let storageDeleteRateLimiter = new EndpointRateLimiter({
  namespace: 'express_storage_delete',
  rules: resolveRateLimitConfigFromEnv(DEFAULT_STORAGE_DELETE_LIMITS, process.env, 'STORAGE_DELETE')
});

const expressExtractionCache = new ScopedExtractionCache();
const expressDevMemoryStorageAdapter = createInMemoryStorageAdapter();
let expressGeminiInvokerOverride: GeminiInvokeFn | undefined;
let expressActiveUserGuardOverride: typeof requireActiveUser | undefined;
let expressStorageFetchOverride: typeof fetch | undefined;
let expressStorageAdapterOverride: StorageBackendAdapter | null | undefined;

function resolveExpressStorageAdapter(): StorageBackendAdapter | null {
  if (expressStorageAdapterOverride !== undefined) {
    return expressStorageAdapterOverride;
  }
  if (process.env.NODE_ENV === 'production') {
    // Production Express must never silently store files in ephemeral RAM
    return null;
  }
  return expressDevMemoryStorageAdapter;
}

export function _setExpressBookingTestHooks(hooks: {
  invokeGemini?: GeminiInvokeFn;
  requireActiveUser?: typeof requireActiveUser;
  rateLimitRules?: Partial<RateLimitRuleConfig>;
}): void {
  expressGeminiInvokerOverride = hooks.invokeGemini;
  expressActiveUserGuardOverride = hooks.requireActiveUser;
  expressExtractionCache.clear();
  bookingRateLimiter = new EndpointRateLimiter({
    namespace: 'express_extract_booking',
    rules: { ...DEFAULT_BOOKING_EXTRACTION_LIMITS, ...(hooks.rateLimitRules || {}) }
  });
}

export function _setExpressStorageTestHooks(hooks: {
  fetchImpl?: typeof fetch;
  storageAdapter?: StorageBackendAdapter | null;
}): void {
  expressStorageFetchOverride = hooks.fetchImpl;
  expressStorageAdapterOverride = hooks.storageAdapter;
}

export function _resetExpressSecurityStateForTests(): void {
  expressGeminiInvokerOverride = undefined;
  expressActiveUserGuardOverride = undefined;
  expressStorageFetchOverride = undefined;
  expressStorageAdapterOverride = undefined;
  expressDevMemoryStorageAdapter.clear();
  expressExtractionCache.clear();
  bookingRateLimiter = new EndpointRateLimiter({
    namespace: 'express_extract_booking',
    rules: resolveRateLimitConfigFromEnv(DEFAULT_BOOKING_EXTRACTION_LIMITS, process.env, 'BOOKING_EXTRACT')
  });
  supportNotifyRateLimiter = new EndpointRateLimiter({
    namespace: 'express_support_notify',
    rules: DEFAULT_SUPPORT_NOTIFY_LIMITS
  });
  storageUploadRateLimiter = new EndpointRateLimiter({
    namespace: 'express_storage_upload',
    rules: resolveRateLimitConfigFromEnv(DEFAULT_STORAGE_UPLOAD_LIMITS, process.env, 'STORAGE_UPLOAD')
  });
  storageDownloadRateLimiter = new EndpointRateLimiter({
    namespace: 'express_storage_download',
    rules: resolveRateLimitConfigFromEnv(DEFAULT_STORAGE_DOWNLOAD_LIMITS, process.env, 'STORAGE_DOWNLOAD')
  });
  storagePublicReadRateLimiter = new EndpointRateLimiter({
    namespace: 'express_storage_public',
    rules: resolveRateLimitConfigFromEnv(DEFAULT_STORAGE_PUBLIC_READ_LIMITS, process.env, 'STORAGE_PUBLIC')
  });
  storageDeleteRateLimiter = new EndpointRateLimiter({
    namespace: 'express_storage_delete',
    rules: resolveRateLimitConfigFromEnv(DEFAULT_STORAGE_DELETE_LIMITS, process.env, 'STORAGE_DELETE')
  });
}

export const app = express();

// Strict HTTP Security Headers, Request Correlation ID & CORS Middleware (SEC-07, SEC-13, SEC-20)
// - Emits tailored, non-wildcard CSP, HSTS (on HTTPS/prod), nosniff, Referrer-Policy, Permissions-Policy, X-Frame-Options
// - Explicit origin allowlist (production: la3ibkw.com / www.la3ibkw.com / ALLOWED_ORIGINS; localhost in dev only)
// - Never reflects arbitrary origins and never sends wildcard '*' with credentials
app.use((req, res, next) => {
  const requestId = getOrCreateRequestId(req.headers['x-request-id']);
  res.locals.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const isProd = process.env.NODE_ENV === 'production';
  const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
  const isApiRoute = req.path.startsWith('/api/');
  const allowPreviewFraming = !isProd || process.env.ALLOW_PREVIEW_FRAMING === 'true';

  const secHeaders = buildSecurityHeaders({
    isProduction: isProd,
    allowPreviewFraming,
    isHttps,
    isApiRoute
  });
  for (const [headerName, headerValue] of Object.entries(secHeaders)) {
    res.setHeader(headerName, headerValue);
  }

  const origin = req.headers.origin;
  const isComingSoonCookieRoute =
    req.path === '/api/admin/verify-coming-soon-bypass' ||
    req.path === '/api/admin/check-coming-soon-bypass' ||
    req.path === '/api/admin/logout';

  res.setHeader('Vary', 'Origin');

  const originEval = evaluateOrigin(origin, {
    env: {
      NODE_ENV: process.env.NODE_ENV,
      ENVIRONMENT: process.env.ENVIRONMENT,
      ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS
    }
  });

  if (originEval.hasOrigin && originEval.allowed && originEval.normalizedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', originEval.normalizedOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Accept, X-Storage-Category, X-Storage-Target-Id, X-Storage-File-Name, X-Storage-Defer-Replace'
    );
    res.setHeader('Access-Control-Max-Age', '86400');
    if (isComingSoonCookieRoute) {
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
  }

  if (req.method === 'OPTIONS') {
    if (originEval.hasOrigin && !originEval.allowed) {
      return res.status(403).json({
        success: false,
        error: 'Cross-origin request from this origin is not permitted.',
        requestId
      });
    }
    return res.status(204).end();
  }
  next();
});

// Route-scoped body size limits (SEC-09 & Task 7C):
// - 10MB raw binary parser strictly for /api/storage/upload (proxied binary transfers)
// - 14MB JSON allowed ONLY for booking document extraction upload (supports <= 10MB decoded file)
// - 64KB strict default for all other API endpoints (admin, support, storage delete, moderation)
const rawStorageUploadParser = express.raw({
  type: '*/*',
  limit: MAX_SERVER_STORAGE_UPLOAD_BYTES
});
const largeUploadJsonParser = express.json({ limit: '14mb' });
const strictDefaultJsonParser = express.json({ limit: '64kb' });

app.use((req, res, next) => {
  if (req.path === '/api/storage/upload') {
    return rawStorageUploadParser(req, res, next);
  }
  if (req.path === '/api/extract-booking') {
    return largeUploadJsonParser(req, res, next);
  }
  return strictDefaultJsonParser(req, res, next);
});

// Ensure JSON syntax and payload-too-large errors always return structured JSON without stack traces
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  const requestId = res.locals?.requestId as string | undefined;
  if (err?.type === 'entity.too.large') {
    return res.status(413).json(
      createSafeHttpErrorPayload({
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Request payload exceeds the maximum allowed size.',
        requestId
      })
    );
  }
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json(
      createSafeHttpErrorPayload({
        code: 'INVALID_JSON',
        message: 'Invalid JSON request payload.',
        errorAr: 'حمولة الطلب غير صالحة.',
        requestId
      })
    );
  }
  next(err);
});

// Healthcheck
app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// Authoritative server time endpoint for hosting limit & cooldown sync (anti-clock-tampering)
app.get('/api/time', (_req, res) => {
  const serverTimeMs = Date.now();
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.json({ serverTimeMs, iso: new Date(serverTimeMs).toISOString() });
});

// Universal Booking Confirmation Document Extraction API (SEC-09: gemini-3.8-flash)
// Validates fileBase64, mimeType, magic bytes, anti-SSRF, per-UID/IP rate limits, concurrency, timeout & deduplication.
app.post('/api/extract-booking', async (req, res) => {
  const requestId = res.locals.requestId as string;
  let releaseRateLimit: (() => void) | null = null;

  try {
    const projectId = process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID;
    const databaseId = (process.env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();

    const activeUserGuard = expressActiveUserGuardOverride || requireActiveUser;
    const authResult = await activeUserGuard(req.headers.authorization, {
      projectId,
      databaseId,
      firebaseApiKey: process.env.FIREBASE_API_KEY,
      checkLiveAccountStatus: Boolean(process.env.FIREBASE_API_KEY),
      requireHostingPrivilege: true
    });

    if (!authResult.ok) {
      serverLogger.warn('extract_booking_auth_rejected', { code: authResult.code, statusCode: authResult.statusCode }, requestId);
      return res.status(authResult.statusCode).json({
        success: false,
        code: authResult.code,
        error: authResult.error,
        requestId
      });
    }

    const uid = authResult.user.uid;

    // 1. Validate fileBase64, mimeType, decoded size (<=10MB), magic bytes, and reject remote URLs BEFORE Gemini
    const validation = validateBookingExtractionPayload(req.body);
    if (!validation.ok) {
      serverLogger.warn('extract_booking_payload_rejected', { uid, code: validation.code, statusCode: validation.statusCode }, requestId);
      return res.status(validation.statusCode).json(
        createSafeHttpErrorPayload({
          code: validation.code,
          message: validation.error,
          requestId
        })
      );
    }

    // 2. Server-side per-UID + per-IP rate limiting & atomic in-flight concurrency guard
    const clientIp = extractSafeClientIp({
      cfConnectingIp: typeof req.headers['cf-connecting-ip'] === 'string' ? req.headers['cf-connecting-ip'] : null,
      xForwardedFor: req.headers['x-forwarded-for'],
      remoteAddress: req.socket.remoteAddress || req.ip || null,
      trustProxy: process.env.TRUST_PROXY === 'true'
    });

    const rateDecision = await bookingRateLimiter.acquire({ uid, clientIp });
    if (!rateDecision.allowed) {
      res.setHeader('Retry-After', String(rateDecision.retryAfterSeconds));
      serverLogger.warn(
        'extract_booking_rate_limited',
        { uid, scope: rateDecision.scope, code: rateDecision.code, retryAfterSeconds: rateDecision.retryAfterSeconds },
        requestId
      );
      return res.status(429).json(
        createSafeHttpErrorPayload({
          code: rateDecision.code,
          message: rateDecision.error,
          errorAr: rateDecision.errorAr,
          retryAfterSeconds: rateDecision.retryAfterSeconds,
          requestId
        })
      );
    }
    releaseRateLimit = rateDecision.release;
    res.setHeader('X-RateLimit-Remaining', String(rateDecision.remainingUidWindow));

    // 3. Server-only Gemini API key check (never exposed to client)
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || !apiKey.trim()) {
      serverLogger.error('extract_booking_api_key_missing', { uid, model: BOOKING_EXTRACTION_MODEL }, requestId);
      return res.status(503).json(
        createSafeHttpErrorPayload({
          code: 'EXTRACTION_SERVICE_UNCONFIGURED',
          message: 'Automatic booking extraction is currently unavailable. Please enter details manually.',
          errorAr: 'خدمة التحليل التلقائي غير متاحة حالياً. يرجى إدخال التفاصيل يدوياً.',
          requestId
        })
      );
    }

    // 4. Execute Gemini extraction with scoped SHA-256 cache, explicit timeout, and zero blind retries
    const timeoutMs = resolveGeminiTimeoutMs(process.env.GEMINI_EXTRACTION_TIMEOUT_MS);
    const extractionResult = await executeBookingExtractionWithGemini({
      uid,
      payload: validation.payload,
      apiKey: apiKey.trim(),
      timeoutMs,
      cache: expressExtractionCache,
      invokeGemini: expressGeminiInvokerOverride
    });

    if (!extractionResult.ok) {
      serverLogger.warn(
        'extract_booking_failed',
        {
          uid,
          model: BOOKING_EXTRACTION_MODEL,
          code: extractionResult.code,
          statusCode: extractionResult.statusCode,
          mimeType: validation.payload.mimeType,
          decodedBytes: validation.payload.decodedBytes,
          durationMs: extractionResult.durationMs
        },
        requestId
      );
      return res.status(extractionResult.statusCode).json(
        createSafeHttpErrorPayload({
          code: extractionResult.code,
          message: extractionResult.error,
          errorAr: extractionResult.errorAr,
          requestId
        })
      );
    }

    serverLogger.info(
      'extract_booking_succeeded',
      {
        uid,
        model: BOOKING_EXTRACTION_MODEL,
        mimeType: validation.payload.mimeType,
        decodedBytes: validation.payload.decodedBytes,
        cached: extractionResult.cached,
        durationMs: extractionResult.durationMs
      },
      requestId
    );

    const parsedData = extractionResult.extraction;
    return res.json({
      success: true,
      cached: extractionResult.cached,
      fileName: validation.payload.fileName,
      extraction: parsedData,
      data: parsedData,
      requestId
    });
  } catch (err) {
    serverLogger.error('extract_booking_unhandled_error', { error: err }, requestId);
    return res.status(500).json(
      createSafeHttpErrorPayload({
        code: 'EXTRACTION_INTERNAL_ERROR',
        message: 'Failed to analyze booking document. You can still enter your booking details manually.',
        errorAr: 'تعذر تحليل مستند الحجز. لا يزال بإمكانك إدخال التفاصيل يدوياً.',
        requestId
      })
    );
  } finally {
    releaseRateLimit?.();
  }
});

// Content Moderation API
app.post('/api/moderate-content', async (req, res) => {
  const requestId = res.locals.requestId as string;
  try {
    const { text } = req.body || {};
    if (typeof text !== 'string') {
      return res.status(400).json({ success: false, error: 'Text field must be a string', requestId });
    }
    if (text.length > 5000) {
      return res.status(400).json({ success: false, error: 'Text exceeds maximum length (5000 characters).', requestId });
    }
    const result = moderateText(text);
    return res.json({ success: true, ...result });
  } catch (err) {
    serverLogger.error('moderate_content_error', { error: err }, requestId);
    return res.status(500).json(
      createSafeHttpErrorPayload({
        code: 'MODERATION_ERROR',
        message: 'Moderation check failed.',
        requestId
      })
    );
  }
});

/* ============================================================================
 * TEMPORARY PRE-LAUNCH COMING SOON BYPASS ROUTES (DELETE AT PUBLIC LAUNCH)
 * Strictly isolated to website early-access preview ONLY.
 * NEVER grants administrator privileges or authorizes any /api/admin/* action.
 * ============================================================================ */
const bypassAttemptMap = new Map<string, { attempts: number; blockedUntil: number }>();
const BYPASS_SECRET = process.env.ADMIN_BYPASS_SECRET || 'la3ib_admin_bypass_secret_4709_kw_secure';

function getClientIp(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function generateComingSoonBypassToken(): string {
  const payload = {
    role: 'website_visitor',
    access: true,
    exp: Date.now() + 24 * 60 * 60 * 1000
  };
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', BYPASS_SECRET).update(data).digest('base64url');
  return `${data}.${signature}`;
}

function verifyComingSoonBypassToken(token: string): { valid: boolean } {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return { valid: false };
    const [data, signature] = parts;
    const expectedSignature = crypto.createHmac('sha256', BYPASS_SECRET).update(data).digest('base64url');
    if (signature.length !== expectedSignature.length) return { valid: false };
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))) {
      return { valid: false };
    }
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (Date.now() > payload.exp) return { valid: false };
    return { valid: true };
  } catch {
    return { valid: false };
  }
}

app.post('/api/admin/verify-coming-soon-bypass', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  try {
    const clientIp = getClientIp(req);
    const now = Date.now();
    const record = bypassAttemptMap.get(clientIp);

    if (record && record.blockedUntil > now) {
      const remainingMinutes = Math.ceil((record.blockedUntil - now) / 60000);
      return res.status(429).json({
        success: false,
        rateLimited: true,
        error: `Too many failed attempts. Please wait ${remainingMinutes} minute(s) before trying again.`,
        errorAr: `محاولات خاطئة متكررة. يرجى الانتظار لمدة ${remainingMinutes} دقيقة قبل المحاولة مرة أخرى.`
      });
    }

    const { password } = req.body || {};

    if (password !== '4709') {
      const current = record || { attempts: 0, blockedUntil: 0 };
      current.attempts += 1;
      if (current.attempts >= 5) {
        current.blockedUntil = now + 15 * 60 * 1000;
      }
      bypassAttemptMap.set(clientIp, current);
      return res.status(401).json({
        success: false,
        error: 'Incorrect administrator bypass password.',
        errorAr: 'رمز الدخول الخاص بالإدارة غير صحيح.'
      });
    }

    bypassAttemptMap.delete(clientIp);

    const bypassToken = generateComingSoonBypassToken();
    const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader(
      'Set-Cookie',
      `la3ib_admin_session=${bypassToken}; Path=/; SameSite=Lax; Max-Age=86400; HttpOnly${isSecure ? '; Secure' : ''}`
    );

    return res.status(200).json({
      success: true,
      bypassToken,
      message: 'Website access granted.'
    });
  } catch (err) {
    serverLogger.error('coming_soon_verify_error', { error: err }, res.locals.requestId as string);
    return res.status(500).json({
      success: false,
      error: 'An unexpected server error occurred during password verification.',
      errorAr: 'حدث خطأ غير متوقع في الخادم أثناء التحقق.'
    });
  }
});

app.post('/api/admin/check-coming-soon-bypass', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  try {
    const cookieMatch = req.headers.cookie?.match(/la3ib_admin_session=([^;]+)/);
    const cookieToken = cookieMatch ? cookieMatch[1].trim() : null;
    const token =
      req.body?.token ||
      (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : null) ||
      cookieToken;

    if (!token || typeof token !== 'string') {
      return res.status(200).json({ valid: false });
    }
    const result = verifyComingSoonBypassToken(token);
    return res.status(200).json({ valid: result.valid });
  } catch {
    return res.status(200).json({ valid: false });
  }
});

app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader(
    'Set-Cookie',
    `la3ib_admin_session=; Path=/; SameSite=Lax; Max-Age=0; HttpOnly; Expires=Thu, 01 Jan 1970 00:00:00 GMT${isSecure ? '; Secure' : ''}`
  );
  return res.status(200).json({ success: true, message: 'Preview session cleared successfully.' });
});

/* ============================================================================
 * AUTHORITATIVE ADMINISTRATOR API ROUTES (SEC-06, SEC-07, SEC-11)
 * Delegates to shared `executeAdminAction` (identical to Cloudflare Pages Function).
 * Strictly requires Firebase ID Token + active `/admins/{uid}` Firestore registry.
 * ============================================================================ */
async function handleExpressAdminRoute(action: string, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'no-store');
  const result = await executeAdminAction({
    action,
    authHeader: req.headers.authorization,
    body: req.body || {},
    projectId: process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID,
    databaseId: process.env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID,
    firebaseApiKey: process.env.FIREBASE_API_KEY,
    serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
    checkLiveAccountStatus: Boolean(process.env.FIREBASE_API_KEY)
  });
  return res.status(result.status).json(result.body);
}

app.post('/api/admin/verify-admin', (req, res) => handleExpressAdminRoute('verify-admin', req, res));
app.post('/api/admin/ban-player', (req, res) => handleExpressAdminRoute('ban-player', req, res));
app.post('/api/admin/unban-player', (req, res) => handleExpressAdminRoute('unban-player', req, res));
app.post('/api/admin/delete-player', (req, res) => handleExpressAdminRoute('delete-player', req, res));
app.post('/api/admin/edit-game', (req, res) => handleExpressAdminRoute('edit-game', req, res));
app.post('/api/admin/cancel-game', (req, res) => handleExpressAdminRoute('cancel-game', req, res));
app.post('/api/admin/delete-game', (req, res) => handleExpressAdminRoute('delete-game', req, res));
app.post('/api/admin/moderate-player-profile', (req, res) => handleExpressAdminRoute('moderate-player-profile', req, res));
app.post('/api/admin/set-organizing-status', (req, res) => handleExpressAdminRoute('set-organizing-status', req, res));
app.post('/api/admin/update-payment', (req, res) => handleExpressAdminRoute('update-payment', req, res));

// Support notification duplicate tracking & rate limiting
const supportNotificationCache = new Map<string, number>();
const ALLOWED_SUPPORT_EVENTS = new Set(['ticket_created', 'user_reply', 'support_reply', 'ticket_resolved']);

// Support Ticket System: Transactional Notification API
app.post('/api/support/notify', async (req, res) => {
  const requestId = res.locals.requestId as string;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  let releaseRateLimit: (() => void) | null = null;

  try {
    const projectId = process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID;
    const databaseId = (process.env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();

    if (!databaseId || databaseId === '(default)') {
      serverLogger.error('support_notify_invalid_db', {}, requestId);
      return res.status(503).json(
        createSafeHttpErrorPayload({
          code: 'SERVER_CONFIG_ERROR',
          message: 'Support service database configuration is invalid.',
          requestId
        })
      );
    }

    // SEC-15: Allow banned/suspended (non-deleted) users to contact support / submit appeals
    const authResult = await requireSupportCaller(req.headers.authorization, {
      projectId,
      databaseId,
      firebaseApiKey: process.env.FIREBASE_API_KEY,
      checkLiveAccountStatus: Boolean(process.env.FIREBASE_API_KEY)
    });

    if (!authResult.ok) {
      return res.status(authResult.statusCode).json({
        success: false,
        code: authResult.code,
        error: authResult.error,
        requestId
      });
    }

    const clientIp = extractSafeClientIp({
      cfConnectingIp: typeof req.headers['cf-connecting-ip'] === 'string' ? req.headers['cf-connecting-ip'] : null,
      xForwardedFor: req.headers['x-forwarded-for'],
      remoteAddress: req.socket.remoteAddress || req.ip || null,
      trustProxy: process.env.TRUST_PROXY === 'true'
    });
    const rateDecision = await supportNotifyRateLimiter.acquire({ uid: authResult.user.uid, clientIp });
    if (!rateDecision.allowed) {
      res.setHeader('Retry-After', String(rateDecision.retryAfterSeconds));
      return res.status(429).json(
        createSafeHttpErrorPayload({
          code: rateDecision.code,
          message: rateDecision.error,
          errorAr: rateDecision.errorAr,
          retryAfterSeconds: rateDecision.retryAfterSeconds,
          requestId
        })
      );
    }
    releaseRateLimit = rateDecision.release;

    const { event, ticket, messageContent, senderName, isInternalNote } = req.body || {};

    if (
      typeof event !== 'string' ||
      !ALLOWED_SUPPORT_EVENTS.has(event) ||
      !ticket ||
      typeof ticket !== 'object' ||
      typeof ticket.id !== 'string' ||
      !ticket.id.trim()
    ) {
      return res.status(400).json({
        success: false,
        error: 'Missing or invalid support ticket notification payload.'
      });
    }

    if (isInternalNote) {
      return res.status(200).json({
        success: true,
        emailSent: false,
        message: 'Internal note skipped from email notification.'
      });
    }

    // Authoritative staff check via `/admins/{uid}` (NO hardcoded email!)
    let isStaff = false;
    if (authResult.user.emailVerified) {
      const staffCheck = await verifyAdminInFirestoreRest({
        uid: authResult.user.uid,
        bearerToken: authResult.token,
        projectId,
        databaseId
      });
      isStaff = staffCheck.isAdmin;
    }

    if ((event === 'support_reply' || event === 'ticket_resolved') && !isStaff) {
      return res.status(403).json({
        success: false,
        error: 'Access denied. Verified administrator privileges required.'
      });
    }

    // SEC-15: Always fetch authoritative ticket metadata directly from Firestore
    // (never trust client-supplied userEmail, userName, ticketNumber, or subject)
    const authoritativeFetch = await fetchAuthoritativeSupportTicketViaFirestoreRest({
      ticketId: ticket.id,
      bearerToken: authResult.token,
      projectId,
      databaseId
    });

    if (!authoritativeFetch.ok) {
      return res.status(authoritativeFetch.statusCode).json({
        success: false,
        error: authoritativeFetch.error
      });
    }

    const authoritativeTicket = authoritativeFetch.ticket;

    if ((event === 'ticket_created' || event === 'user_reply') && !isStaff) {
      if (authoritativeTicket.userId !== authResult.user.uid) {
        return res.status(403).json({
          success: false,
          error: 'Access denied. You can only notify for your own support tickets.'
        });
      }
    }

    const safeMessageContent =
      typeof messageContent === 'string' ? messageContent.trim().slice(0, 4000) : undefined;
    const safeSenderName =
      typeof senderName === 'string' && senderName.trim()
        ? senderName.trim().slice(0, 100)
        : authoritativeTicket.userName;

    // Deduplication (15s bucket per ticket+event)
    const timeBucket = Math.floor(Date.now() / 15000);
    const cacheKey = `${event}_${authoritativeTicket.id}_${timeBucket}`;
    if (supportNotificationCache.has(cacheKey)) {
      return res.status(200).json({
        success: true,
        emailSent: false,
        message: 'Duplicate notification suppressed.'
      });
    }
    supportNotificationCache.set(cacheKey, Date.now());

    if (supportNotificationCache.size > 2000) {
      const now = Date.now();
      for (const [k, time] of supportNotificationCache.entries()) {
        if (now - time > 60000) supportNotificationCache.delete(k);
      }
    }

    const isEmailEnabled = process.env.SUPPORT_EMAIL_ENABLED === 'true';
    if (!isEmailEnabled) {
      return res.status(200).json({
        success: true,
        emailSent: false,
        ticketNumber: authoritativeTicket.ticketNumber,
        message: 'Support email notifications are disabled for launch (SUPPORT_EMAIL_ENABLED=false).'
      });
    }

    const safeTicket: any = {
      id: authoritativeTicket.id,
      ticketNumber: authoritativeTicket.ticketNumber,
      userId: authoritativeTicket.userId,
      userName: authoritativeTicket.userName,
      userEmail: authoritativeTicket.userEmail,
      subject: authoritativeTicket.subject,
      description: authoritativeTicket.description,
      category: authoritativeTicket.category,
      priority: authoritativeTicket.priority,
      origin: authoritativeTicket.origin,
      status:
        authoritativeTicket.status === 'in_progress'
          ? 'open'
          : authoritativeTicket.status === 'closed'
            ? 'resolved'
            : authoritativeTicket.status
    };

    const result = await sendSupportEmail({
      event: event as any,
      ticket: safeTicket,
      messageContent: safeMessageContent,
      senderName: safeSenderName,
      isInternalNote: false
    });

    return res.status(result.success ? 200 : 502).json(result);
  } catch (err) {
    serverLogger.error('support_notify_unhandled_error', { error: err }, requestId);
    return res.status(500).json(
      createSafeHttpErrorPayload({
        code: 'SUPPORT_NOTIFY_ERROR',
        message: 'Email notification processing failed.',
        requestId
      })
    );
  } finally {
    releaseRateLimit?.();
  }
});

// =============================================================================
// Option A — Server-Brokered Storage API (Express Parity with Cloudflare D1)
// Routes: POST /api/storage/upload, GET /api/storage/public/:prefix/:ownerId/:fileName,
//         GET /api/storage/download, POST /api/storage/delete
// =============================================================================
async function resolveExpressStorageRateUid(authHeader: string | undefined, projectId: string): Promise<string> {
  const token = extractBearerToken(authHeader);
  if (!token) return 'anonymous';
  const preAuth = await verifyFirebaseIdToken(token, {
    projectId,
    fetchImpl: expressStorageFetchOverride
  });
  return preAuth.valid && preAuth.user ? preAuth.user.uid : 'anonymous';
}

app.get('/api/storage/public/:prefix/:ownerId/:fileName', async (req, res) => {
  const requestId = res.locals.requestId as string;
  let releaseRateLimit: (() => void) | null = null;
  try {
    const clientIp = extractSafeClientIp({
      cfConnectingIp: req.headers['cf-connecting-ip'] as string | undefined,
      xForwardedFor: req.headers['x-forwarded-for'] as string | undefined,
      remoteAddress: req.socket?.remoteAddress
    });
    const rateDecision = await storagePublicReadRateLimiter.acquire({ uid: `public:${clientIp}`, clientIp });
    if (!rateDecision.allowed) {
      res.setHeader('Retry-After', String(rateDecision.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        code: rateDecision.code,
        error: rateDecision.error,
        retryAfterSeconds: rateDecision.retryAfterSeconds,
        requestId
      });
    }
    releaseRateLimit = rateDecision.release;

    const storagePath = `${req.params.prefix}/${req.params.ownerId}/${req.params.fileName}`;
    const result = await handleStoragePublicRead({
      storagePath,
      storageAdapter: resolveExpressStorageAdapter()
    });

    if (!result.ok) {
      return res.status(result.status).json({ ...result.body, requestId });
    }

    for (const [k, v] of Object.entries(result.headers)) {
      res.setHeader(k, v);
    }
    return res.status(200).send(Buffer.from(result.bytes));
  } catch (err) {
    serverLogger.error('storage_public_read_unhandled_error', { error: err }, requestId);
    return res.status(500).json(
      createSafeHttpErrorPayload({
        code: 'STORAGE_READ_ERROR',
        message: 'Unable to retrieve the requested image right now.',
        requestId
      })
    );
  } finally {
    releaseRateLimit?.();
  }
});

app.post('/api/storage/upload', async (req, res) => {
  const requestId = res.locals.requestId as string;
  let releaseRateLimit: (() => void) | null = null;
  try {
    const projectId = (process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
    const databaseId = (process.env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();
    const rateUid = await resolveExpressStorageRateUid(req.headers.authorization, projectId);
    const clientIp = extractSafeClientIp({
      cfConnectingIp: req.headers['cf-connecting-ip'] as string | undefined,
      xForwardedFor: req.headers['x-forwarded-for'] as string | undefined,
      remoteAddress: req.socket?.remoteAddress
    });

    const rateDecision = await storageUploadRateLimiter.acquire({ uid: rateUid, clientIp });
    if (!rateDecision.allowed) {
      res.setHeader('Retry-After', String(rateDecision.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        code: rateDecision.code,
        error: rateDecision.error,
        retryAfterSeconds: rateDecision.retryAfterSeconds,
        requestId
      });
    }
    releaseRateLimit = rateDecision.release;

    const bytes = Buffer.isBuffer(req.body)
      ? new Uint8Array(req.body.buffer, req.body.byteOffset, req.body.byteLength)
      : new Uint8Array(0);

    const result = await handleStorageUpload({
      authHeader: req.headers.authorization,
      category: req.headers['x-storage-category'] as string | undefined,
      targetId: req.headers['x-storage-target-id'] as string | undefined,
      fileName: req.headers['x-storage-file-name'] as string | undefined,
      contentType: req.headers['content-type'],
      bytes,
      deferReplace: req.headers['x-storage-defer-replace'] === 'true',
      projectId,
      databaseId,
      firebaseApiKey: process.env.FIREBASE_API_KEY,
      storageAdapter: resolveExpressStorageAdapter(),
      fetchImpl: expressStorageFetchOverride,
      checkLiveAccountStatus: Boolean(process.env.FIREBASE_API_KEY)
    });

    return res.status(result.status).json({ ...result.body, requestId });
  } catch (err) {
    serverLogger.error('storage_upload_unhandled_error', { error: err }, requestId);
    return res.status(500).json(
      createSafeHttpErrorPayload({
        code: 'STORAGE_UPLOAD_ERROR',
        message: 'Storage upload could not be completed.',
        requestId
      })
    );
  } finally {
    releaseRateLimit?.();
  }
});

app.get('/api/storage/download', async (req, res) => {
  const requestId = res.locals.requestId as string;
  let releaseRateLimit: (() => void) | null = null;
  try {
    const projectId = (process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
    const databaseId = (process.env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();
    const rateUid = await resolveExpressStorageRateUid(req.headers.authorization, projectId);
    const clientIp = extractSafeClientIp({
      cfConnectingIp: req.headers['cf-connecting-ip'] as string | undefined,
      xForwardedFor: req.headers['x-forwarded-for'] as string | undefined,
      remoteAddress: req.socket?.remoteAddress
    });

    const rateDecision = await storageDownloadRateLimiter.acquire({ uid: rateUid, clientIp });
    if (!rateDecision.allowed) {
      res.setHeader('Retry-After', String(rateDecision.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        code: rateDecision.code,
        error: rateDecision.error,
        retryAfterSeconds: rateDecision.retryAfterSeconds,
        requestId
      });
    }
    releaseRateLimit = rateDecision.release;

    const storagePath = typeof req.query.path === 'string' ? req.query.path : '';
    const result = await handleStorageDownload({
      authHeader: req.headers.authorization,
      storagePath,
      projectId,
      databaseId,
      firebaseApiKey: process.env.FIREBASE_API_KEY,
      storageAdapter: resolveExpressStorageAdapter(),
      fetchImpl: expressStorageFetchOverride,
      checkLiveAccountStatus: Boolean(process.env.FIREBASE_API_KEY)
    });

    if (!result.ok) {
      return res.status(result.status).json({ ...result.body, requestId });
    }

    for (const [k, v] of Object.entries(result.headers)) {
      res.setHeader(k, v);
    }
    return res.status(200).send(Buffer.from(result.bytes));
  } catch (err) {
    serverLogger.error('storage_download_unhandled_error', { error: err }, requestId);
    return res.status(500).json(
      createSafeHttpErrorPayload({
        code: 'STORAGE_DOWNLOAD_ERROR',
        message: 'Unable to retrieve the requested file right now.',
        requestId
      })
    );
  } finally {
    releaseRateLimit?.();
  }
});

app.post('/api/storage/delete', async (req, res) => {
  const requestId = res.locals.requestId as string;
  let releaseRateLimit: (() => void) | null = null;
  try {
    const projectId = (process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
    const databaseId = (process.env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();
    const rateUid = await resolveExpressStorageRateUid(req.headers.authorization, projectId);
    const clientIp = extractSafeClientIp({
      cfConnectingIp: req.headers['cf-connecting-ip'] as string | undefined,
      xForwardedFor: req.headers['x-forwarded-for'] as string | undefined,
      remoteAddress: req.socket?.remoteAddress
    });

    const rateDecision = await storageDeleteRateLimiter.acquire({ uid: rateUid, clientIp });
    if (!rateDecision.allowed) {
      res.setHeader('Retry-After', String(rateDecision.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        code: rateDecision.code,
        error: rateDecision.error,
        retryAfterSeconds: rateDecision.retryAfterSeconds,
        requestId
      });
    }
    releaseRateLimit = rateDecision.release;

    const result = await handleStorageDelete({
      authHeader: req.headers.authorization,
      storagePath: req.body?.storagePath,
      projectId,
      databaseId,
      firebaseApiKey: process.env.FIREBASE_API_KEY,
      storageAdapter: resolveExpressStorageAdapter(),
      fetchImpl: expressStorageFetchOverride,
      checkLiveAccountStatus: Boolean(process.env.FIREBASE_API_KEY)
    });

    return res.status(result.status).json({ ...result.body, requestId });
  } catch (err) {
    serverLogger.error('storage_delete_unhandled_error', { error: err }, requestId);
    return res.status(500).json(
      createSafeHttpErrorPayload({
        code: 'STORAGE_DELETE_ERROR',
        message: 'Unable to delete the requested file right now.',
        requestId
      })
    );
  } finally {
    releaseRateLimit?.();
  }
});

// Dynamic Open Graph and direct invite endpoint for /game/:gameId
app.get('/game/:gameId', async (req, res, next) => {
  const { gameId } = req.params;
  const isProd = process.env.NODE_ENV === 'production';
  const userAgent = req.headers['user-agent'] || '';
  const isSocialCrawler = /facebookexternalhit|whatsapp|telegrambot|twitterbot|slackbot|discordbot|applebot|linkedinbot/i.test(userAgent);
  const title = `Join Match on La3ib | لاعب`;
  const description = `Join pickup games and court bookings in Kuwait on La3ib. Stable invitation link: https://la3ibkw.com/game/${encodeURIComponent(gameId)}`;
  const url = `https://la3ibkw.com/game/${encodeURIComponent(gameId)}`;

  if (isSocialCrawler) {
    const crawlerHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${title}</title>
  <meta name="description" content="${description}" />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="${url}" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${description}" />
  <meta property="og:site_name" content="La3ib | لاعب" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${title}" />
  <meta name="twitter:description" content="${description}" />
</head>
<body>
  <p>${description}</p>
  <p><a href="${url}">Open Game in La3ib</a></p>
</body>
</html>`;
    return res.status(200).type('html').send(crawlerHtml);
  }

  if (isProd) {
    try {
      const fs = await import('fs/promises');
      const indexPath = path.resolve(__dirname, 'dist', 'index.html');
      let html = await fs.readFile(indexPath, 'utf-8');
      html = html
        .replace(/<title>.*?<\/title>/, `<title>${title}</title>`)
        .replace(/<meta property="og:title" content=".*?" \/>/, `<meta property="og:title" content="${title}" />`)
        .replace(/<meta property="og:description" content=".*?" \/>/, `<meta property="og:description" content="${description}" />`)
        .replace(/<meta name="twitter:title" content=".*?" \/>/, `<meta name="twitter:title" content="${title}" />`);
      return res.send(html);
    } catch {
      return next();
    }
  }
  next();
});

// Final catch-all Express error middleware (SEC-20: never leaks stack traces in production)
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const requestId = res.locals?.requestId as string | undefined;
  serverLogger.error('express_unhandled_middleware_error', { error: err }, requestId);
  if (res.headersSent) return;
  res.status(500).json(
    createSafeHttpErrorPayload({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected server error occurred.',
      requestId
    })
  );
});

async function start() {
  const portArgIndex = process.argv.indexOf('--port');
  const portFromArgs = portArgIndex !== -1 ? Number(process.argv[portArgIndex + 1]) : null;
  const PORT = portFromArgs || Number(process.env.PORT) || 3000;
  const isProd = process.env.NODE_ENV === 'production';

  // SEC-24: Validate environment, TLS enforcement, and secret hygiene at startup (never prints secret values)
  const envCheck = validateServerEnvironment(process.env);
  if (envCheck.warnings.length > 0) {
    serverLogger.warn('startup_env_warnings', {
      environment: envCheck.environment,
      warnings: envCheck.warnings
    });
  }
  if (!envCheck.ok) {
    serverLogger.error('startup_env_validation_failed', {
      environment: envCheck.environment,
      errors: envCheck.errors
    });
    if (isProd) {
      throw new Error(`Fatal production environment configuration error (${envCheck.errors.length} issue(s)).`);
    }
  }

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, host: '0.0.0.0' },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    serverLogger.info('server_listening', {
      port: PORT,
      environment: envCheck.environment
    });
  });
}

if (!process.env.VITEST) {
  start().catch((err) => {
    serverLogger.error('server_fatal_startup_error', { error: err });
    process.exit(1);
  });
}
