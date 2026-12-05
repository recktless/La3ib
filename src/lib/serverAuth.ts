/**
 * Centralized Authoritative Backend Authentication & Authorization (SEC-06, SEC-07, SEC-11)
 *
 * Works identically in Cloudflare Pages Functions (Web Crypto + fetch) and Node.js Express.
 *
 * Security Guarantees:
 * 1. Cryptographic RS256 Firebase ID token verification against Google JWKs via Web Crypto.
 * 2. Strict validation of alg, kid, typ, exp, iat, auth_time, aud, iss, sub, and user_id.
 * 3. Fail-closed on signature mismatch or unknown key ID (single refresh on key rotation; NEVER falls back on bad signature).
 * 4. Optional live Identity Toolkit account status check (detects disabled accounts and revoked sessions via `validSince`).
 * 5. Authoritative admin verification via `/admins/{uid}` in the named Firestore database (requires active=true, role='admin',
 *    uid==callerUid, revokedAt==null, and email_verified==true) — ZERO hardcoded email grants.
 * 6. Account lifecycle check against `/accountLifecycle/{uid}` to block administratively or voluntarily deleted accounts.
 * 7. Service-account OAuth2 JWT minting via Web Crypto RS256 for Firebase Auth Admin REST API (disable/delete/revoke sessions).
 */

import {
  checkUserModerationViaFirestoreRest,
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  type BackendModerationCheckResult
} from './serverModerationCheck';

export { DEFAULT_FIREBASE_PROJECT_ID, DEFAULT_FIRESTORE_DATABASE_ID };

export const GOOGLE_SECURETOKEN_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

export const DEFAULT_CLOCK_SKEW_SECONDS = 60;

export interface JwkKey {
  kty: string;
  alg?: string;
  use?: string;
  kid: string;
  n: string;
  e: string;
}

export interface VerifiedFirebaseUser {
  uid: string;
  email?: string;
  emailVerified: boolean;
  authTime: number;
  iat: number;
  exp: number;
  claims: Record<string, any>;
}

export interface TokenVerificationResult {
  valid: boolean;
  statusCode?: 401 | 503;
  code?:
    | 'MISSING_TOKEN'
    | 'MALFORMED_TOKEN'
    | 'UNSUPPORTED_ALG'
    | 'MISSING_KID'
    | 'TOKEN_EXPIRED'
    | 'INVALID_IAT'
    | 'INVALID_AUTH_TIME'
    | 'INVALID_AUD'
    | 'INVALID_ISS'
    | 'INVALID_SUB'
    | 'UNKNOWN_KEY_ID'
    | 'INVALID_SIGNATURE'
    | 'JWKS_UNAVAILABLE'
    | 'ACCOUNT_DISABLED'
    | 'SESSION_REVOKED'
    | 'VERIFICATION_ERROR';
  error?: string;
  user?: VerifiedFirebaseUser;
}

export interface VerifyFirebaseTokenOptions {
  projectId?: string;
  firebaseApiKey?: string;
  clockSkewSeconds?: number;
  nowSeconds?: number;
  fetchImpl?: typeof fetch;
  /** Optional static JWKS list for deterministic cryptographic unit testing */
  jwksOverride?: JwkKey[];
  /** When true and firebaseApiKey is available, verifies account is not disabled and session not revoked */
  checkLiveAccountStatus?: boolean;
}

export interface AdminRecordInfo {
  uid: string;
  role: 'admin';
  active: boolean;
  email?: string;
  grantedAt?: string;
  grantedBy?: string;
  revokedAt?: string | null;
}

export interface AuthGuardFailure {
  ok: false;
  statusCode: 401 | 403 | 503;
  code: string;
  error: string;
}

export interface AuthenticatedUserSuccess {
  ok: true;
  token: string;
  user: VerifiedFirebaseUser;
}

export interface ActiveUserSuccess extends AuthenticatedUserSuccess {
  moderation: BackendModerationCheckResult;
}

export interface AuthorizedAdminSuccess extends AuthenticatedUserSuccess {
  adminRecord: AdminRecordInfo;
}

export interface ServiceAccountCredentials {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

// Module-level JWKS cache (shared per worker / server instance)
let cachedJwks: { keys: JwkKey[]; expiresAt: number } | null = null;

export function clearJwksCacheForTests(): void {
  cachedJwks = null;
}

export function base64UrlDecode(str: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) {
    throw new Error('Invalid base64url encoding');
  }
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) {
    base64 += '=';
  }
  const binaryStr = atob(base64);
  const bytes = new Uint8Array(binaryStr.length);
  for (let i = 0; i < binaryStr.length; i++) {
    bytes[i] = binaryStr.charCodeAt(i);
  }
  return bytes;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (!authHeader || typeof authHeader !== 'string') return null;
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  return token.length > 0 ? token : null;
}

function decodeJwtJsonPart(part: string): Record<string, any> | null {
  try {
    const bytes = base64UrlDecode(part);
    const decoded = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, any>;
  } catch {
    return null;
  }
}

