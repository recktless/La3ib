/**
 * Cloudflare Pages Function: /api/admin/[[path]]
 * Authoritative edge handler for administrative action endpoints (SEC-06, SEC-07, SEC-11).
 *
 * Security:
 * - Strictly requires a verified Firebase Auth Bearer ID token + active `/admins/{uid}` registry record.
 * - NEVER accepts Coming Soon bypass cookies, bypass tokens, or hardcoded emails.
 * - Enforces strict CORS allowlist and bounded JSON payload size (64KB).
 */

import { executeAdminAction } from '../../../src/lib/adminOperations';
import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID
} from '../../../src/lib/serverAuth';
import {
  buildCorsHeaders,
  handleCorsPreflight,
  readBoundedJsonBody,
  type CorsEnvConfig
} from '../../../src/lib/serverCors';
import {
  createSafeHttpErrorPayload,
  createSecureLogger,
  getOrCreateRequestId
} from '../../../src/lib/secureLogger';
import {
  createCloudflareD1StorageAdapter,
  type D1DatabaseLike
} from '../../../src/lib/d1StorageAdapter';

interface Env extends CorsEnvConfig {
  FIREBASE_PROJECT_ID?: string;
  FIRESTORE_DATABASE_ID?: string;
  FIREBASE_API_KEY?: string;
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  STORAGE_D1?: D1DatabaseLike;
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

const MAX_ADMIN_PAYLOAD_BYTES = 64 * 1024; // 64KB strict cap for admin JSON actions
const logger = createSecureLogger('cf:admin-router');

export const onRequestOptions: PagesFunction<Env> = async (context) => {
  return handleCorsPreflight(context.request, {
    env: context.env,
    allowedMethods: ['POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    allowCredentials: false
  });
};

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { request, env, params } = context;
  const requestId = getOrCreateRequestId(request.headers.get('X-Request-Id'));
  const { headers } = buildCorsHeaders(request, {
    env,
    allowedMethods: ['POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    allowCredentials: false
  });
  headers.set('X-Request-Id', requestId);

  const actionPath = Array.isArray(params.path) ? params.path.join('/') : (params.path || '');
  const databaseId = (env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();

  if (!databaseId || databaseId === '(default)') {
    logger.error('invalid_firestore_database_config', { actionPath }, requestId);
    return new Response(
      JSON.stringify(
        createSafeHttpErrorPayload({
          code: 'SERVER_CONFIG_ERROR',
          message: 'Administrator service database configuration is invalid.',
          requestId
        })
      ),
      { status: 503, headers }
    );
  }

  const parsed = await readBoundedJsonBody<Record<string, any>>(request, MAX_ADMIN_PAYLOAD_BYTES);
  if (!parsed.ok) {
    return new Response(
      JSON.stringify({ success: false, error: parsed.error, requestId }),
      { status: parsed.status, headers }
    );
  }

  const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');

  try {
    const result = await executeAdminAction({
      action: actionPath,
      authHeader,
      body: parsed.data,
      projectId: env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID,
      databaseId,
      firebaseApiKey: env.FIREBASE_API_KEY,
      serviceAccountJson: env.FIREBASE_SERVICE_ACCOUNT_JSON,
      storageAdapter: env.STORAGE_D1 ? createCloudflareD1StorageAdapter(env.STORAGE_D1) : null,
      checkLiveAccountStatus: Boolean(env.FIREBASE_API_KEY)
    });

    return new Response(JSON.stringify({ ...result.body, requestId }), {
      status: result.status,
      headers
    });
  } catch (err) {
    logger.error('admin_action_unhandled_error', { actionPath, error: err }, requestId);
    return new Response(
      JSON.stringify(
        createSafeHttpErrorPayload({
          code: 'ADMIN_ACTION_ERROR',
          message: 'Administrator action could not be completed.',
          requestId
        })
      ),
      { status: 500, headers }
    );
  }
};

export const onRequest: PagesFunction<Env> = async (context) => {
  const method = context.request.method.toUpperCase();
  if (method === 'OPTIONS') return onRequestOptions(context);
  if (method === 'POST') return onRequestPost(context);

  const { headers } = buildCorsHeaders(context.request, {
    env: context.env,
    allowedMethods: ['POST', 'OPTIONS'],
    allowCredentials: false
  });
  return new Response(
    JSON.stringify({ success: false, error: `Method ${method} not allowed.` }),
    { status: 405, headers }
  );
};
