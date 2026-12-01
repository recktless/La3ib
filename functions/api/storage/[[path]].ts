/**
 * Cloudflare Pages Function: /api/storage/[[path]]
 * Option A — $0 Free-Tier Server-Brokered Cloudflare D1 Storage API
 *
 * Routes:
 * - POST /api/storage/upload                      (raw binary body, X-Storage-Category, X-Storage-Target-Id, X-Storage-File-Name)
 * - GET  /api/storage/public/{prefix}/{id}/{file} (edge-cached public avatars, banners, venue photos ONLY)
 * - GET  /api/storage/download?path=...           (authenticated private bookings & support attachments ONLY)
 * - POST /api/storage/delete                      (JSON { storagePath })
 *
 * Zero-Cost Security Architecture:
 * - Uses Cloudflare D1 binding (`env.STORAGE_D1`) — zero paid Firebase/GCP upgrades, zero credit card,
 *   zero Cloud Storage buckets, and zero GCP IAM / `FIREBASE_SERVICE_ACCOUNT_JSON` required.
 * - Verifies Firebase ID token (RS256 + optional live status) and real-time named Firestore DB rules
 *   using the caller's own token.
 * - Enforces strict CORS allowlist, security headers, bounded binary/JSON body caps (5MB max),
 *   per-user & global D1 storage quotas, automatic replacement cleanup, and isolate-persistent
 *   rate limiting via IsolateRateLimiterRegistry (`RATE_LIMIT_KV` / memory).
 * - Fails closed with HTTP 503 if `STORAGE_D1` is not bound.
 */

