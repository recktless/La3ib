/**
 * Secrets, TLS & Environment Configuration Security Validator (SEC-24)
 *
 * Runtime-agnostic validator for Express/Node.js and Cloudflare Pages Functions.
 * Guarantees:
 * - Strict separation between development, preview, test, and production runtimes.
 * - Rejects TLS verification bypasses (e.g., `NODE_TLS_REJECT_UNAUTHORIZED=0`).
 * - Rejects private server secrets accidentally placed in `VITE_*` browser-exposed env vars.
 * - Enforces HTTPS-only outbound external integration URLs (blocks plaintext `http://` & SSRF metadata/private hosts).
 * - Never prints or returns actual secret values in validation diagnostics.
 */

import { DEFAULT_FIREBASE_PROJECT_ID, DEFAULT_FIRESTORE_DATABASE_ID } from './serverModerationCheck';

export type RuntimeEnvironment = 'production' | 'preview' | 'development' | 'test';

export interface EnvValidationResult {
  ok: boolean;
  environment: RuntimeEnvironment;
  errors: string[];
  warnings: string[];
}

/**
 * Names of server-only secrets that MUST NEVER be exposed under a `VITE_` prefix.
 */
export const PRIVATE_SERVER_SECRET_PATTERNS: readonly RegExp[] = [
  /^VITE_.*GEMINI.*KEY/i,
  /^VITE_.*ZOHO.*(SECRET|TOKEN|PASSWORD|PASS)/i,
  /^VITE_.*SERVICE_ACCOUNT/i,
  /^VITE_.*PRIVATE_KEY/i,
  /^VITE_.*ADMIN_BYPASS_SECRET/i,
  /^VITE_.*SMTP_PASS/i
];

export const ALLOWED_ZOHO_SMTP_HOSTS = new Set<string>([
  'smtp.zoho.com',
  'smtp.zoho.eu',
  'smtp.zoho.in',
  'smtp.zoho.com.au',
  'smtp.zoho.com.sa',
  'smtp.zoho.ca',
  'smtp.zoho.jp',
  'smtppro.zoho.com',
  'smtppro.zoho.eu',
  'smtppro.zoho.in',
  'smtppro.zoho.com.au',
  'smtppro.zoho.com.sa'
]);

const ALLOWED_ZOHO_DOMAIN_RE = /^(accounts|mail)\.zoho\.(com|eu|in|com\.au|com\.sa|ca|jp)$/i;

const PRIVATE_OR_METADATA_HOST_RE =
  /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1|169\.254\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+|metadata\.google\.internal)$/i;

export function resolveRuntimeEnvironment(env: Record<string, string | undefined> = {}): RuntimeEnvironment {
  const nodeEnv = (env.NODE_ENV || '').toLowerCase().trim();
  const explicitEnv = (env.ENVIRONMENT || '').toLowerCase().trim();
  const cfPages = env.CF_PAGES;
  const cfBranch = (env.CF_PAGES_BRANCH || '').toLowerCase().trim();

  if (nodeEnv === 'test' || env.VITEST === 'true') {
    return 'test';
  }
  if (explicitEnv === 'production' || nodeEnv === 'production') {
    return 'production';
  }
  if (explicitEnv === 'preview') {
    return 'preview';
  }
  if (cfPages === '1') {
    if (!cfBranch || cfBranch === 'main' || cfBranch === 'master' || cfBranch === 'production') {
      return 'production';
    }
    return 'preview';
  }
  return 'development';
}

export function isTlsVerificationDisabled(env: Record<string, string | undefined> = {}): boolean {
  const raw = (env.NODE_TLS_REJECT_UNAUTHORIZED || '').trim().toLowerCase();
  return raw === '0' || raw === 'false' || raw === 'no';
}

export interface OutboundUrlCheckResult {
  valid: boolean;
  normalizedUrl?: string;
  reason?: string;
}

/**
 * Validates that an outbound integration URL uses HTTPS, has no embedded credentials,
 * and does not target loopback, private networks, or cloud metadata services (SSRF defense).
 */
export function validateOutboundHttpsUrl(
  rawUrl: string | undefined,
  options: {
    label: string;
    allowedHostRegex?: RegExp;
  }
): OutboundUrlCheckResult {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, reason: `${options.label} must be a non-empty HTTPS URL.` };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: `${options.label} is not a valid URL.` };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, reason: `${options.label} must use https:// (insecure ${parsed.protocol} rejected).` };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: `${options.label} must not embed credentials in URL.` };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || PRIVATE_OR_METADATA_HOST_RE.test(host)) {
    return { valid: false, reason: `${options.label} must not target localhost, private IPs, or metadata hosts.` };
  }

  if (options.allowedHostRegex && !options.allowedHostRegex.test(host)) {
    return { valid: false, reason: `${options.label} host is not in the permitted allowlist.` };
  }

  return {
    valid: true,
    normalizedUrl: parsed.toString().replace(/\/+$/, '')
  };
}

export function validateZohoEndpointUrl(
  rawUrl: string | undefined,
  label: string
): OutboundUrlCheckResult {
  return validateOutboundHttpsUrl(rawUrl, {
    label,
    allowedHostRegex: ALLOWED_ZOHO_DOMAIN_RE
  });
}