async function fetchGoogleJwks(
  fetchImpl: typeof fetch,
  forceRefresh = false
): Promise<{ ok: true; keys: JwkKey[] } | { ok: false }> {
  const now = Date.now();
  if (!forceRefresh && cachedJwks && cachedJwks.expiresAt > now && cachedJwks.keys.length > 0) {
    return { ok: true, keys: cachedJwks.keys };
  }

  try {
    const res = await fetchImpl(GOOGLE_SECURETOKEN_JWKS_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) {
      if (!forceRefresh && cachedJwks && cachedJwks.keys.length > 0) {
        return { ok: true, keys: cachedJwks.keys };
      }
      return { ok: false };
    }

    const data = (await res.json()) as { keys?: JwkKey[] };
    if (!data?.keys || !Array.isArray(data.keys) || data.keys.length === 0) {
      return { ok: false };
    }

    let maxAgeSeconds = 3600;
    const cacheControl = res.headers.get('cache-control');
    if (cacheControl) {
      const match = cacheControl.match(/max-age=(\d+)/i);
      if (match && match[1]) {
        const parsed = Number.parseInt(match[1], 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          maxAgeSeconds = Math.min(parsed, 86400);
        }
      }
    }

    cachedJwks = {
      keys: data.keys,
      expiresAt: now + maxAgeSeconds * 1000
    };
    return { ok: true, keys: data.keys };
  } catch {
    if (!forceRefresh && cachedJwks && cachedJwks.keys.length > 0) {
      return { ok: true, keys: cachedJwks.keys };
    }
    return { ok: false };
  }
}

async function verifyRs256Signature(
  jwk: JwkKey,
  signingInput: string,
  signatureB64Url: string
): Promise<boolean> {
  if (jwk.kty !== 'RSA' || !jwk.n || !jwk.e) {
    return false;
  }
  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'RSA',
      alg: 'RS256',
      n: jwk.n,
      e: jwk.e,
      ext: true
    },
    {
      name: 'RSASSA-PKCS1-v1_5',
      hash: { name: 'SHA-256' }
    },
    false,
    ['verify']
  );

  const signedData = new TextEncoder().encode(signingInput);
  const signatureBytes = base64UrlDecode(signatureB64Url);

  return crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    signatureBytes as unknown as BufferSource,
    signedData as unknown as BufferSource
  );
}

/**
 * Verifies live Firebase Auth account state (disabled flag and token revocation via `validSince`).
 */
export async function verifyLiveAccountStatus(
  token: string,
  expectedUid: string,
  tokenIat: number,
  options: { firebaseApiKey?: string; fetchImpl?: typeof fetch }
): Promise<{ ok: true; emailVerified?: boolean; email?: string } | { ok: false; statusCode: 401 | 503; code: 'ACCOUNT_DISABLED' | 'SESSION_REVOKED' | 'INVALID_SUB' | 'VERIFICATION_ERROR'; error: string }> {
  const { firebaseApiKey, fetchImpl = fetch } = options;
  if (!firebaseApiKey) {
    return { ok: true };
  }

  try {
    const res = await fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: token })
      }
    );

    if (res.status === 400 || res.status === 401) {
      const errBody = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      const errMsg = errBody?.error?.message || '';
      if (errMsg.includes('USER_DISABLED')) {
        return {
          ok: false,
          statusCode: 401,
          code: 'ACCOUNT_DISABLED',
          error: 'This user account has been disabled.'
        };
      }
      return {
        ok: false,
        statusCode: 401,
        code: 'SESSION_REVOKED',
        error: 'Authentication session is no longer valid. Please sign in again.'
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        statusCode: 503,
        code: 'VERIFICATION_ERROR',
        error: 'Unable to verify live account status right now. Please try again.'
      };
    }

    const data = (await res.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        disabled?: boolean;
        validSince?: string;
      }>;
    };

    const user = data?.users?.[0];
    if (!user || user.localId !== expectedUid) {
      return {
        ok: false,
        statusCode: 401,
        code: 'INVALID_SUB',
        error: 'Account record could not be verified.'
      };
    }

    if (user.disabled === true) {
      return {
        ok: false,
        statusCode: 401,
        code: 'ACCOUNT_DISABLED',
        error: 'This user account has been disabled.'
      };
    }

    if (user.validSince) {
      const validSinceSec = Number.parseInt(user.validSince, 10);
      if (Number.isFinite(validSinceSec) && tokenIat < validSinceSec) {
        return {
          ok: false,
          statusCode: 401,
          code: 'SESSION_REVOKED',
          error: 'Authentication session has been revoked. Please sign in again.'
        };
      }
    }

    return {
      ok: true,
      emailVerified: user.emailVerified,
      email: user.email
    };
  } catch {
    return {
      ok: false,
      statusCode: 503,
      code: 'VERIFICATION_ERROR',
      error: 'Unable to verify live account status right now. Please try again.'
    };
  }
}