import {
  DEFAULT_STORAGE_DELETE_LIMITS,
  DEFAULT_STORAGE_DOWNLOAD_LIMITS,
  DEFAULT_STORAGE_PUBLIC_READ_LIMITS,
  DEFAULT_STORAGE_UPLOAD_LIMITS,
  MAX_SERVER_STORAGE_UPLOAD_BYTES,
  handleStorageDelete,
  handleStorageDownload,
  handleStoragePublicRead,
  handleStorageUpload,
  readBoundedBinaryBody
} from '../../../src/lib/storageBroker';
import {
  createCloudflareD1StorageAdapter,
  type D1DatabaseLike,
  type StorageBackendAdapter
} from '../../../src/lib/d1StorageAdapter';
import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  extractBearerToken,
  verifyFirebaseIdToken
} from '../../../src/lib/serverAuth';
import {
  buildCorsHeaders,
  handleCorsPreflight,
  readBoundedJsonBody,
  type CorsEnvConfig
} from '../../../src/lib/serverCors';
import {
  IsolateRateLimiterRegistry,
  extractSafeClientIp,
  resolveRateLimitConfigFromEnv,
  type CloudflareKvNamespaceLike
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
  STORAGE_D1?: D1DatabaseLike;
  RATE_LIMIT_KV?: CloudflareKvNamespaceLike;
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

const STORAGE_CORS_HEADERS = [
  'Content-Type',
  'Authorization',
  'Accept',
  'X-Storage-Category',
  'X-Storage-Target-Id',
  'X-Storage-File-Name',
  'X-Storage-Defer-Replace'
];
const MAX_DELETE_JSON_BYTES = 16 * 1024;
const logger = createSecureLogger('cf:storage-broker');
const storageRateLimiterRegistry = new IsolateRateLimiterRegistry();

export function _resetCfStorageBrokerStateForTests(): void {
  storageRateLimiterRegistry.resetForTests();
}

function resolveAction(params: Record<string, string | string[]>): string {
  const raw = params?.path;
  if (Array.isArray(raw)) return raw.join('/').replace(/^\/+|\/+$/g, '').trim();
  return typeof raw === 'string' ? raw.replace(/^\/+|\/+$/g, '').trim() : '';
}

function resolveStorageAdapter(env: Env): StorageBackendAdapter | null {
  if (env.STORAGE_D1 && typeof env.STORAGE_D1.prepare === 'function' && typeof env.STORAGE_D1.batch === 'function') {
    return createCloudflareD1StorageAdapter(env.STORAGE_D1);
  }
  return null;
}

function getCorsForRequest(request: Request, env: Env) {
  return buildCorsHeaders(request, {
    env,
    allowedMethods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: STORAGE_CORS_HEADERS,
    allowCredentials: false
  });
}

function getEdgeCache(): Cache | null {
  try {
    const cfCaches = (globalThis as any).caches;
    if (cfCaches && cfCaches.default && typeof cfCaches.default.match === 'function') {
      return cfCaches.default as Cache;
    }
  } catch {
    // Non-Workers runtime (Node/Vitest)
  }
  return null;
}

export const onRequestOptions: PagesFunction<Env> = async (context) => {
  return handleCorsPreflight(context.request, {
    env: context.env,
    allowedMethods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: STORAGE_CORS_HEADERS,
    allowCredentials: false
  });
};

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { request, env, params } = context;
  const requestId = getOrCreateRequestId(request.headers.get('X-Request-Id'));
  const { headers } = getCorsForRequest(request, env);
  headers.set('X-Request-Id', requestId);

  const action = resolveAction(params);
  const clientIp = extractSafeClientIp({
    cfConnectingIp: request.headers.get('CF-Connecting-IP'),
    xForwardedFor: request.headers.get('X-Forwarded-For')
  });

  // ---------------------------------------------------------------------------
  // 1. PUBLIC DISPLAY MEDIA: GET /api/storage/public/{users|venues}/{id}/{file}
  // ---------------------------------------------------------------------------
  if (action.startsWith('public/')) {
    const publicStoragePath = action.slice('public/'.length);

    // Check Cloudflare edge cache first (immutable public images = 0 D1 reads on cache hit)
    const edgeCache = getEdgeCache();
    const cacheKey = new Request(new URL(request.url).toString(), { method: 'GET' });
    if (edgeCache) {
      try {
        const cached = await edgeCache.match(cacheKey);
        if (cached) {
          return cached;
        }
      } catch {
        // Proceed to D1 lookup if edge cache check fails
      }
    }

    const rules = resolveRateLimitConfigFromEnv(DEFAULT_STORAGE_PUBLIC_READ_LIMITS, env, 'STORAGE_PUBLIC');
    const limiter = storageRateLimiterRegistry.getOrCreate({
      namespace: 'cf_storage_public',
      rules,
      env
    });
    const rateDecision = await limiter.acquire({ uid: `public:${clientIp}`, clientIp });
    if (!rateDecision.allowed) {
      headers.set('Retry-After', String(rateDecision.retryAfterSeconds));
      return new Response(
        JSON.stringify({
          success: false,
          code: rateDecision.code,
          error: rateDecision.error,
          retryAfterSeconds: rateDecision.retryAfterSeconds,
          requestId
        }),
        { status: 429, headers }
      );
    }

    try {
      const result = await handleStoragePublicRead({
        storagePath: publicStoragePath,
        storageAdapter: resolveStorageAdapter(env)
      });

      if (!result.ok) {
        return new Response(JSON.stringify({ ...result.body, requestId }), {
          status: result.status,
          headers
        });
      }

      const binaryHeaders = new Headers(headers);
      for (const [k, v] of Object.entries(result.headers)) {
        binaryHeaders.set(k, v);
      }
      const response = new Response(result.bytes as unknown as BodyInit, {
        status: 200,
        headers: binaryHeaders
      });

      if (edgeCache && typeof context.waitUntil === 'function') {
        context.waitUntil(edgeCache.put(cacheKey, response.clone()).catch(() => {}));
      }

      return response;
    } catch (err) {
      logger.error('storage_public_read_unhandled_error', { error: err }, requestId);
      return new Response(
        JSON.stringify(
          createSafeHttpErrorPayload({
            code: 'STORAGE_READ_ERROR',
            message: 'Unable to retrieve the requested image right now.',
            requestId
          })
        ),
        { status: 500, headers }
      );
    } finally {
      rateDecision.release();
    }
  }

  // ---------------------------------------------------------------------------
  // 2. PRIVATE AUTHENTICATED DOWNLOAD: GET /api/storage/download?path=...
  // ---------------------------------------------------------------------------
  if (action !== 'download') {
    return new Response(
      JSON.stringify({ success: false, code: 'UNKNOWN_STORAGE_ACTION', error: 'Unknown storage endpoint.', requestId }),
      { status: 404, headers }
    );
  }

  const projectId = (env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const databaseId = (env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();
  const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');

  const rawToken = extractBearerToken(authHeader);
  let rateUid = 'anonymous';
  if (rawToken) {
    const preAuth = await verifyFirebaseIdToken(rawToken, { projectId });
    if (preAuth.valid && preAuth.user) {
      rateUid = preAuth.user.uid;
    }
  }

  const rules = resolveRateLimitConfigFromEnv(DEFAULT_STORAGE_DOWNLOAD_LIMITS, env, 'STORAGE_DOWNLOAD');
  const limiter = storageRateLimiterRegistry.getOrCreate({
    namespace: 'cf_storage_download',
    rules,
    env
  });

  const rateDecision = await limiter.acquire({ uid: rateUid, clientIp });
  if (!rateDecision.allowed) {
    headers.set('Retry-After', String(rateDecision.retryAfterSeconds));
    return new Response(
      JSON.stringify({
        success: false,
        code: rateDecision.code,
        error: rateDecision.error,
        retryAfterSeconds: rateDecision.retryAfterSeconds,
        requestId
      }),
      { status: 429, headers }
    );
  }

  try {
    const url = new URL(request.url);
    const storagePath = url.searchParams.get('path');

    const result = await handleStorageDownload({
      authHeader,
      storagePath,
      projectId,
      databaseId,
      firebaseApiKey: env.FIREBASE_API_KEY,
      storageAdapter: resolveStorageAdapter(env),
      checkLiveAccountStatus: Boolean(env.FIREBASE_API_KEY)
    });

    if (!result.ok) {
      return new Response(JSON.stringify({ ...result.body, requestId }), {
        status: result.status,
        headers
      });
    }

    const binaryHeaders = new Headers(headers);
    for (const [k, v] of Object.entries(result.headers)) {
      binaryHeaders.set(k, v);
    }
    return new Response(result.bytes as unknown as BodyInit, {
      status: 200,
      headers: binaryHeaders
    });
  } catch (err) {
    logger.error('storage_download_unhandled_error', { error: err }, requestId);
    return new Response(
      JSON.stringify(
        createSafeHttpErrorPayload({
          code: 'STORAGE_DOWNLOAD_ERROR',
          message: 'Unable to retrieve the requested file right now.',
          requestId
        })
      ),
      { status: 500, headers }
    );
  } finally {
    rateDecision.release();
  }
};

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { request, env, params } = context;
  const requestId = getOrCreateRequestId(request.headers.get('X-Request-Id'));
  const { headers } = getCorsForRequest(request, env);
  headers.set('X-Request-Id', requestId);

  const action = resolveAction(params);
  if (action !== 'upload' && action !== 'delete') {
    return new Response(
      JSON.stringify({ success: false, code: 'UNKNOWN_STORAGE_ACTION', error: 'Unknown storage endpoint.', requestId }),
      { status: 404, headers }
    );
  }

  const projectId = (env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const databaseId = (env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();
  const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');

  const rawToken = extractBearerToken(authHeader);
  let rateUid = 'anonymous';
  if (rawToken) {
    const preAuth = await verifyFirebaseIdToken(rawToken, { projectId });
    if (preAuth.valid && preAuth.user) {
      rateUid = preAuth.user.uid;
    }
  }

  const isUpload = action === 'upload';
  const rules = resolveRateLimitConfigFromEnv(
    isUpload ? DEFAULT_STORAGE_UPLOAD_LIMITS : DEFAULT_STORAGE_DELETE_LIMITS,
    env,
    isUpload ? 'STORAGE_UPLOAD' : 'STORAGE_DELETE'
  );
  const limiter = storageRateLimiterRegistry.getOrCreate({
    namespace: isUpload ? 'cf_storage_upload' : 'cf_storage_delete',
    rules,
    env
  });
  const clientIp = extractSafeClientIp({
    cfConnectingIp: request.headers.get('CF-Connecting-IP'),
    xForwardedFor: request.headers.get('X-Forwarded-For')
  });

  const rateDecision = await limiter.acquire({ uid: rateUid, clientIp });
  if (!rateDecision.allowed) {
    headers.set('Retry-After', String(rateDecision.retryAfterSeconds));
    return new Response(
      JSON.stringify({
        success: false,
        code: rateDecision.code,
        error: rateDecision.error,
        retryAfterSeconds: rateDecision.retryAfterSeconds,
        requestId
      }),
      { status: 429, headers }
    );
  }

  try {
    const storageAdapter = resolveStorageAdapter(env);

    if (isUpload) {
      const bodyResult = await readBoundedBinaryBody(request, MAX_SERVER_STORAGE_UPLOAD_BYTES);
      if (!bodyResult.ok) {
        return new Response(
          JSON.stringify({ success: false, code: bodyResult.code, error: bodyResult.error, requestId }),
          { status: bodyResult.status, headers }
        );
      }

      const deferReplace = request.headers.get('X-Storage-Defer-Replace') === 'true';

      const result = await handleStorageUpload({
        authHeader,
        category: request.headers.get('X-Storage-Category'),
        targetId: request.headers.get('X-Storage-Target-Id'),
        fileName: request.headers.get('X-Storage-File-Name'),
        contentType: request.headers.get('Content-Type'),
        bytes: bodyResult.bytes,
        deferReplace,
        projectId,
        databaseId,
        firebaseApiKey: env.FIREBASE_API_KEY,
        storageAdapter,
        checkLiveAccountStatus: Boolean(env.FIREBASE_API_KEY)
      });

      return new Response(JSON.stringify({ ...result.body, requestId }), {
        status: result.status,
        headers
      });
    }

    // Delete endpoint (bounded JSON body)
    const parsed = await readBoundedJsonBody<{ storagePath?: string }>(request, MAX_DELETE_JSON_BYTES);
    if (!parsed.ok) {
      return new Response(
        JSON.stringify({ success: false, error: parsed.error, requestId }),
        { status: parsed.status, headers }
      );
    }

    const result = await handleStorageDelete({
      authHeader,
      storagePath: parsed.data?.storagePath,
      projectId,
      databaseId,
      firebaseApiKey: env.FIREBASE_API_KEY,
      storageAdapter,
      checkLiveAccountStatus: Boolean(env.FIREBASE_API_KEY)
    });

    return new Response(JSON.stringify({ ...result.body, requestId }), {
      status: result.status,
      headers
    });
  } catch (err) {
    logger.error('storage_broker_unhandled_error', { action, error: err }, requestId);
    return new Response(
      JSON.stringify(
        createSafeHttpErrorPayload({
          code: 'STORAGE_BROKER_ERROR',
          message: 'Storage request could not be completed.',
          requestId
        })
      ),
      { status: 500, headers }
    );
  } finally {
    rateDecision.release();
  }
};

export const onRequest: PagesFunction<Env> = async (context) => {
  const method = context.request.method.toUpperCase();
  if (method === 'OPTIONS') return onRequestOptions(context);
  if (method === 'GET') return onRequestGet(context);
  if (method === 'POST') return onRequestPost(context);

  const { headers } = getCorsForRequest(context.request, context.env);
  return new Response(
    JSON.stringify({ success: false, error: `Method ${method} not allowed.` }),
    { status: 405, headers }
  );
};