export function validateZohoSmtpHost(host: string | undefined): { valid: boolean; normalizedHost?: string; reason?: string } {
  const normalized = (host || 'smtp.zoho.com').trim().toLowerCase();
  if (!ALLOWED_ZOHO_SMTP_HOSTS.has(normalized)) {
    return {
      valid: false,
      reason: 'ZOHO_MAIL_HOST must be an official Zoho SMTP hostname (e.g. smtp.zoho.com or smtp.zoho.eu).'
    };
  }
  return { valid: true, normalizedHost: normalized };
}

/**
 * Validates server/worker environment variables without ever returning or logging secret values.
 */
export function validateServerEnvironment(
  env: Record<string, string | undefined> = {}
): EnvValidationResult {
  const environment = resolveRuntimeEnvironment(env);
  const isProd = environment === 'production';
  const errors: string[] = [];
  const warnings: string[] = [];

  // 1. TLS Verification Enforcement (fatal in production, error everywhere)
  if (isTlsVerificationDisabled(env)) {
    errors.push('NODE_TLS_REJECT_UNAUTHORIZED must never disable TLS certificate verification.');
  }

  // 2. Ensure no server-only secret is exposed under a browser-bundled VITE_* prefix
  for (const key of Object.keys(env)) {
    if (!key.startsWith('VITE_')) continue;
    const val = env[key];
    if (!val || !val.trim()) continue;
    if (PRIVATE_SERVER_SECRET_PATTERNS.some((re) => re.test(key))) {
      errors.push(`Private server secret variable "${key}" must not use a VITE_ prefix (would leak into client bundle).`);
    }
  }

  // 3. Named Firestore Database & Project validation
  const projectId = (env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const databaseId = (env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();
  if (!projectId) {
    errors.push('FIREBASE_PROJECT_ID is empty.');
  }
  if (!databaseId || databaseId === '(default)') {
    errors.push('FIRESTORE_DATABASE_ID must target La3ib named Firestore database, not "(default)".');
  }

  // 4. ALLOWED_ORIGINS HTTPS validation in production
  if (env.ALLOWED_ORIGINS && env.ALLOWED_ORIGINS.trim()) {
    for (const rawOrigin of env.ALLOWED_ORIGINS.split(',')) {
      const trimmed = rawOrigin.trim();
      if (!trimmed) continue;
      if (isProd && trimmed.toLowerCase().startsWith('http://')) {
        errors.push('ALLOWED_ORIGINS contains an insecure http:// origin in production.');
      }
      if (trimmed === '*') {
        errors.push('ALLOWED_ORIGINS must not contain wildcard "*".');
      }
    }
  }

  // 5. Production operational readiness checks
  if (isProd) {
    if (!env.GEMINI_API_KEY || !env.GEMINI_API_KEY.trim()) {
      warnings.push('GEMINI_API_KEY is not configured; /api/extract-booking will fail safely with HTTP 503.');
    }
    if (!env.FIREBASE_API_KEY || !env.FIREBASE_API_KEY.trim()) {
      warnings.push('FIREBASE_API_KEY is not configured; live Firebase Auth revocation checks are inactive.');
    }
  }

  // 6. Dormant Zoho email validation (ONLY when explicitly enabled)
  if (env.SUPPORT_EMAIL_ENABLED === 'true') {
    if (env.ZOHO_ACCOUNTS_URL) {
      const check = validateZohoEndpointUrl(env.ZOHO_ACCOUNTS_URL, 'ZOHO_ACCOUNTS_URL');
      if (!check.valid && check.reason) errors.push(check.reason);
    }
    if (env.ZOHO_MAIL_API_BASE) {
      const check = validateZohoEndpointUrl(env.ZOHO_MAIL_API_BASE, 'ZOHO_MAIL_API_BASE');
      if (!check.valid && check.reason) errors.push(check.reason);
    }
    if (env.ZOHO_MAIL_HOST) {
      const smtpCheck = validateZohoSmtpHost(env.ZOHO_MAIL_HOST);
      if (!smtpCheck.valid && smtpCheck.reason) errors.push(smtpCheck.reason);
    }
    const hasOAuth = Boolean(env.ZOHO_CLIENT_ID && env.ZOHO_CLIENT_SECRET && env.ZOHO_REFRESH_TOKEN);
    const hasSmtp = Boolean(env.ZOHO_MAIL_USER && env.ZOHO_MAIL_PASSWORD);
    if (!hasOAuth && !hasSmtp) {
      warnings.push('SUPPORT_EMAIL_ENABLED=true but neither Zoho OAuth nor Zoho SMTP credentials are configured.');
    }
  }

  // 7. Service account JSON structural check (never logs content)
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON && env.FIREBASE_SERVICE_ACCOUNT_JSON.trim()) {
    try {
      const parsed = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
      if (!parsed?.project_id || !parsed?.client_email || !parsed?.private_key) {
        errors.push('FIREBASE_SERVICE_ACCOUNT_JSON is missing required fields (project_id, client_email, private_key).');
      } else if (parsed.token_uri) {
        const uriCheck = validateOutboundHttpsUrl(parsed.token_uri, { label: 'service_account.token_uri' });
        if (!uriCheck.valid && uriCheck.reason) {
          errors.push(uriCheck.reason);
        }
      }
    } catch {
      errors.push('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.');
    }
  }

  return {
    ok: errors.length === 0,
    environment,
    errors,
    warnings
  };
}
