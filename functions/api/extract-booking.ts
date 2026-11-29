/**
 * Cloudflare Pages Function: /api/extract-booking
 * Universal Booking Confirmation Document Extraction API with Gemini AI
 *
 * Security (SEC-01, SEC-07, SEC-09, SEC-20, SEC-24):
 * - Strict CORS allowlist (no wildcard `*`) + security headers + `X-Request-Id` correlation.
 * - Cryptographic RS256 Firebase ID token verification (Web Crypto + Google JWKs, fail-closed).
 * - Authoritative `/accountLifecycle/{uid}` & `/userModeration/{uid}` checks (blocks deleted, banned, hosting-restricted).
 * - Server-side rate limiting (per-UID primary + per-IP secondary + atomic concurrency guard) returning 429 + Retry-After.
 * - Bounded JSON payload (~13.8MB, coordinated with 10MB decoded file cap), strict MIME allowlist,
 *   base64/data-URL validation, magic-byte signature verification, and anti-SSRF URL rejection BEFORE Gemini call.
 * - Per-UID SHA-256 deduplication cache, explicit Gemini timeout, ZERO cost-multiplying retries.
 * - Structured redacted logging (never logs API keys, tokens, raw documents, or extracted PII).
 */

import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  requireActiveUser
} from '../../src/lib/serverAuth';
import {
  buildCorsHeaders,
  handleCorsPreflight,
  readBoundedJsonBody,
  type CorsEnvConfig
} from '../../src/lib/serverCors';
import {
  executeBookingExtractionWithGemini,
  MAX_BOOKING_JSON_BODY_BYTES,
  resolveGeminiTimeoutMs,
  ScopedExtractionCache,
  validateBookingExtractionPayload,
  type GeminiInvokeFn
} from '../../src/lib/bookingExtractionSecurity';
import {
  DEFAULT_BOOKING_EXTRACTION_LIMITS,
  extractSafeClientIp,
  IsolateRateLimiterRegistry,
  resolveRateLimitConfigFromEnv,
  type CloudflareKvNamespaceLike,
  type RateLimitRuleConfig
} from '../../src/lib/rateLimiter';
import {
  createSafeHttpErrorPayload,
  createSecureLogger,
  getOrCreateRequestId
} from '../../src/lib/secureLogger';

