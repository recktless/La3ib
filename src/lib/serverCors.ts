/**
 * Strict CORS, Origin Allowlist & Request Guard Utilities (SEC-07)
 *
 * Runtime-agnostic (Cloudflare Pages Functions + Node.js Express).
 * - Explicit production origin allowlist (`https://la3ibkw.com`, `https://www.la3ibkw.com`, plus env ALLOWED_ORIGINS)
 * - Localhost origins allowed ONLY in non-production / development environments
 * - Never reflects arbitrary Origin headers
 * - Never emits wildcard `*` with `Access-Control-Allow-Credentials: true`
 * - Always emits `Vary: Origin` and `X-Content-Type-Options: nosniff`
 */

export const PRODUCTION_ALLOWED_ORIGINS: readonly string[] = [
  'https://la3ibkw.com',
  'https://www.la3ibkw.com'
];

export const DEV_ALLOWED_ORIGINS: readonly string[] = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173'
];

export interface CorsEnvConfig {
  NODE_ENV?: string;
  ENVIRONMENT?: string;
  CF_PAGES?: string;
  CF_PAGES_BRANCH?: string;
  ALLOWED_ORIGINS?: string;
}

export interface CorsPolicyOptions {
  env?: CorsEnvConfig;
  isDevelopment?: boolean;
  allowedMethods?: string[];
  allowedHeaders?: string[];
  allowCredentials?: boolean;
  extraAllowedOrigins?: string[];
}

export function isDevelopmentRuntime(env?: CorsEnvConfig): boolean {
  const nodeEnv = (env?.NODE_ENV ?? (typeof process !== 'undefined' ? process.env?.NODE_ENV : undefined) ?? '').toLowerCase();
  const environment = (env?.ENVIRONMENT ?? (typeof process !== 'undefined' ? process.env?.ENVIRONMENT : undefined) ?? '').toLowerCase();
  const cfPages = env?.CF_PAGES ?? (typeof process !== 'undefined' ? process.env?.CF_PAGES : undefined);
  const cfBranch = (env?.CF_PAGES_BRANCH ?? (typeof process !== 'undefined' ? process.env?.CF_PAGES_BRANCH : undefined) ?? '').toLowerCase();

  if (nodeEnv === 'production' || environment === 'production') {
    return false;
  }
  // On Cloudflare Pages production branch (`main` / `production`), default to production strictness
  if (cfPages === '1' && (cfBranch === 'main' || cfBranch === 'master' || cfBranch === 'production' || !cfBranch)) {
    return false;
  }
  return nodeEnv === 'development' || nodeEnv === 'test' || environment === 'development' || (!cfPages && nodeEnv !== 'production');
}

function normalizeOrigin(raw: string): string | null {
  try {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'null') return null;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return null;
  }
}

export function getAllowedOrigins(options: CorsPolicyOptions = {}): Set<string> {
  const env = options.env;
  const isDev = options.isDevelopment ?? isDevelopmentRuntime(env);
  const allowed = new Set<string>();

  for (const origin of PRODUCTION_ALLOWED_ORIGINS) {
    allowed.add(origin.toLowerCase());
  }

  const rawEnvOrigins = env?.ALLOWED_ORIGINS ?? (typeof process !== 'undefined' ? process.env?.ALLOWED_ORIGINS : undefined) ?? '';
  if (rawEnvOrigins) {
    for (const part of rawEnvOrigins.split(',')) {
      const normalized = normalizeOrigin(part);
      if (!normalized) continue;
      // In production, reject insecure http:// origins in ALLOWED_ORIGINS
      if (!isDev && normalized.startsWith('http://')) continue;
      allowed.add(normalized);
    }
  }

  if (options.extraAllowedOrigins) {
    for (const part of options.extraAllowedOrigins) {
      const normalized = normalizeOrigin(part);
      if (!normalized) continue;
      if (!isDev && normalized.startsWith('http://')) continue;
      allowed.add(normalized);
    }
  }

  if (isDev) {
    for (const origin of DEV_ALLOWED_ORIGINS) {
      allowed.add(origin.toLowerCase());
    }
  }

  return allowed;
}

export function evaluateOrigin(
  originHeader: string | null | undefined,
  options: CorsPolicyOptions = {}
): { hasOrigin: boolean; allowed: boolean; normalizedOrigin: string | null } {
  if (!originHeader || !originHeader.trim()) {
    return { hasOrigin: false, allowed: true, normalizedOrigin: null };
  }
  const normalized = normalizeOrigin(originHeader);
  if (!normalized) {
    return { hasOrigin: true, allowed: false, normalizedOrigin: null };
  }
  const allowlist = getAllowedOrigins(options);
  return {
    hasOrigin: true,
    allowed: allowlist.has(normalized),
    normalizedOrigin: allowlist.has(normalized) ? normalized : null
  };
}

export function buildCorsHeaders(
  request: Request,
  options: CorsPolicyOptions = {}
): { headers: Headers; originAllowed: boolean } {
  const headers = new Headers();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Vary', 'Origin');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
  headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  headers.set('Cache-Control', 'no-store');

  const origin = request.headers.get('Origin');
  const evaluation = evaluateOrigin(origin, options);

  const methods = (options.allowedMethods && options.allowedMethods.length > 0
    ? options.allowedMethods
    : ['POST', 'OPTIONS']
  ).join(', ');
  const allowedHeaders = (options.allowedHeaders && options.allowedHeaders.length > 0
    ? options.allowedHeaders
    : ['Content-Type', 'Authorization', 'Accept']
  ).join(', ');

  if (evaluation.hasOrigin && evaluation.allowed && evaluation.normalizedOrigin) {
    headers.set('Access-Control-Allow-Origin', evaluation.normalizedOrigin);
    if (options.allowCredentials) {
      headers.set('Access-Control-Allow-Credentials', 'true');
    }
    headers.set('Access-Control-Allow-Methods', methods);
    headers.set('Access-Control-Allow-Headers', allowedHeaders);
    headers.set('Access-Control-Max-Age', '86400');
  }

  return { headers, originAllowed: evaluation.allowed };
}

export function handleCorsPreflight(
  request: Request,
  options: CorsPolicyOptions = {}
): Response {
  const { headers, originAllowed } = buildCorsHeaders(request, options);
  if (!originAllowed) {
    return new Response(
      JSON.stringify({ success: false, error: 'Cross-origin request from this origin is not permitted.' }),
      { status: 403, headers }
    );
  }
  return new Response(null, { status: 204, headers });
}

export async function readBoundedJsonBody<T = Record<string, any>>(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; data: T } | { ok: false; status: 400 | 413 | 415; error: string }> {
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  if (contentType && !contentType.includes('application/json')) {
    return {
      ok: false,
      status: 415,
      error: 'Unsupported Content-Type. Expected application/json.'
    };
  }

  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const parsedLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `Request payload exceeds the maximum allowed size (${Math.round(maxBytes / 1024)}KB).`
      };
    }
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return { ok: false, status: 400, error: 'Unable to read request body.' };
  }

  const byteLength = new TextEncoder().encode(rawText).byteLength;
  if (byteLength > maxBytes) {
    return {
      ok: false,
      status: 413,
      error: `Request payload exceeds the maximum allowed size (${Math.round(maxBytes / 1024)}KB).`
    };
  }

  if (!rawText.trim()) {
    return { ok: true, data: {} as T };
  }

  try {
    const parsed = JSON.parse(rawText);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
    }
    return { ok: true, data: parsed as T };
  } catch {
    return { ok: false, status: 400, error: 'Malformed JSON payload.' };
  }
}