/**
 * Cryptographically verifies a Firebase Auth ID token using Google JWKs (RS256).
 * Strictly fail-closed on invalid signature, algorithm confusion, wrong audience/issuer,
 * expired/future timestamps, or malformed claims.
 */
export async function verifyFirebaseIdToken(
  token: string,
  options: VerifyFirebaseTokenOptions = {}
): Promise<TokenVerificationResult> {
  const {
    projectId = DEFAULT_FIREBASE_PROJECT_ID,
    firebaseApiKey,
    clockSkewSeconds = DEFAULT_CLOCK_SKEW_SECONDS,
    nowSeconds = Math.floor(Date.now() / 1000),
    fetchImpl = fetch,
    jwksOverride,
    checkLiveAccountStatus = false
  } = options;

  if (!token || typeof token !== 'string') {
    return { valid: false, statusCode: 401, code: 'MISSING_TOKEN', error: 'Authentication required. Missing Bearer token.' };
  }

  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      return { valid: false, statusCode: 401, code: 'MALFORMED_TOKEN', error: 'Malformed authentication token structure.' };
    }

    const header = decodeJwtJsonPart(parts[0]);
    const payload = decodeJwtJsonPart(parts[1]);

    if (!header || !payload) {
      return { valid: false, statusCode: 401, code: 'MALFORMED_TOKEN', error: 'Could not decode authentication token.' };
    }

    if (header.alg !== 'RS256') {
      return { valid: false, statusCode: 401, code: 'UNSUPPORTED_ALG', error: 'Unsupported token signing algorithm.' };
    }

    if (header.typ !== undefined && header.typ !== 'JWT') {
      return { valid: false, statusCode: 401, code: 'MALFORMED_TOKEN', error: 'Unsupported token type.' };
    }

    if (typeof header.kid !== 'string' || !header.kid.trim()) {
      return { valid: false, statusCode: 401, code: 'MISSING_KID', error: 'Token is missing key identifier (kid).' };
    }

    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp < nowSeconds - clockSkewSeconds) {
      return { valid: false, statusCode: 401, code: 'TOKEN_EXPIRED', error: 'Authentication session expired. Please sign in again.' };
    }

    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > nowSeconds + clockSkewSeconds || payload.iat > payload.exp) {
      return { valid: false, statusCode: 401, code: 'INVALID_IAT', error: 'Invalid token issued-at timestamp.' };
    }

    if (typeof payload.auth_time !== 'number' || !Number.isFinite(payload.auth_time) || payload.auth_time > nowSeconds + clockSkewSeconds || payload.auth_time > payload.exp) {
      return { valid: false, statusCode: 401, code: 'INVALID_AUTH_TIME', error: 'Invalid authentication timestamp.' };
    }

    if (payload.aud !== projectId) {
      return { valid: false, statusCode: 401, code: 'INVALID_AUD', error: 'Invalid token audience.' };
    }

    const expectedIssuer = `https://securetoken.google.com/${projectId}`;
    if (payload.iss !== expectedIssuer) {
      return { valid: false, statusCode: 401, code: 'INVALID_ISS', error: 'Invalid token issuer.' };
    }

    if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 128) {
      return { valid: false, statusCode: 401, code: 'INVALID_SUB', error: 'Invalid user identifier in token.' };
    }

    if (payload.user_id !== undefined && payload.user_id !== payload.sub) {
      return { valid: false, statusCode: 401, code: 'INVALID_SUB', error: 'Mismatched subject and user_id claims in token.' };
    }

    // Resolve JWK by kid (with single forced refresh on cache miss for Google key rotation)
    let matchingKey: JwkKey | undefined;
    if (jwksOverride) {
      matchingKey = jwksOverride.find((k) => k.kid === header.kid);
    } else {
      const initialJwks = await fetchGoogleJwks(fetchImpl, false);
      if (!initialJwks.ok) {
        return {
          valid: false,
          statusCode: 503,
          code: 'JWKS_UNAVAILABLE',
          error: 'Unable to retrieve authentication signing keys. Please try again.'
        };
      }
      matchingKey = initialJwks.keys.find((k) => k.kid === header.kid);

      if (!matchingKey) {
        const refreshedJwks = await fetchGoogleJwks(fetchImpl, true);
        if (refreshedJwks.ok) {
          matchingKey = refreshedJwks.keys.find((k) => k.kid === header.kid);
        }
      }
    }

    if (!matchingKey) {
      return { valid: false, statusCode: 401, code: 'UNKNOWN_KEY_ID', error: 'Token signed with unrecognized key.' };
    }

    const signatureValid = await verifyRs256Signature(matchingKey, `${parts[0]}.${parts[1]}`, parts[2]);
    if (!signatureValid) {
      return { valid: false, statusCode: 401, code: 'INVALID_SIGNATURE', error: 'Token cryptographic signature verification failed.' };
    }

    let emailVerified = payload.email_verified === true;
    let email = typeof payload.email === 'string' ? payload.email : undefined;

    if (checkLiveAccountStatus && firebaseApiKey) {
      const liveCheck = await verifyLiveAccountStatus(token, payload.sub, payload.iat, {
        firebaseApiKey,
        fetchImpl
      });
      if (!liveCheck.ok) {
        return {
          valid: false,
          statusCode: liveCheck.statusCode,
          code: liveCheck.code,
          error: liveCheck.error
        };
      }
      if (typeof liveCheck.emailVerified === 'boolean') {
        emailVerified = liveCheck.emailVerified;
      }
      if (typeof liveCheck.email === 'string') {
        email = liveCheck.email;
      }
    }

    return {
      valid: true,
      user: {
        uid: payload.sub,
        email,
        emailVerified,
        authTime: payload.auth_time,
        iat: payload.iat,
        exp: payload.exp,
        claims: payload
      }
    };
  } catch {
    return {
      valid: false,
      statusCode: 401,
      code: 'VERIFICATION_ERROR',
      error: 'Authentication token could not be verified.'
    };
  }
}