interface Env extends CorsEnvConfig {
  GEMINI_API_KEY?: string;
  GEMINI_EXTRACTION_TIMEOUT_MS?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_API_KEY?: string;
  FIRESTORE_DATABASE_ID?: string;
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  RATE_LIMIT_KV?: CloudflareKvNamespaceLike;
  BOOKING_EXTRACT_UID_WINDOW_MAX?: string;
  BOOKING_EXTRACT_UID_DAILY_MAX?: string;
  BOOKING_EXTRACT_IP_WINDOW_MAX?: string;
  BOOKING_EXTRACT_IP_DAILY_MAX?: string;
  BOOKING_EXTRACT_MAX_CONCURRENT_UID?: string;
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

const logger = createSecureLogger('cf:extract-booking');

const bookingRateLimiterRegistry = new IsolateRateLimiterRegistry();
let testBaseBookingRules: Partial<RateLimitRuleConfig> | undefined;
const extractionCache = new ScopedExtractionCache();
let customGeminiInvoker: GeminiInvokeFn | undefined;

export function _setCfBookingGeminiInvokerForTests(invoker?: GeminiInvokeFn): void {
  customGeminiInvoker = invoker;
}

export function _resetCfExtractBookingStateForTests(customRules?: Partial<typeof DEFAULT_BOOKING_EXTRACTION_LIMITS>): void {
  extractionCache.clear();
  customGeminiInvoker = undefined;
  testBaseBookingRules = customRules ? { ...customRules } : undefined;
  bookingRateLimiterRegistry.resetForTests();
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

  const jsonResponse = (data: Record<string, any>, status = 200): Response =>
    new Response(JSON.stringify(data), { status, headers });

  let releaseRateLimit: (() => void) | null = null;

  try {
    const projectId = env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID;
    const databaseId = (env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');

    // 1. Authoritative Authentication + Lifecycle + SEC-01 Moderation Check
    const authResult = await requireActiveUser(authHeader, {
      projectId,
      databaseId,
      firebaseApiKey: env.FIREBASE_API_KEY,
      checkLiveAccountStatus: Boolean(env.FIREBASE_API_KEY),
      requireHostingPrivilege: true
    });

    if (!authResult.ok) {
      logger.warn('auth_rejected', { code: authResult.code, statusCode: authResult.statusCode }, requestId);
      return jsonResponse(
        {
          success: false,
          code: authResult.code,
          error: authResult.error,
          requestId
        },
        authResult.statusCode
      );
    }

    const uid = authResult.user.uid;
    const clientIp = extractSafeClientIp({
      cfConnectingIp: request.headers.get('CF-Connecting-IP'),
      xForwardedFor: request.headers.get('X-Forwarded-For'),
      trustProxy: false
    });

    // 2. Bounded JSON Payload Parsing (enforced BEFORE base64 decoding & BEFORE Gemini)
    const parsedBody = await readBoundedJsonBody<Record<string, unknown>>(request, MAX_BOOKING_JSON_BODY_BYTES);
    if (!parsedBody.ok) {
      logger.warn('payload_envelope_rejected', { uid, status: parsedBody.status }, requestId);
      return jsonResponse(
        createSafeHttpErrorPayload({
          code: parsedBody.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_PAYLOAD',
          message:
            parsedBody.status === 413
              ? 'Document exceeds the 10MB limit. Please upload a smaller file.'
              : parsedBody.error,
          requestId
        }),
        parsedBody.status
      );
    }

    // 3. Strict MIME, Base64, Magic-Byte & Anti-SSRF Validation (BEFORE rate-limit budget burn or Gemini)
    const validation = validateBookingExtractionPayload(parsedBody.data);
    if (!validation.ok) {
      logger.warn('payload_validation_rejected', { uid, code: validation.code, statusCode: validation.statusCode }, requestId);
      return jsonResponse(
        createSafeHttpErrorPayload({
          code: validation.code,
          message: validation.error,
          requestId
        }),
        validation.statusCode
      );
    }

    // 4. Server-Side Rate Limiting & Atomic Concurrency Guard (per-UID primary + per-IP secondary)
    // Cached at isolate scope keyed by resolved config + store identity so counters, local shadows,
    // and in-flight concurrency guards ALWAYS persist across requests (memory, KV, or Firestore).
    const baseRules: RateLimitRuleConfig = testBaseBookingRules
      ? { ...DEFAULT_BOOKING_EXTRACTION_LIMITS, ...testBaseBookingRules }
      : DEFAULT_BOOKING_EXTRACTION_LIMITS;
    const resolvedRules = resolveRateLimitConfigFromEnv(baseRules, env, 'BOOKING_EXTRACT');
    const limiter = bookingRateLimiterRegistry.getOrCreate({
      namespace: 'cf_extract_booking',
      rules: resolvedRules,
      env
    });

    const rateDecision = await limiter.acquire({ uid, clientIp });
    if (!rateDecision.allowed) {
      headers.set('Retry-After', String(rateDecision.retryAfterSeconds));
      logger.warn(
        'rate_limit_exceeded',
        { uid, scope: rateDecision.scope, code: rateDecision.code, retryAfterSeconds: rateDecision.retryAfterSeconds },
        requestId
      );
      return jsonResponse(
        createSafeHttpErrorPayload({
          code: rateDecision.code,
          message: rateDecision.error,
          errorAr: rateDecision.errorAr,
          retryAfterSeconds: rateDecision.retryAfterSeconds,
          requestId
        }),
        429
      );
    }
    releaseRateLimit = rateDecision.release;
    headers.set('X-RateLimit-Remaining', String(rateDecision.remainingUidWindow));

    // 5. Gemini API Key Check (server-side only, never exposed to client)
    const apiKey = env.GEMINI_API_KEY || (typeof process !== 'undefined' ? process.env?.GEMINI_API_KEY : undefined);
    if (!apiKey || !apiKey.trim()) {
      logger.error('gemini_api_key_missing', { uid }, requestId);
      return jsonResponse(
        createSafeHttpErrorPayload({
          code: 'EXTRACTION_SERVICE_UNCONFIGURED',
          message: 'Automatic booking extraction is currently unavailable. Please enter details manually.',
          errorAr: 'خدمة التحليل التلقائي غير متاحة حالياً. يرجى إدخال التفاصيل يدوياً.',
          requestId
        }),
        503
      );
    }

    // 6. Execute Gemini Extraction (per-UID SHA-256 cache + explicit timeout + zero blind retries)
    const timeoutMs = resolveGeminiTimeoutMs(env.GEMINI_EXTRACTION_TIMEOUT_MS);
    const extractionResult = await executeBookingExtractionWithGemini({
      uid,
      payload: validation.payload,
      apiKey: apiKey.trim(),
      timeoutMs,
      cache: extractionCache,
      invokeGemini: customGeminiInvoker
    });

    if (!extractionResult.ok) {
      logger.warn(
        'extraction_failed',
        {
          uid,
          code: extractionResult.code,
          statusCode: extractionResult.statusCode,
          mimeType: validation.payload.mimeType,
          decodedBytes: validation.payload.decodedBytes,
          durationMs: extractionResult.durationMs
        },
        requestId
      );
      return jsonResponse(
        createSafeHttpErrorPayload({
          code: extractionResult.code,
          message: extractionResult.error,
          errorAr: extractionResult.errorAr,
          requestId
        }),
        extractionResult.statusCode
      );
    }

    logger.info(
      'extraction_succeeded',
      {
        uid,
        mimeType: validation.payload.mimeType,
        decodedBytes: validation.payload.decodedBytes,
        cached: extractionResult.cached,
        durationMs: extractionResult.durationMs
      },
      requestId
    );

    return jsonResponse(
      {
        success: true,
        cached: extractionResult.cached,
        fileName: validation.payload.fileName,
        extraction: extractionResult.extraction,
        data: extractionResult.extraction,
        requestId
      },
      200
    );
  } catch (err) {
    logger.error('extraction_unhandled_error', { error: err }, requestId);
    return jsonResponse(
      createSafeHttpErrorPayload({
        code: 'EXTRACTION_INTERNAL_ERROR',
        message: 'Failed to analyze booking document. You can still enter your booking details manually.',
        errorAr: 'تعذر تحليل مستند الحجز. لا يزال بإمكانك إدخال التفاصيل يدوياً.',
        requestId
      }),
      500
    );
  } finally {
    releaseRateLimit?.();
  }
};
