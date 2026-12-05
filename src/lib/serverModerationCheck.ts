/**
 * Server/Edge Authoritative Moderation Verification (SEC-01)
 *
 * Verifies a caller's moderation status directly against Cloud Firestore REST API
 * using the caller's own verified Firebase Auth Bearer ID token:
 * 1. Reads `/userModeration/{uid}` (owner has `allow get` in Firestore Security Rules).
 * 2. If 404 (not yet migrated), falls back to `/users/{uid}` (dual-source zero-gap enforcement).
 * 3. Evaluates bans, suspensions, and hosting restrictions against authoritative server time.
 * 4. Fails closed if the moderation lookup itself cannot be verified.
 */

import {
  decodeFirestoreRestModerationFields,
  evaluateModerationStatus,
  type EffectiveModerationStatus
} from './userModeration';

export const DEFAULT_FIREBASE_PROJECT_ID = 'influential-odyssey-hggh3';
export const DEFAULT_FIRESTORE_DATABASE_ID = 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d';

export interface BackendModerationCheckOptions {
  uid: string;
  idToken: string;
  requireHostingPrivilege?: boolean;
  projectId?: string;
  databaseId?: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

export interface BackendModerationCheckResult {
  allowed: boolean;
  statusCode?: 403 | 503;
  code?: 'USER_BANNED' | 'HOSTING_RESTRICTED' | 'MODERATION_CHECK_UNAVAILABLE';
  error?: string;
  moderationStatus?: EffectiveModerationStatus;
}

async function fetchFirestoreRestDoc(
  url: string,
  idToken: string,
  fetchImpl: typeof fetch
): Promise<{ status: 'found'; fields: Record<string, any> } | { status: 'not_found' } | { status: 'error'; httpStatus: number }> {
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${idToken}`,
      Accept: 'application/json'
    }
  });

  if (res.status === 404) {
    return { status: 'not_found' };
  }
  if (!res.ok) {
    return { status: 'error', httpStatus: res.status };
  }

  const body = (await res.json()) as { fields?: Record<string, any> };
  return { status: 'found', fields: body?.fields || {} };
}

export async function checkUserModerationViaFirestoreRest(
  options: BackendModerationCheckOptions
): Promise<BackendModerationCheckResult> {
  const {
    uid,
    idToken,
    requireHostingPrivilege = true,
    projectId = DEFAULT_FIREBASE_PROJECT_ID,
    databaseId = DEFAULT_FIRESTORE_DATABASE_ID,
    fetchImpl = fetch,
    nowMs = Date.now()
  } = options;

  if (!uid || !idToken) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'MODERATION_CHECK_UNAVAILABLE',
      error: 'Unable to verify account moderation status.'
    };
  }

  const encodedUid = encodeURIComponent(uid);
  const baseDocUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`;

  try {
    // 1. Check authoritative /userModeration/{uid}
    const modRes = await fetchFirestoreRestDoc(`${baseDocUrl}/userModeration/${encodedUid}`, idToken, fetchImpl);

    let modFields = null;
    let legacyFields = null;

    if (modRes.status === 'found') {
      modFields = decodeFirestoreRestModerationFields(modRes.fields);
    } else if (modRes.status === 'not_found' || (modRes.status === 'error' && modRes.httpStatus === 403)) {
      // 2. Dual-source fallback: inspect unmigrated legacy /users/{uid}
      // (also covers live environments where /userModeration rules have not yet been deployed)
      const userRes = await fetchFirestoreRestDoc(`${baseDocUrl}/users/${encodedUid}`, idToken, fetchImpl);
      if (userRes.status === 'found') {
        legacyFields = decodeFirestoreRestModerationFields(userRes.fields);
      } else if (userRes.status === 'error') {
        return {
          allowed: false,
          statusCode: 503,
          code: 'MODERATION_CHECK_UNAVAILABLE',
          error: 'Unable to verify account eligibility right now. Please try again.'
        };
      }
    } else {
      return {
        allowed: false,
        statusCode: 503,
        code: 'MODERATION_CHECK_UNAVAILABLE',
        error: 'Unable to verify account moderation status right now. Please try again.'
      };
    }

    const status = evaluateModerationStatus(modFields, legacyFields, nowMs);

    if (status.isBanned) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'USER_BANNED',
        error: 'Your account is currently suspended and restricted from performing this action.',
        moderationStatus: status
      };
    }

    if (requireHostingPrivilege && (status.isHostingRestricted || !status.canOrganize)) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'HOSTING_RESTRICTED',
        error: 'Your account is currently restricted from hosting games or submitting court bookings.',
        moderationStatus: status
      };
    }

    return {
      allowed: true,
      moderationStatus: status
    };
  } catch {
    return {
      allowed: false,
      statusCode: 503,
      code: 'MODERATION_CHECK_UNAVAILABLE',
      error: 'Unable to verify account moderation status right now. Please try again.'
    };
  }
}