export function getFirestoreRestBaseUrl(
  projectId = DEFAULT_FIREBASE_PROJECT_ID,
  databaseId = DEFAULT_FIRESTORE_DATABASE_ID
): string {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`;
}

export function decodeFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) {
    return Array.isArray(val.arrayValue?.values)
      ? val.arrayValue.values.map(decodeFirestoreValue)
      : [];
  }
  if ('mapValue' in val) {
    const out: Record<string, any> = {};
    const fields = val.mapValue?.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return undefined;
}

export function encodeFirestoreValue(val: any): Record<string, any> {
  if (val === null || val === undefined) return { nullValue: null };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(encodeFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        fields[k] = encodeFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function encodeFirestoreFields(obj: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      fields[k] = encodeFirestoreValue(v);
    }
  }
  return fields;
}

export function decodeFirestoreDocumentFields(fields: Record<string, any> | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  if (!fields) return out;
  for (const [k, v] of Object.entries(fields)) {
    out[k] = decodeFirestoreValue(v);
  }
  return out;
}

/**
 * Verifies `/accountLifecycle/{uid}` to ensure administratively/voluntarily deleted accounts
 * cannot use stale tokens to invoke backend routes.
 */
export async function checkAccountLifecycleViaFirestoreRest(options: {
  uid: string;
  bearerToken: string;
  projectId?: string;
  databaseId?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ active: true } | { active: false; statusCode: 403 | 503; code: 'ACCOUNT_DELETED' | 'LIFECYCLE_CHECK_UNAVAILABLE'; error: string; state?: string }> {
  const {
    uid,
    bearerToken,
    projectId = DEFAULT_FIREBASE_PROJECT_ID,
    databaseId = DEFAULT_FIRESTORE_DATABASE_ID,
    fetchImpl = fetch
  } = options;

  const url = `${getFirestoreRestBaseUrl(projectId, databaseId)}/accountLifecycle/${encodeURIComponent(uid)}`;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: 'application/json'
      }
    });

    if (res.status === 404) {
      return { active: true };
    }
    if (res.status === 403) {
      // Fallback if deployed Firestore rules do not yet include /accountLifecycle/{uid}:
      // verify that the authenticated user still has an active /users/{uid} profile document.
      const userUrl = `${getFirestoreRestBaseUrl(projectId, databaseId)}/users/${encodeURIComponent(uid)}`;
      const userRes = await fetchImpl(userUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          Accept: 'application/json'
        }
      });
      if (userRes.ok) {
        return { active: true };
      }
      return {
        active: false,
        statusCode: 503,
        code: 'LIFECYCLE_CHECK_UNAVAILABLE',
        error: 'Unable to verify account lifecycle status right now.'
      };
    }
    if (!res.ok) {
      return {
        active: false,
        statusCode: 503,
        code: 'LIFECYCLE_CHECK_UNAVAILABLE',
        error: 'Unable to verify account lifecycle status right now.'
      };
    }

    const body = (await res.json()) as { fields?: Record<string, any> };
    const data = decodeFirestoreDocumentFields(body?.fields);
    const state = typeof data.state === 'string' ? data.state : 'active';

    if (state === 'deleted_by_admin' || state === 'deleted_by_user' || state === 'deletion_pending') {
      return {
        active: false,
        statusCode: 403,
        code: 'ACCOUNT_DELETED',
        error:
          state === 'deleted_by_admin'
            ? 'This account has been removed by an administrator and can no longer be accessed.'
            : 'This account has been scheduled for deletion or deleted.',
        state
      };
    }

    return { active: true };
  } catch {
    return {
      active: false,
      statusCode: 503,
      code: 'LIFECYCLE_CHECK_UNAVAILABLE',
      error: 'Unable to verify account lifecycle status right now.'
    };
  }
}

/**
 * Authoritative `/admins/{uid}` check via Firestore REST API.
 * Does NOT trust hardcoded email addresses, client profile fields, or Coming Soon bypass tokens.
 */
export async function verifyAdminInFirestoreRest(options: {
  uid: string;
  bearerToken: string;
  projectId?: string;
  databaseId?: string;
  fetchImpl?: typeof fetch;
}): Promise<
  | { isAdmin: true; record: AdminRecordInfo }
  | { isAdmin: false; statusCode: 403 | 503; code: 'NOT_ADMIN' | 'ADMIN_REVOKED' | 'ADMIN_CHECK_UNAVAILABLE'; error: string }
> {
  const {
    uid,
    bearerToken,
    projectId = DEFAULT_FIREBASE_PROJECT_ID,
    databaseId = DEFAULT_FIRESTORE_DATABASE_ID,
    fetchImpl = fetch
  } = options;

  const url = `${getFirestoreRestBaseUrl(projectId, databaseId)}/admins/${encodeURIComponent(uid)}`;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: 'application/json'
      }
    });

    if (res.status === 404 || res.status === 403) {
      return {
        isAdmin: false,
        statusCode: 403,
        code: 'NOT_ADMIN',
        error: 'Access denied. Administrator privileges required.'
      };
    }

    if (!res.ok) {
      return {
        isAdmin: false,
        statusCode: 503,
        code: 'ADMIN_CHECK_UNAVAILABLE',
        error: 'Unable to verify administrator authorization right now.'
      };
    }

    const body = (await res.json()) as { fields?: Record<string, any> };
    const data = decodeFirestoreDocumentFields(body?.fields);

    const hasValidUid = data.uid === undefined || data.uid === uid;
    const hasAdminRole = data.role === 'admin';
    const isActive = data.active === true;
    const isNotRevoked = data.revokedAt === undefined || data.revokedAt === null || data.revokedAt === '';

    if (!hasValidUid || !hasAdminRole || !isActive || !isNotRevoked) {
      return {
        isAdmin: false,
        statusCode: 403,
        code: isNotRevoked ? 'NOT_ADMIN' : 'ADMIN_REVOKED',
        error: 'Access denied. Administrator privileges are inactive or revoked.'
      };
    }

    return {
      isAdmin: true,
      record: {
        uid,
        role: 'admin',
        active: true,
        email: typeof data.email === 'string' ? data.email : undefined,
        grantedAt: typeof data.grantedAt === 'string' ? data.grantedAt : undefined,
        grantedBy: typeof data.grantedBy === 'string' ? data.grantedBy : undefined,
        revokedAt: null
      }
    };
  } catch {
    return {
      isAdmin: false,
      statusCode: 503,
      code: 'ADMIN_CHECK_UNAVAILABLE',
      error: 'Unable to verify administrator authorization right now.'
    };
  }
}

/**
 * Guard 1: Requires a valid cryptographically verified Firebase ID token.
 * Always returns HTTP 401 on missing/invalid/expired/disabled auth.
 */
export async function requireAuthenticatedUser(
  authHeader: string | null | undefined,
  options: VerifyFirebaseTokenOptions = {}
): Promise<AuthenticatedUserSuccess | AuthGuardFailure> {
  const token = extractBearerToken(authHeader);
  if (!token) {
    return {
      ok: false,
      statusCode: 401,
      code: 'MISSING_TOKEN',
      error: 'Authentication required. Missing or invalid Authorization Bearer token.'
    };
  }

  const verification = await verifyFirebaseIdToken(token, options);
  if (!verification.valid || !verification.user) {
    return {
      ok: false,
      statusCode: verification.statusCode || 401,
      code: verification.code || 'INVALID_TOKEN',
      error: verification.error || 'Invalid or expired authentication token.'
    };
  }

  return {
    ok: true,
    token,
    user: verification.user
  };
}

/**
 * Guard 2: Requires a valid authenticated user whose account is NOT deleted, NOT banned,
 * and (optionally) NOT hosting-restricted.
 */
export async function requireActiveUser(
  authHeader: string | null | undefined,
  options: VerifyFirebaseTokenOptions & {
    databaseId?: string;
    requireHostingPrivilege?: boolean;
    nowMs?: number;
  } = {}
): Promise<ActiveUserSuccess | AuthGuardFailure> {
  const auth = await requireAuthenticatedUser(authHeader, options);
  if (!auth.ok) return auth;

  const projectId = options.projectId || DEFAULT_FIREBASE_PROJECT_ID;
  const databaseId = options.databaseId || DEFAULT_FIRESTORE_DATABASE_ID;
  const fetchImpl = options.fetchImpl || fetch;

  const lifecycle = await checkAccountLifecycleViaFirestoreRest({
    uid: auth.user.uid,
    bearerToken: auth.token,
    projectId,
    databaseId,
    fetchImpl
  });
  if (!lifecycle.active) {
    return {
      ok: false,
      statusCode: lifecycle.statusCode,
      code: lifecycle.code,
      error: lifecycle.error
    };
  }

  const moderation = await checkUserModerationViaFirestoreRest({
    uid: auth.user.uid,
    idToken: auth.token,
    requireHostingPrivilege: options.requireHostingPrivilege ?? false,
    projectId,
    databaseId,
    fetchImpl,
    nowMs: options.nowMs
  });

  if (!moderation.allowed) {
    return {
      ok: false,
      statusCode: moderation.statusCode || 403,
      code: moderation.code || 'USER_RESTRICTED',
      error: moderation.error || 'Your account is restricted from performing this action.'
    };
  }

  return {
    ok: true,
    token: auth.token,
    user: auth.user,
    moderation
  };
}

/**
 * Guard 2b (SEC-15): Requires a valid authenticated user whose account is NOT deleted.
 * Intentionally allows banned or suspended accounts so restricted users can contact
 * support and submit moderation appeals without being locked out of Help & Support.
 */
export async function requireSupportCaller(
  authHeader: string | null | undefined,
  options: VerifyFirebaseTokenOptions & { databaseId?: string } = {}
): Promise<AuthenticatedUserSuccess | AuthGuardFailure> {
  const auth = await requireAuthenticatedUser(authHeader, options);
  if (!auth.ok) return auth;

  const projectId = options.projectId || DEFAULT_FIREBASE_PROJECT_ID;
  const databaseId = options.databaseId || DEFAULT_FIRESTORE_DATABASE_ID;
  const fetchImpl = options.fetchImpl || fetch;

  const lifecycle = await checkAccountLifecycleViaFirestoreRest({
    uid: auth.user.uid,
    bearerToken: auth.token,
    projectId,
    databaseId,
    fetchImpl
  });
  if (!lifecycle.active) {
    return {
      ok: false,
      statusCode: lifecycle.statusCode,
      code: lifecycle.code,
      error: lifecycle.error
    };
  }

  return auth;
}

/**
 * Guard 3: Requires an authenticated user with verified email, non-deleted account,
 * and an active `/admins/{uid}` Firestore registry record.
 * - Returns 401 if authentication fails.
 * - Returns 403 if authenticated user is not an active verified administrator.
 */
export async function requireAuthorizedAdmin(
  authHeader: string | null | undefined,
  options: VerifyFirebaseTokenOptions & { databaseId?: string } = {}
): Promise<AuthorizedAdminSuccess | AuthGuardFailure> {
  const auth = await requireAuthenticatedUser(authHeader, options);
  if (!auth.ok) return auth;

  if (!auth.user.emailVerified) {
    return {
      ok: false,
      statusCode: 403,
      code: 'EMAIL_NOT_VERIFIED',
      error: 'Access denied. Verified email address is required for administrator actions.'
    };
  }

  const projectId = options.projectId || DEFAULT_FIREBASE_PROJECT_ID;
  const databaseId = options.databaseId || DEFAULT_FIRESTORE_DATABASE_ID;
  const fetchImpl = options.fetchImpl || fetch;

  const lifecycle = await checkAccountLifecycleViaFirestoreRest({
    uid: auth.user.uid,
    bearerToken: auth.token,
    projectId,
    databaseId,
    fetchImpl
  });
  if (!lifecycle.active) {
    return {
      ok: false,
      statusCode: lifecycle.statusCode,
      code: lifecycle.code,
      error: lifecycle.error
    };
  }

  const adminCheck = await verifyAdminInFirestoreRest({
    uid: auth.user.uid,
    bearerToken: auth.token,
    projectId,
    databaseId,
    fetchImpl
  });

  if (!adminCheck.isAdmin) {
    return {
      ok: false,
      statusCode: adminCheck.statusCode,
      code: adminCheck.code,
      error: adminCheck.error
    };
  }

  return {
    ok: true,
    token: auth.token,
    user: auth.user,
    adminRecord: adminCheck.record
  };
}

export interface AuthoritativeSupportTicket {
  id: string;
  userId: string;
  userName: string;
  userEmail: string;
  ticketNumber: string;
  subject: string;
  description: string;
  category: string;
  status: string;
  priority: string;
  origin: string;
  language?: string;
}

/**
 * Fetches authoritative support ticket fields directly from Firestore `/supportTickets/{ticketId}`
 * so backend notification handlers never trust client-supplied email recipients or ticket metadata (SEC-15).
 */
export async function fetchAuthoritativeSupportTicketViaFirestoreRest(options: {
  ticketId: string;
  bearerToken: string;
  projectId?: string;
  databaseId?: string;
  fetchImpl?: typeof fetch;
}): Promise<
  | { ok: true; ticket: AuthoritativeSupportTicket }
  | { ok: false; statusCode: 403 | 404 | 503; error: string }
> {
  const {
    ticketId,
    bearerToken,
    projectId = DEFAULT_FIREBASE_PROJECT_ID,
    databaseId = DEFAULT_FIRESTORE_DATABASE_ID,
    fetchImpl = fetch
  } = options;

  const cleanTicketId = typeof ticketId === 'string' ? ticketId.trim() : '';
  if (!cleanTicketId || cleanTicketId.length > 128 || cleanTicketId.includes('/')) {
    return { ok: false, statusCode: 404, error: 'Support ticket not found.' };
  }

  const url = `${getFirestoreRestBaseUrl(projectId, databaseId)}/supportTickets/${encodeURIComponent(cleanTicketId)}`;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: 'application/json'
      }
    });

    if (res.status === 404) {
      return { ok: false, statusCode: 404, error: 'Support ticket not found.' };
    }
    if (res.status === 403) {
      return { ok: false, statusCode: 403, error: 'Access denied. You do not own this support ticket.' };
    }
    if (!res.ok) {
      return { ok: false, statusCode: 503, error: 'Unable to verify support ticket record.' };
    }

    const body = (await res.json()) as { fields?: Record<string, any> };
    const data = decodeFirestoreDocumentFields(body?.fields);
    if (typeof data.userId !== 'string' || !data.userId.trim()) {
      return { ok: false, statusCode: 404, error: 'Support ticket record is incomplete.' };
    }

    return {
      ok: true,
      ticket: {
        id: cleanTicketId,
        userId: data.userId,
        userName: typeof data.userName === 'string' ? data.userName : 'Athlete',
        userEmail: typeof data.userEmail === 'string' ? data.userEmail : '',
        ticketNumber: typeof data.ticketNumber === 'string' ? data.ticketNumber : cleanTicketId,
        subject: typeof data.subject === 'string' ? data.subject : '',
        description: typeof data.description === 'string' ? data.description : '',
        category: typeof data.category === 'string' ? data.category : 'general_question',
        status: typeof data.status === 'string' ? data.status : 'open',
        priority: typeof data.priority === 'string' ? data.priority : 'normal',
        origin: typeof data.origin === 'string' ? data.origin : 'help_and_support',
        language: typeof data.language === 'string' ? data.language : undefined
      }
    };
  } catch {
    return { ok: false, statusCode: 503, error: 'Unable to verify support ticket record.' };
  }
}

/**
 * Verifies support ticket ownership directly from Firestore `/supportTickets/{ticketId}`
 * rather than trusting client-supplied `body.ticket.userId`.
 */
export async function verifySupportTicketOwnershipViaFirestoreRest(options: {
  ticketId: string;
  callerUid: string;
  bearerToken: string;
  projectId?: string;
  databaseId?: string;
  fetchImpl?: typeof fetch;
}): Promise<
  | { ok: true; ticketUserId: string; ticketUserEmail?: string; ticketNumber?: string; ticket: AuthoritativeSupportTicket }
  | { ok: false; statusCode: 403 | 404 | 503; error: string }
> {
  const fetched = await fetchAuthoritativeSupportTicketViaFirestoreRest(options);
  if (!fetched.ok) return fetched;

  if (fetched.ticket.userId !== options.callerUid) {
    return {
      ok: false,
      statusCode: 403,
      error: 'Access denied. You can only notify for your own support tickets.'
    };
  }

  return {
    ok: true,
    ticketUserId: fetched.ticket.userId,
    ticketUserEmail: fetched.ticket.userEmail || undefined,
    ticketNumber: fetched.ticket.ticketNumber || undefined,
    ticket: fetched.ticket
  };
}

/* ============================================================================
 * Service Account OAuth2 Token Minting & Firebase Auth Admin REST API
 * (Zero Node-only dependencies — compatible with Cloudflare Workers & Node.js)
 * ============================================================================ */

let cachedServiceAccountToken: { token: string; expiresAt: number; cacheKey: string } | null = null;

function pemToPkcs8ArrayBuffer(pem: string): ArrayBuffer {
  const normalized = pem
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export function parseServiceAccountJson(raw: string | undefined): ServiceAccountCredentials | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ServiceAccountCredentials>;
    if (
      typeof parsed.project_id === 'string' &&
      typeof parsed.client_email === 'string' &&
      typeof parsed.private_key === 'string' &&
      parsed.private_key.includes('PRIVATE KEY')
    ) {
      return {
        project_id: parsed.project_id,
        client_email: parsed.client_email,
        private_key: parsed.private_key,
        token_uri: parsed.token_uri || 'https://oauth2.googleapis.com/token'
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function getGoogleServiceAccountAccessToken(
  creds: ServiceAccountCredentials,
  scopes: string[] = [
    'https://www.googleapis.com/auth/identitytoolkit',
    'https://www.googleapis.com/auth/datastore'
  ],
  fetchImpl: typeof fetch = fetch
): Promise<string | null> {
  const cacheKey = `${creds.client_email}:${scopes.join(',')}`;
  const nowMs = Date.now();
  if (
    cachedServiceAccountToken &&
    cachedServiceAccountToken.cacheKey === cacheKey &&
    cachedServiceAccountToken.expiresAt > nowMs + 300_000
  ) {
    return cachedServiceAccountToken.token;
  }

  try {
    const nowSec = Math.floor(nowMs / 1000);
    const tokenUri = creds.token_uri || 'https://oauth2.googleapis.com/token';

    const header = { alg: 'RS256', typ: 'JWT' };
    const claimSet = {
      iss: creds.client_email,
      scope: scopes.join(' '),
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600
    };

    const enc = new TextEncoder();
    const encodedHeader = base64UrlEncode(enc.encode(JSON.stringify(header)));
    const encodedClaims = base64UrlEncode(enc.encode(JSON.stringify(claimSet)));
    const signingInput = `${encodedHeader}.${encodedClaims}`;

    const privateKey = await crypto.subtle.importKey(
      'pkcs8',
      pemToPkcs8ArrayBuffer(creds.private_key),
      { name: 'RSASSA-PKCS1-v1_5', hash: { name: 'SHA-256' } },
      false,
      ['sign']
    );

    const signatureBuf = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      privateKey,
      enc.encode(signingInput)
    );
    const assertion = `${signingInput}.${base64UrlEncode(new Uint8Array(signatureBuf))}`;

    const params = new URLSearchParams();
    params.set('grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    params.set('assertion', assertion);

    const res = await fetchImpl(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    });

    if (!res.ok) return null;
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) return null;

    cachedServiceAccountToken = {
      token: data.access_token,
      expiresAt: nowMs + (data.expires_in || 3600) * 1000,
      cacheKey
    };
    return data.access_token;
  } catch {
    return null;
  }
}

export interface FirebaseAuthCleanupResult {
  status: 'deleted' | 'disabled' | 'manual_required' | 'failed';
  message: string;
}

/**
 * Deletes or disables a Firebase Auth user and revokes their refresh tokens using
 * Google Identity Toolkit Admin REST API when `FIREBASE_SERVICE_ACCOUNT_JSON` is configured.
 *
 * When service-account credentials are not configured in the environment, returns
 * `status: 'manual_required'` so the caller records explicit cleanup state while
 * `/accountLifecycle/{uid}` already enforces immediate resurrection blocking in Firestore.
 */
export async function cleanupFirebaseAuthUser(
  targetUid: string,
  options: {
    mode?: 'delete' | 'disable';
    projectId?: string;
    serviceAccountJson?: string;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<FirebaseAuthCleanupResult> {
  const {
    mode = 'delete',
    projectId = DEFAULT_FIREBASE_PROJECT_ID,
    serviceAccountJson,
    fetchImpl = fetch
  } = options;

  const creds = parseServiceAccountJson(serviceAccountJson);
  if (!creds) {
    return {
      status: 'manual_required',
      message:
        'FIREBASE_SERVICE_ACCOUNT_JSON is not configured. Firestore lifecycle tombstone blocks resurrection immediately; complete Auth user deletion/disablement in Firebase Console or configure FIREBASE_SERVICE_ACCOUNT_JSON.'
    };
  }

  const accessToken = await getGoogleServiceAccountAccessToken(
    creds,
    ['https://www.googleapis.com/auth/identitytoolkit', 'https://www.googleapis.com/auth/cloud-platform'],
    fetchImpl
  );

  if (!accessToken) {
    return {
      status: 'failed',
      message: 'Failed to obtain Google OAuth2 access token from configured service account.'
    };
  }

  const effectiveProjectId = creds.project_id || projectId;
  const authBase = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(effectiveProjectId)}`;

  try {
    // First revoke refresh tokens and disable account immediately (defense-in-depth before delete)
    const disableRes = await fetchImpl(`${authBase}/accounts:update`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        localId: targetUid,
        disableUser: true,
        validSince: String(Math.floor(Date.now() / 1000))
      })
    });

    if (mode === 'disable') {
      if (disableRes.ok) {
        return {
          status: 'disabled',
          message: 'Firebase Auth account disabled and refresh tokens revoked.'
        };
      }
      const errText = await disableRes.text().catch(() => '');
      if (errText.includes('USER_NOT_FOUND')) {
        return {
          status: 'deleted',
          message: 'Firebase Auth account no longer exists.'
        };
      }
      return {
        status: 'failed',
        message: `Failed to disable Firebase Auth account (HTTP ${disableRes.status}).`
      };
    }

    const deleteRes = await fetchImpl(`${authBase}/accounts:delete`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ localId: targetUid })
    });

    if (deleteRes.ok) {
      return {
        status: 'deleted',
        message: 'Firebase Auth account permanently deleted and sessions invalidated.'
      };
    }

    const delErr = await deleteRes.text().catch(() => '');
    if (delErr.includes('USER_NOT_FOUND')) {
      return {
        status: 'deleted',
        message: 'Firebase Auth account already removed.'
      };
    }

    if (disableRes.ok) {
      return {
        status: 'disabled',
        message: 'Firebase Auth account disabled and sessions revoked (permanent Auth deletion failed and can be retried).'
      };
    }

    return {
      status: 'failed',
      message: `Firebase Auth cleanup failed (HTTP ${deleteRes.status}).`
    };
  } catch {
    return {
      status: 'failed',
      message: 'Network error while invoking Firebase Auth Admin REST API.'
    };
  }
}
