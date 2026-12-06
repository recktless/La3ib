/**
 * Shared Authoritative Backend Administrative Operations (SEC-06, SEC-07, SEC-11)
 *
 * Used identically by both Node.js Express (`server.ts`) and Cloudflare Pages Functions
 * (`functions/api/admin/[[path]].ts`) so both runtimes enforce the exact same security guarantees:
 * - Authoritative Firebase Auth + `/admins/{uid}` check (ZERO Coming Soon bypass, ZERO hardcoded email)
 * - Acting admin UID always derived exclusively from verified Firebase ID token
 * - Rejects spoofed privileged identity fields & mass-assignment
 * - Protects active administrators from being banned, deleted, or restricted by API calls
 * - Real `/accountLifecycle/{uid}` resurrection-prevention tombstone + Firestore cleanup + optional
 *   Firebase Auth deletion/disablement via Identity Toolkit Admin REST API
 * - Immutable `/moderationLogs` audit trail
 */

import { moderateText } from './contentModeration';
import {
  canAdminTransitionPayment,
  normalizePaymentStatus,
  type CanonicalPaymentStatus
} from './paymentSecurity';
import {
  cleanupFirebaseAuthUser,
  decodeFirestoreDocumentFields,
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  encodeFirestoreFields,
  getFirestoreRestBaseUrl,
  requireAuthorizedAdmin,
  verifyAdminInFirestoreRest,
  type VerifyFirebaseTokenOptions
} from './serverAuth';
import { createSecureLogger } from './secureLogger';
import type { StorageBackendAdapter } from './d1StorageAdapter';

const adminOpsLogger = createSecureLogger('admin-operations');

export interface AdminActionContext {
  action: string;
  authHeader: string | null | undefined;
  body: Record<string, any>;
  projectId?: string;
  databaseId?: string;
  firebaseApiKey?: string;
  serviceAccountJson?: string;
  storageAdapter?: StorageBackendAdapter | null;
  fetchImpl?: typeof fetch;
  jwksOverride?: VerifyFirebaseTokenOptions['jwksOverride'];
  checkLiveAccountStatus?: boolean;
}

export interface AdminActionResponse {
  status: number;
  body: Record<string, any>;
}

const VALID_RESOURCE_ID_RE = /^[A-Za-z0-9_-]{3,128}$/;

const SPOOFABLE_IDENTITY_KEYS = [
  'adminUid',
  'adminId',
  'moderatorId',
  'actingAdminId',
  'callerUid',
  'isAdmin',
  'role',
  'bypassToken',
  'comingSoonToken'
];

const ALLOWED_ADMIN_ACTIONS = new Set([
  'ban-player',
  'unban-player',
  'delete-player',
  'edit-game',
  'cancel-game',
  'delete-game',
  'moderate-player-profile',
  'set-organizing-status',
  'update-payment',
  'verify-admin'
]);

const PROHIBITED_PROFILE_FIELDS = new Set([
  'email',
  'phone',
  'password',
  'age',
  'privacy',
  'uid',
  'id',
  'role',
  'isAdmin',
  'isBanned',
  'banReason',
  'banExpiresAt',
  'banType',
  'bannedAt',
  'bannedBy',
  'canOrganize',
  'hostingRestricted',
  'hostingRestrictedReason',
  'hostingRestrictedUntil',
  'hostingRestrictedAt',
  'hostingRestrictedBy',
  'moderationVersion'
]);

const ALLOWED_PROFILE_MODERATION_FIELDS = new Set([
  'name',
  'nameAr',
  'username',
  'bio',
  'avatar',
  'favoriteSports',
  'skills'
]);

const ALLOWED_GAME_EDIT_FIELDS = new Set([
  'title',
  'description',
  'sport',
  'date',
  'time',
  'duration',
  'location',
  'area',
  'maxPlayers',
  'price',
  'skillLevel',
  'gender',
  'minAge',
  'maxAge',
  'status',
  'latitude',
  'longitude',
  'endAt'
]);

function isValidResourceId(value: unknown): value is string {
  return typeof value === 'string' && VALID_RESOURCE_ID_RE.test(value.trim());
}

function findSpoofedIdentityKeys(body: Record<string, any>): string[] {
  return SPOOFABLE_IDENTITY_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(body, k));
}

function sanitizeReason(reason: unknown, fallback: string): string {
  if (typeof reason !== 'string') return fallback;
  const trimmed = reason.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, 500);
}

async function isTargetActiveAdmin(
  targetUserId: string,
  adminBearerToken: string,
  projectId: string,
  databaseId: string,
  fetchImpl: typeof fetch
): Promise<{ isAdmin: boolean; checkFailed?: boolean }> {
  const res = await verifyAdminInFirestoreRest({
    uid: targetUserId,
    bearerToken: adminBearerToken,
    projectId,
    databaseId,
    fetchImpl
  });
  if (res.isAdmin) {
    return { isAdmin: true };
  }
  if (res.code === 'ADMIN_CHECK_UNAVAILABLE') {
    return { isAdmin: false, checkFailed: true };
  }
  return { isAdmin: false };
}

interface FirestoreRestWriteResult {
  ok: boolean;
  status: number;
  firestoreStatus?: string;
  errorMessage?: string;
}

async function readFirestoreRestErrorDetails(
  res: Response
): Promise<{ firestoreStatus?: string; errorMessage?: string }> {
  try {
    const body = (await res.json()) as {
      error?: { status?: string; message?: string };
    };
    return {
      firestoreStatus: typeof body?.error?.status === 'string' ? body.error.status : undefined,
      errorMessage: typeof body?.error?.message === 'string' ? body.error.message : undefined
    };
  } catch {
    return {};
  }
}

async function writeFirestoreDocRestDetailed(
  url: string,
  bearerToken: string,
  fieldsObj: Record<string, any>,
  fetchImpl: typeof fetch
): Promise<FirestoreRestWriteResult> {
  try {
    const res = await fetchImpl(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ fields: encodeFirestoreFields(fieldsObj) })
    });
    if (res.ok) {
      return { ok: true, status: res.status };
    }
    const details = await readFirestoreRestErrorDetails(res);
    return {
      ok: false,
      status: res.status,
      firestoreStatus: details.firestoreStatus,
      errorMessage: details.errorMessage
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 0,
      firestoreStatus: 'NETWORK_ERROR',
      errorMessage: err instanceof Error ? err.message : 'Network request to Firestore failed.'
    };
  }
}

async function writeFirestoreDocRest(
  url: string,
  bearerToken: string,
  fieldsObj: Record<string, any>,
  fetchImpl: typeof fetch
): Promise<boolean> {
  const res = await writeFirestoreDocRestDetailed(url, bearerToken, fieldsObj, fetchImpl);
  return res.ok;
}

async function patchFirestoreDocFieldsRest(
  url: string,
  bearerToken: string,
  fieldsObj: Record<string, any>,
  fetchImpl: typeof fetch
): Promise<FirestoreRestWriteResult> {
  try {
    const fieldPaths = Object.keys(fieldsObj).filter((k) => fieldsObj[k] !== undefined);
    const maskParams = fieldPaths.map((p) => `updateMask.fieldPaths=${encodeURIComponent(p)}`).join('&');
    const targetUrl = maskParams ? `${url}?${maskParams}` : url;
    const res = await fetchImpl(targetUrl, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ fields: encodeFirestoreFields(fieldsObj) })
    });
    if (res.ok) {
      return { ok: true, status: res.status };
    }
    const details = await readFirestoreRestErrorDetails(res);
    return {
      ok: false,
      status: res.status,
      firestoreStatus: details.firestoreStatus,
      errorMessage: details.errorMessage
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 0,
      firestoreStatus: 'NETWORK_ERROR',
      errorMessage: err instanceof Error ? err.message : 'Network request to Firestore failed.'
    };
  }
}

async function scrubFirestoreDocFieldsRest(
  url: string,
  bearerToken: string,
  fieldsToDelete: string[],
  updatedAtIso: string,
  fetchImpl: typeof fetch
): Promise<FirestoreRestWriteResult> {
  try {
    const maskFields = [...new Set([...fieldsToDelete, 'updatedAt'])];
    const maskParams = maskFields.map((p) => `updateMask.fieldPaths=${encodeURIComponent(p)}`).join('&');
    const res = await fetchImpl(`${url}?${maskParams}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        fields: encodeFirestoreFields({ updatedAt: updatedAtIso })
      })
    });
    if (res.ok) {
      return { ok: true, status: res.status };
    }
    const details = await readFirestoreRestErrorDetails(res);
    return {
      ok: false,
      status: res.status,
      firestoreStatus: details.firestoreStatus,
      errorMessage: details.errorMessage
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 0,
      firestoreStatus: 'NETWORK_ERROR',
      errorMessage: err instanceof Error ? err.message : 'Network request to Firestore failed.'
    };
  }
}

async function deleteFirestoreDocRest(
  url: string,
  bearerToken: string,
  fetchImpl: typeof fetch
): Promise<'deleted' | 'not_found' | 'failed'> {
  try {
    const res = await fetchImpl(url, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${bearerToken}`
      }
    });
    if (res.ok) return 'deleted';
    if (res.status === 404) return 'not_found';
    return 'failed';
  } catch {
    return 'failed';
  }
}

async function getFirestoreDocRest(
  url: string,
  bearerToken: string,
  fetchImpl: typeof fetch
): Promise<{ status: 'found'; data: Record<string, any> } | { status: 'not_found' } | { status: 'failed' }> {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: 'application/json'
      }
    });
    if (res.status === 404) return { status: 'not_found' };
    if (!res.ok) return { status: 'failed' };
    const body = (await res.json()) as { fields?: Record<string, any> };
    return { status: 'found', data: decodeFirestoreDocumentFields(body?.fields) };
  } catch {
    return { status: 'failed' };
  }
}

function extractFirestoreDocIdFromName(docName: string): string {
  const idx = docName.lastIndexOf('/');
  return idx >= 0 ? docName.slice(idx + 1) : docName;
}

async function listFirestoreCollectionRest(
  collectionUrl: string,
  bearerToken: string,
  fetchImpl: typeof fetch,
  pageSize = 100
): Promise<Array<{ docId: string; name: string; data: Record<string, any> }>> {
  const out: Array<{ docId: string; name: string; data: Record<string, any> }> = [];
  let pageToken: string | undefined;
  let pages = 0;
  try {
    do {
      pages += 1;
      const sep = collectionUrl.includes('?') ? '&' : '?';
      const url = pageToken
        ? `${collectionUrl}${sep}pageSize=${pageSize}&pageToken=${encodeURIComponent(pageToken)}`
        : `${collectionUrl}${sep}pageSize=${pageSize}`;
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          Accept: 'application/json'
        }
      });
      if (!res.ok) break;
      const body = (await res.json().catch(() => ({}))) as {
        documents?: Array<{ name?: string; fields?: Record<string, any> }>;
        nextPageToken?: string;
      };
      if (Array.isArray(body?.documents)) {
        for (const docItem of body.documents) {
          if (typeof docItem?.name === 'string') {
            out.push({
              docId: extractFirestoreDocIdFromName(docItem.name),
              name: docItem.name,
              data: decodeFirestoreDocumentFields(docItem.fields)
            });
          }
        }
      }
      pageToken = typeof body?.nextPageToken === 'string' && body.nextPageToken ? body.nextPageToken : undefined;
    } while (pageToken && pages < 5);
  } catch {
    // Non-fatal: return whatever was collected
  }
  return out;
}

async function runFirestoreQueryRest(
  baseUrl: string,
  bearerToken: string,
  structuredQuery: Record<string, any>,
  fetchImpl: typeof fetch
): Promise<Array<{ docId: string; name: string; data: Record<string, any> }>> {
  try {
    const res = await fetchImpl(`${baseUrl}:runQuery`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ structuredQuery })
    });
    if (!res.ok) return [];
    const rows = (await res.json().catch(() => [])) as Array<{
      document?: { name?: string; fields?: Record<string, any> };
    }>;
    if (!Array.isArray(rows)) return [];
    const out: Array<{ docId: string; name: string; data: Record<string, any> }> = [];
    for (const row of rows) {
      if (row?.document?.name) {
        out.push({
          docId: extractFirestoreDocIdFromName(row.document.name),
          name: row.document.name,
          data: decodeFirestoreDocumentFields(row.document.fields)
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function generateAuditLogId(): string {
  const bytes = new Uint8Array(6);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `log_${Date.now()}_${hex}`;
}

async function appendAuditLogRest(
  baseUrl: string,
  bearerToken: string,
  entry: {
    action: string;
    targetId: string;
    targetType: 'user' | 'game' | 'support' | 'payment';
    targetName?: string;
    moderatorId: string;
    moderatorName: string;
    reason: string;
    outcome: 'success' | 'partial' | 'failed';
    previousState?: string;
    updatedState?: string;
    details?: string;
  },
  fetchImpl: typeof fetch
): Promise<boolean> {
  try {
    const nowIso = new Date().toISOString();
    const logId = generateAuditLogId();
    const normalizedOutcome = entry.outcome === 'failed' ? 'failed' : 'success';
    const res = await fetchImpl(`${baseUrl}/moderationLogs?documentId=${encodeURIComponent(logId)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        fields: encodeFirestoreFields({
          action: entry.action,
          targetId: entry.targetId,
          targetType: entry.targetType,
          targetName: entry.targetName || entry.targetId,
          moderatorId: entry.moderatorId,
          moderatorName: entry.moderatorName,
          reason: entry.reason,
          outcome: normalizedOutcome,
          previousState: entry.previousState || '',
          updatedState: entry.updatedState || '',
          details: entry.outcome === 'partial'
            ? `[partial] ${entry.details || ''}`.trim()
            : (entry.details || ''),
          createdAt: nowIso
        })
      })
    });
    if (!res.ok) {
      const details = await readFirestoreRestErrorDetails(res);
      adminOpsLogger.warn('moderation_audit_log_write_failed', {
        action: entry.action,
        targetId: entry.targetId,
        firestoreHttpStatus: res.status,
        firestoreStatus: details.firestoreStatus
      });
    }
    return res.ok;
  } catch {
    return false;
  }
}

export async function executeAdminAction(ctx: AdminActionContext): Promise<AdminActionResponse> {
  const action = (ctx.action || '').replace(/^\/+|\/+$/g, '').trim();
  const projectId = ctx.projectId || DEFAULT_FIREBASE_PROJECT_ID;
  const databaseId = ctx.databaseId || DEFAULT_FIRESTORE_DATABASE_ID;
  const fetchImpl = ctx.fetchImpl || fetch;

  if (!ALLOWED_ADMIN_ACTIONS.has(action)) {
    return {
      status: 404,
      body: { success: false, code: 'UNKNOWN_ADMIN_ACTION', error: `Unknown administrator action: ${action || '(empty)'}` }
    };
  }

  // 1. Authoritative Authentication & Admin Registry Verification
  const adminAuth = await requireAuthorizedAdmin(ctx.authHeader, {
    projectId,
    databaseId,
    firebaseApiKey: ctx.firebaseApiKey,
    fetchImpl,
    jwksOverride: ctx.jwksOverride,
    checkLiveAccountStatus: ctx.checkLiveAccountStatus ?? Boolean(ctx.firebaseApiKey)
  });

  if (!adminAuth.ok) {
    return {
      status: adminAuth.statusCode,
      body: {
        success: false,
        code: adminAuth.code,
        error: adminAuth.error
      }
    };
  }

  const adminUid = adminAuth.user.uid;
  const adminDisplay = adminAuth.adminRecord.email || adminAuth.user.email || adminUid;
  const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};

  // 2. Reject spoofed privileged identity fields (anti-spoofing / mass-assignment defense)
  const spoofedKeys = findSpoofedIdentityKeys(body);
  if (spoofedKeys.length > 0) {
    return {
      status: 400,
      body: {
        success: false,
        code: 'PRIVILEGED_FIELD_REJECTED',
        error: `Request payload must not supply privileged identity fields: ${spoofedKeys.join(', ')}.`
      }
    };
  }

  const baseUrl = getFirestoreRestBaseUrl(projectId, databaseId);

  switch (action) {
    case 'verify-admin': {
      return {
        status: 200,
        body: {
          success: true,
          authorized: true,
          uid: adminUid,
          role: 'admin'
        }
      };
    }

    case 'ban-player': {
      const { targetUserId, reason, isPermanent, expiresAt } = body;
      if (!isValidResourceId(targetUserId)) {
        return { status: 400, body: { success: false, error: 'Valid targetUserId is required.' } };
      }
      if (targetUserId === adminUid) {
        return { status: 400, body: { success: false, error: 'Administrators cannot ban themselves.' } };
      }

      const targetAdmin = await isTargetActiveAdmin(targetUserId, adminAuth.token, projectId, databaseId, fetchImpl);
      if (targetAdmin.checkFailed) {
        return { status: 503, body: { success: false, error: 'Unable to verify target account privileges right now.' } };
      }
      if (targetAdmin.isAdmin) {
        return { status: 403, body: { success: false, error: 'Cannot ban an active administrator account.' } };
      }

      let normalizedExpiresAt: string | null = null;
      let normalizedExpiresAtDate: Date | null = null;
      if (!isPermanent) {
        const parsedMs = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
        if (typeof expiresAt !== 'string' || Number.isNaN(parsedMs) || parsedMs <= Date.now()) {
          return {
            status: 400,
            body: { success: false, error: 'Temporary suspensions require a valid future ISO expiresAt timestamp.' }
          };
        }
        normalizedExpiresAt = new Date(parsedMs).toISOString();
        normalizedExpiresAtDate = new Date(parsedMs);
      }

      const cleanReason = sanitizeReason(reason, 'Violation of community guidelines');
      const nowIso = new Date().toISOString();
      const modDocUrl = `${baseUrl}/userModeration/${encodeURIComponent(targetUserId)}`;
      const userDocUrl = `${baseUrl}/users/${encodeURIComponent(targetUserId)}`;

      // Write authoritative moderation record to /userModeration/{targetUserId}
      const modWriteResult = await patchFirestoreDocFieldsRest(
        modDocUrl,
        adminAuth.token,
        {
          userId: targetUserId,
          uid: targetUserId,
          isBanned: true,
          isSuspended: true,
          banReason: cleanReason,
          bannedAt: nowIso,
          banExpiresAt: normalizedExpiresAt,
          banExpiresAtTs: normalizedExpiresAtDate,
          bannedBy: adminUid,
          canOrganize: false,
          updatedAt: nowIso,
          updatedBy: adminUid
        },
        fetchImpl
      );

      if (!modWriteResult.ok) {
        adminOpsLogger.error('ban_player_user_moderation_write_failed', {
          adminUid,
          targetUserId,
          firestoreHttpStatus: modWriteResult.status,
          firestoreStatus: modWriteResult.firestoreStatus,
          firestoreMessage: modWriteResult.errorMessage
        });
        const isPermissionDenied = modWriteResult.status === 403 || modWriteResult.firestoreStatus === 'PERMISSION_DENIED';
        return {
          status: isPermissionDenied ? 403 : 500,
          body: {
            success: false,
            code: isPermissionDenied ? 'FIRESTORE_PERMISSION_DENIED' : 'MODERATION_WRITE_FAILED',
            error: isPermissionDenied
              ? `Firestore denied writing userModeration/${targetUserId}. Ensure your admin email is verified, your /admins/${adminUid} record is active, and firestore.rules is deployed.`
              : `Failed to write authoritative ban record to userModeration/${targetUserId} (HTTP ${modWriteResult.status || 'network'}).`
          }
        };
      }

      // Scrub legacy public moderation fields ONLY if /users/{targetUserId} exists
      const existingUser = await getFirestoreDocRest(userDocUrl, adminAuth.token, fetchImpl);
      const targetName =
        existingUser.status === 'found' && typeof existingUser.data.name === 'string'
          ? existingUser.data.name
          : targetUserId;
      if (existingUser.status === 'found') {
        const scrubRes = await scrubFirestoreDocFieldsRest(
          userDocUrl,
          adminAuth.token,
          ['isBanned', 'isSuspended', 'banReason', 'bannedAt', 'banExpiresAt', 'banExpiresAtTs', 'bannedBy', 'canOrganize'],
          nowIso,
          fetchImpl
        );
        if (!scrubRes.ok) {
          adminOpsLogger.warn('ban_player_legacy_user_scrub_failed', {
            adminUid,
            targetUserId,
            firestoreHttpStatus: scrubRes.status,
            firestoreStatus: scrubRes.firestoreStatus
          });
        }
      }

      const auditLogged = await appendAuditLogRest(
        baseUrl,
        adminAuth.token,
        {
          action: 'ban_user',
          targetId: targetUserId,
          targetType: 'user',
          targetName,
          moderatorId: adminUid,
          moderatorName: adminDisplay,
          reason: `[${isPermanent ? 'Permanent' : `Temporary until ${normalizedExpiresAt}`}] ${cleanReason}`,
          outcome: 'success',
          updatedState: isPermanent ? 'banned_permanent' : `banned_until_${normalizedExpiresAt}`
        },
        fetchImpl
      );

      return {
        status: 200,
        body: {
          success: true,
          applied: true,
          auditLogged,
          action,
          message: `Player ${targetUserId} banned in authoritative userModeration.`,
          targetUserId,
          isPermanent: Boolean(isPermanent),
          expiresAt: normalizedExpiresAt,
          reason: cleanReason,
          actedBy: adminUid
        }
      };
    }

    case 'unban-player': {
      const { targetUserId, reason } = body;
      if (!isValidResourceId(targetUserId)) {
        return { status: 400, body: { success: false, error: 'Valid targetUserId is required.' } };
      }

      const cleanReason = sanitizeReason(reason, 'Ban lifted by administrator');
      const nowIso = new Date().toISOString();
      const modDocUrl = `${baseUrl}/userModeration/${encodeURIComponent(targetUserId)}`;
      const userDocUrl = `${baseUrl}/users/${encodeURIComponent(targetUserId)}`;

      // Preserve any independent hosting restriction on /userModeration/{targetUserId}
      const existingMod = await getFirestoreDocRest(modDocUrl, adminAuth.token, fetchImpl);
      const existingModData = existingMod.status === 'found' ? existingMod.data : {};
      const hasIndependentHostingRestriction = Boolean(
        existingModData.hostingRestrictedAt ||
        existingModData.hostingRestrictionReason ||
        existingModData.hostingRestrictionExpiresAt ||
        existingModData.hostingRestrictionExpiresAtTs
      );
      const restoredCanOrganize = hasIndependentHostingRestriction ? false : true;

      const modWriteResult = await patchFirestoreDocFieldsRest(
        modDocUrl,
        adminAuth.token,
        {
          userId: targetUserId,
          uid: targetUserId,
          isBanned: false,
          isSuspended: false,
          banReason: null,
          banExpiresAt: null,
          banExpiresAtTs: null,
          unbannedAt: nowIso,
          unbannedBy: adminUid,
          canOrganize: restoredCanOrganize,
          updatedAt: nowIso,
          updatedBy: adminUid
        },
        fetchImpl
      );

      if (!modWriteResult.ok) {
        adminOpsLogger.error('unban_player_user_moderation_write_failed', {
          adminUid,
          targetUserId,
          firestoreHttpStatus: modWriteResult.status,
          firestoreStatus: modWriteResult.firestoreStatus,
          firestoreMessage: modWriteResult.errorMessage
        });
        const isPermissionDenied = modWriteResult.status === 403 || modWriteResult.firestoreStatus === 'PERMISSION_DENIED';
        return {
          status: isPermissionDenied ? 403 : 500,
          body: {
            success: false,
            code: isPermissionDenied ? 'FIRESTORE_PERMISSION_DENIED' : 'MODERATION_WRITE_FAILED',
            error: isPermissionDenied
              ? `Firestore denied updating userModeration/${targetUserId}. Ensure your admin email is verified, your /admins/${adminUid} record is active, and firestore.rules is deployed.`
              : `Failed to lift ban in authoritative userModeration/${targetUserId} (HTTP ${modWriteResult.status || 'network'}).`
          }
        };
      }

      const existingUser = await getFirestoreDocRest(userDocUrl, adminAuth.token, fetchImpl);
      const targetName =
        existingUser.status === 'found' && typeof existingUser.data.name === 'string'
          ? existingUser.data.name
          : targetUserId;
      if (existingUser.status === 'found') {
        const scrubRes = await scrubFirestoreDocFieldsRest(
          userDocUrl,
          adminAuth.token,
          ['isBanned', 'isSuspended', 'banReason', 'bannedAt', 'banExpiresAt', 'banExpiresAtTs', 'bannedBy'],
          nowIso,
          fetchImpl
        );
        if (!scrubRes.ok) {
          adminOpsLogger.warn('unban_player_legacy_user_scrub_failed', {
            adminUid,
            targetUserId,
            firestoreHttpStatus: scrubRes.status,
            firestoreStatus: scrubRes.firestoreStatus
          });
        }
      }

      const auditLogged = await appendAuditLogRest(
        baseUrl,
        adminAuth.token,
        {
          action: 'unban_user',
          targetId: targetUserId,
          targetType: 'user',
          targetName,
          moderatorId: adminUid,
          moderatorName: adminDisplay,
          reason: cleanReason,
          outcome: 'success',
          updatedState: restoredCanOrganize ? 'active' : 'unbanned_hosting_restricted'
        },
        fetchImpl
      );

      return {
        status: 200,
        body: {
          success: true,
          applied: true,
          auditLogged,
          action,
          message: `Player ${targetUserId} unbanned in authoritative userModeration.`,
          targetUserId,
          canOrganize: restoredCanOrganize,
          reason: cleanReason,
          actedBy: adminUid
        }
      };
    }

    case 'set-organizing-status': {
      const { targetUserId, canOrganize, reason } = body;
      if (!isValidResourceId(targetUserId)) {
        return { status: 400, body: { success: false, error: 'Valid targetUserId is required.' } };
      }
      if (typeof canOrganize !== 'boolean') {
        return { status: 400, body: { success: false, error: 'Boolean canOrganize field is required.' } };
      }
      if (targetUserId === adminUid && !canOrganize) {
        return { status: 400, body: { success: false, error: 'Administrators cannot restrict their own hosting access.' } };
      }

      const targetAdmin = await isTargetActiveAdmin(targetUserId, adminAuth.token, projectId, databaseId, fetchImpl);
      if (targetAdmin.checkFailed) {
        return { status: 503, body: { success: false, error: 'Unable to verify target account privileges right now.' } };
      }
      if (targetAdmin.isAdmin && !canOrganize) {
        return { status: 403, body: { success: false, error: 'Cannot restrict an active administrator account.' } };
      }

      const cleanReason = sanitizeReason(
        reason,
        canOrganize ? 'Hosting eligibility restored by administrator' : 'Hosting eligibility restricted by administrator'
      );
      const nowIso = new Date().toISOString();
      const modDocUrl = `${baseUrl}/userModeration/${encodeURIComponent(targetUserId)}`;
      const userDocUrl = `${baseUrl}/users/${encodeURIComponent(targetUserId)}`;

      const existingMod = await getFirestoreDocRest(modDocUrl, adminAuth.token, fetchImpl);
      const existingModData = existingMod.status === 'found' ? existingMod.data : {};

      const modWriteResult = await patchFirestoreDocFieldsRest(
        modDocUrl,
        adminAuth.token,
        {
          userId: targetUserId,
          uid: targetUserId,
          isBanned: Boolean(existingModData.isBanned),
          isSuspended: Boolean(existingModData.isSuspended || existingModData.isBanned),
          canOrganize,
          hostingRestrictionReason: canOrganize ? null : cleanReason,
          hostingRestrictedAt: canOrganize ? null : nowIso,
          hostingRestrictedBy: canOrganize ? null : adminUid,
          hostingRestrictionExpiresAt: null,
          hostingRestrictionExpiresAtTs: null,
          updatedAt: nowIso,
          updatedBy: adminUid
        },
        fetchImpl
      );

      if (!modWriteResult.ok) {
        adminOpsLogger.error('set_organizing_status_user_moderation_write_failed', {
          adminUid,
          targetUserId,
          firestoreHttpStatus: modWriteResult.status,
          firestoreStatus: modWriteResult.firestoreStatus,
          firestoreMessage: modWriteResult.errorMessage
        });
        const isPermissionDenied = modWriteResult.status === 403 || modWriteResult.firestoreStatus === 'PERMISSION_DENIED';
        return {
          status: isPermissionDenied ? 403 : 500,
          body: {
            success: false,
            code: isPermissionDenied ? 'FIRESTORE_PERMISSION_DENIED' : 'MODERATION_WRITE_FAILED',
            error: isPermissionDenied
              ? `Firestore denied updating userModeration/${targetUserId}. Ensure your admin email is verified, your /admins/${adminUid} record is active, and firestore.rules is deployed.`
              : `Failed to update organizer status in authoritative userModeration/${targetUserId} (HTTP ${modWriteResult.status || 'network'}).`
          }
        };
      }

      const existingUser = await getFirestoreDocRest(userDocUrl, adminAuth.token, fetchImpl);
      const targetName =
        existingUser.status === 'found' && typeof existingUser.data.name === 'string'
          ? existingUser.data.name
          : targetUserId;
      if (existingUser.status === 'found') {
        const scrubRes = await scrubFirestoreDocFieldsRest(
          userDocUrl,
          adminAuth.token,
          [
            'canOrganize',
            'hostingRestrictionReason',
            'hostingRestrictedAt',
            'hostingRestrictedBy',
            'hostingRestrictionExpiresAt',
            'hostingRestrictionExpiresAtTs'
          ],
          nowIso,
          fetchImpl
        );
        if (!scrubRes.ok) {
          adminOpsLogger.warn('set_organizing_status_legacy_user_scrub_failed', {
            adminUid,
            targetUserId,
            firestoreHttpStatus: scrubRes.status,
            firestoreStatus: scrubRes.firestoreStatus
          });
        }
      }

      const auditLogged = await appendAuditLogRest(
        baseUrl,
        adminAuth.token,
        {
          action: canOrganize ? 'restore_organizer' : 'restrict_organizer',
          targetId: targetUserId,
          targetType: 'user',
          targetName,
          moderatorId: adminUid,
          moderatorName: adminDisplay,
          reason: cleanReason,
          outcome: 'success',
          updatedState: canOrganize ? 'can_organize' : 'hosting_restricted'
        },
        fetchImpl
      );

      return {
        status: 200,
        body: {
          success: true,
          applied: true,
          auditLogged,
          action,
          message: `Organizer status for ${targetUserId} set to ${canOrganize} in authoritative userModeration.`,
          targetUserId,
          canOrganize,
          reason: cleanReason,
          actedBy: adminUid
        }
      };
    }

    case 'delete-player': {
      const { targetUserId, confirmation, reason, authCleanupMode } = body;
      if (!isValidResourceId(targetUserId)) {
        return { status: 400, body: { success: false, error: 'Valid targetUserId is required.' } };
      }
      if (targetUserId === adminUid) {
        return { status: 400, body: { success: false, error: 'Administrators cannot delete themselves.' } };
      }
      if (confirmation !== 'DELETE') {
        return { status: 400, body: { success: false, error: 'Confirmation string "DELETE" is required.' } };
      }

      const targetAdmin = await isTargetActiveAdmin(targetUserId, adminAuth.token, projectId, databaseId, fetchImpl);
      if (targetAdmin.checkFailed) {
        return { status: 503, body: { success: false, error: 'Unable to verify target account privileges right now.' } };
      }
      if (targetAdmin.isAdmin) {
        return { status: 403, body: { success: false, error: 'Cannot delete an active administrator account. Revoke admin privileges first.' } };
      }

      const cleanReason = sanitizeReason(reason, 'Administrative account deletion');
      const nowIso = new Date().toISOString();

      // Step 1: Read existing lifecycle tombstone (for idempotent retries) and existing user profile
      const lifecycleUrl = `${baseUrl}/accountLifecycle/${encodeURIComponent(targetUserId)}`;
      const userDocUrl = `${baseUrl}/users/${encodeURIComponent(targetUserId)}`;
      const [existingLifecycle, existingUser] = await Promise.all([
        getFirestoreDocRest(lifecycleUrl, adminAuth.token, fetchImpl),
        getFirestoreDocRest(userDocUrl, adminAuth.token, fetchImpl)
      ]);

      const priorVersion =
        existingLifecycle.status === 'found' && typeof existingLifecycle.data.version === 'number'
          ? existingLifecycle.data.version
          : 0;
      const initiatedAtIso =
        existingLifecycle.status === 'found' && typeof existingLifecycle.data.initiatedAt === 'string' && existingLifecycle.data.initiatedAt
          ? existingLifecycle.data.initiatedAt
          : nowIso;
      const targetName =
        existingUser.status === 'found' && typeof existingUser.data.name === 'string' && existingUser.data.name.trim()
          ? existingUser.data.name.trim()
          : targetUserId;
      const existingUsername =
        existingUser.status === 'found' && typeof existingUser.data.username === 'string'
          ? existingUser.data.username.trim().replace(/^@+/, '').toLowerCase()
          : '';

      // Step 2: Write immutable resurrection-prevention tombstone in `/accountLifecycle/{targetUserId}` FIRST.
      // Once persisted, firestore.rules & all backend routes immediately reject this UID from recreating
      // `/users/{uid}` or accessing protected collections.
      const tombstoneWrite = await writeFirestoreDocRestDetailed(
        lifecycleUrl,
        adminAuth.token,
        {
          uid: targetUserId,
          state: 'deleted_by_admin',
          deletionType: 'admin',
          authCleanupStatus: 'pending',
          initiatedBy: adminUid,
          initiatedAt: initiatedAtIso,
          reason: cleanReason,
          cleanupSteps: {
            profileDeleted: false,
            privateDeleted: false,
            subcollectionsDeleted: false,
            usernameReleased: false,
            gamesHandled: false,
            storageCleaned: false,
            authHandled: false
          },
          updatedAt: nowIso,
          version: priorVersion + 1
        },
        fetchImpl
      );

      if (!tombstoneWrite.ok) {
        adminOpsLogger.error('delete_player_tombstone_write_failed', {
          adminUid,
          targetUserId,
          firestoreHttpStatus: tombstoneWrite.status,
          firestoreStatus: tombstoneWrite.firestoreStatus,
          firestoreMessage: tombstoneWrite.errorMessage
        });
        const isPermissionDenied = tombstoneWrite.status === 403 || tombstoneWrite.firestoreStatus === 'PERMISSION_DENIED';
        return {
          status: isPermissionDenied ? 403 : 503,
          body: {
            success: false,
            code: isPermissionDenied ? 'FIRESTORE_PERMISSION_DENIED' : 'TOMBSTONE_WRITE_FAILED',
            error: isPermissionDenied
              ? `Firestore denied writing accountLifecycle/${targetUserId}. Ensure your admin email is verified, /admins/${adminUid} is active, and firestore.rules is deployed.`
              : 'Failed to record account deletion lifecycle tombstone. Aborted to prevent inconsistent state.'
          }
        };
      }

      // Step 3: Clean up private account, user subcollections (badges, profileDetails, social edges,
      // friendRequests, blocked), reciprocal social edges, public profile, and owned username mappings.
      // Preserve `/userModeration/{targetUserId}` and `/moderationLogs` for audit & anti-evasion!
      const privateDel = await deleteFirestoreDocRest(
        `${userDocUrl}/private/account`,
        adminAuth.token,
        fetchImpl
      );
      await deleteFirestoreDocRest(
        `${userDocUrl}/profileDetails/details`,
        adminAuth.token,
        fetchImpl
      );

      let subcollectionsDeletedCount = 0;
      let subcollectionsDeleted = true;
      const userSubcollections = [
        'profileDetails',
        'badges',
        'following',
        'followers',
        'friends',
        'friendRequests',
        'blocked'
      ] as const;

      for (const sub of userSubcollections) {
        const docs = await listFirestoreCollectionRest(`${userDocUrl}/${sub}`, adminAuth.token, fetchImpl, 100);
        for (const item of docs) {
          // Clean up reciprocal social pointers on other users without deleting those users' profiles
          if (sub === 'following' && isValidResourceId(item.docId)) {
            await deleteFirestoreDocRest(
              `${baseUrl}/users/${encodeURIComponent(item.docId)}/followers/${encodeURIComponent(targetUserId)}`,
              adminAuth.token,
              fetchImpl
            );
          } else if (sub === 'followers' && isValidResourceId(item.docId)) {
            await deleteFirestoreDocRest(
              `${baseUrl}/users/${encodeURIComponent(item.docId)}/following/${encodeURIComponent(targetUserId)}`,
              adminAuth.token,
              fetchImpl
            );
          } else if (sub === 'friends' && isValidResourceId(item.docId)) {
            await deleteFirestoreDocRest(
              `${baseUrl}/users/${encodeURIComponent(item.docId)}/friends/${encodeURIComponent(targetUserId)}`,
              adminAuth.token,
              fetchImpl
            );
          }

          const delRes = await deleteFirestoreDocRest(
            `${userDocUrl}/${sub}/${encodeURIComponent(item.docId)}`,
            adminAuth.token,
            fetchImpl
          );
          if (delRes === 'deleted') {
            subcollectionsDeletedCount += 1;
          } else if (delRes === 'failed') {
            subcollectionsDeleted = false;
          }
        }
      }

      const profileDel = await deleteFirestoreDocRest(userDocUrl, adminAuth.token, fetchImpl);

      // Release username reservation(s) strictly owned by `targetUserId` (direct + query fallback for idempotent retries)
      let usernameReleased = true;
      const checkedUsernames = new Set<string>();
      if (existingUsername && /^[a-z0-9_]{3,25}$/.test(existingUsername)) {
        checkedUsernames.add(existingUsername);
        const usernameUrl = `${baseUrl}/usernames/${encodeURIComponent(existingUsername)}`;
        const usernameDoc = await getFirestoreDocRest(usernameUrl, adminAuth.token, fetchImpl);
        if (usernameDoc.status === 'found' && usernameDoc.data.uid === targetUserId) {
          const delRes = await deleteFirestoreDocRest(usernameUrl, adminAuth.token, fetchImpl);
          if (delRes === 'failed') usernameReleased = false;
        }
      }

      const queriedUsernames = await runFirestoreQueryRest(
        baseUrl,
        adminAuth.token,
        {
          from: [{ collectionId: 'usernames' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'uid' },
              op: 'EQUAL',
              value: { stringValue: targetUserId }
            }
          },
          limit: 20
        },
        fetchImpl
      );
      for (const uDoc of queriedUsernames) {
        if (checkedUsernames.has(uDoc.docId)) continue;
        if (uDoc.data.uid === targetUserId) {
          const delRes = await deleteFirestoreDocRest(
            `${baseUrl}/usernames/${encodeURIComponent(uDoc.docId)}`,
            adminAuth.token,
            fetchImpl
          );
          if (delRes === 'failed') usernameReleased = false;
        }
      }

      // Step 4: Safely handle related games without deleting shared/historical game records
      let hostedGamesUpdated = 0;
      let participationsRemoved = 0;
      let gamesHandled = true;
      const ACTIVE_GAME_STATUSES = new Set(['Open', 'Almost Full', 'Full']);

      const hostedGames = await runFirestoreQueryRest(
        baseUrl,
        adminAuth.token,
        {
          from: [{ collectionId: 'games' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'organizerId' },
              op: 'EQUAL',
              value: { stringValue: targetUserId }
            }
          },
          limit: 100
        },
        fetchImpl
      );
      for (const gameDoc of hostedGames) {
        const status = typeof gameDoc.data.status === 'string' ? gameDoc.data.status : '';
        const isActiveGame = ACTIVE_GAME_STATUSES.has(status);
        const existingOrganizer =
          gameDoc.data.organizer && typeof gameDoc.data.organizer === 'object'
            ? gameDoc.data.organizer
            : null;
        const alreadyAnonymized =
          gameDoc.data.organizerName === 'Deleted User' &&
          (!existingOrganizer || existingOrganizer.name === 'Deleted User');

        if (!isActiveGame && alreadyAnonymized) continue;

        const patchFields: Record<string, any> = {
          organizerName: 'Deleted User',
          updatedAt: nowIso
        };
        if (existingOrganizer) {
          patchFields.organizer = {
            ...existingOrganizer,
            name: 'Deleted User',
            nameAr: 'مستخدم محذوف',
            avatar: ''
          };
        }
        if (isActiveGame) {
          patchFields.status = 'Cancelled';
          patchFields.cancelledReason = 'Organizer account removed by administrator';
          patchFields.cancelledAt = nowIso;
          patchFields.cancelledBy = adminUid;
        }
        const patchRes = await patchFirestoreDocFieldsRest(
          `${baseUrl}/games/${encodeURIComponent(gameDoc.docId)}`,
          adminAuth.token,
          patchFields,
          fetchImpl
        );
        if (patchRes.ok) {
          hostedGamesUpdated += 1;
        } else {
          gamesHandled = false;
        }
      }

      const participatedGames = await runFirestoreQueryRest(
        baseUrl,
        adminAuth.token,
        {
          from: [{ collectionId: 'games' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'participantIds' },
              op: 'ARRAY_CONTAINS',
              value: { stringValue: targetUserId }
            }
          },
          limit: 100
        },
        fetchImpl
      );
      for (const gameDoc of participatedGames) {
        const status = typeof gameDoc.data.status === 'string' ? gameDoc.data.status : '';
        if (gameDoc.data.organizerId === targetUserId || !ACTIVE_GAME_STATUSES.has(status)) {
          // Hosted games were handled above; historical/completed games are preserved intact
          continue;
        }
        const currentIds = Array.isArray(gameDoc.data.participantIds)
          ? gameDoc.data.participantIds.filter((id: unknown) => typeof id === 'string' && id !== targetUserId)
          : [];
        const currentParticipants = Array.isArray(gameDoc.data.participants)
          ? gameDoc.data.participants.filter(
              (p: any) => p && p.userId !== targetUserId && p.id !== targetUserId
            )
          : [];
        const nextCount = currentParticipants.length > 0 ? currentParticipants.length : currentIds.length;
        const maxPlayers = typeof gameDoc.data.maxPlayers === 'number' && gameDoc.data.maxPlayers > 0
          ? gameDoc.data.maxPlayers
          : Math.max(nextCount + 1, 2);
        const nextStatus =
          nextCount >= maxPlayers
            ? 'Full'
            : maxPlayers - nextCount <= 2 && nextCount > 0
              ? 'Almost Full'
              : 'Open';

        const patchRes = await patchFirestoreDocFieldsRest(
          `${baseUrl}/games/${encodeURIComponent(gameDoc.docId)}`,
          adminAuth.token,
          {
            participantIds: currentIds,
            participants: currentParticipants,
            currentPlayers: nextCount,
            status: nextStatus,
            updatedAt: nowIso
          },
          fetchImpl
        );
        await deleteFirestoreDocRest(
          `${baseUrl}/games/${encodeURIComponent(gameDoc.docId)}/participants/${encodeURIComponent(targetUserId)}`,
          adminAuth.token,
          fetchImpl
        );
        if (patchRes.ok) {
          participationsRemoved += 1;
        } else {
          gamesHandled = false;
        }
      }

      // Step 5: Remove user-owned uploaded files & metadata from Cloudflare D1 Storage
      // (strictly excludes shared `venues/*` assets and never touches other users' files)
      let storageDeletedCount = 0;
      let storageCleaned = true;
      if (ctx.storageAdapter) {
        try {
          const storageRes = await ctx.storageAdapter.deleteObjectsByOwner(targetUserId, {
            excludePrefixes: ['venues']
          });
          storageDeletedCount = storageRes.deletedCount;
        } catch (storageErr) {
          storageCleaned = false;
          adminOpsLogger.warn('delete_player_storage_cleanup_failed', {
            adminUid,
            targetUserId,
            error: storageErr instanceof Error ? storageErr.message : 'storage_cleanup_error'
          });
        }
      }

      // Step 6: Clean up Firebase Auth account & revoke refresh tokens (when service account is configured)
      const authCleanup = await cleanupFirebaseAuthUser(targetUserId, {
        mode: authCleanupMode === 'disable' ? 'disable' : 'delete',
        projectId,
        serviceAccountJson: ctx.serviceAccountJson,
        fetchImpl
      });

      const cleanupSteps = {
        profileDeleted: profileDel === 'deleted' || profileDel === 'not_found',
        privateDeleted: privateDel === 'deleted' || privateDel === 'not_found',
        subcollectionsDeleted,
        usernameReleased,
        gamesHandled,
        storageCleaned,
        authHandled: authCleanup.status === 'deleted' || authCleanup.status === 'disabled'
      };

      const completedIso = new Date().toISOString();
      await writeFirestoreDocRestDetailed(
        lifecycleUrl,
        adminAuth.token,
        {
          uid: targetUserId,
          state: 'deleted_by_admin',
          deletionType: 'admin',
          authCleanupStatus: authCleanup.status,
          authCleanupMessage: authCleanup.message,
          initiatedBy: adminUid,
          initiatedAt: initiatedAtIso,
          completedAt: completedIso,
          reason: cleanReason,
          cleanupSteps,
          updatedAt: completedIso,
          version: priorVersion + 2
        },
        fetchImpl
      );

      const outcome: 'success' | 'partial' =
        cleanupSteps.profileDeleted &&
        cleanupSteps.privateDeleted &&
        cleanupSteps.subcollectionsDeleted &&
        cleanupSteps.usernameReleased &&
        cleanupSteps.gamesHandled &&
        cleanupSteps.storageCleaned &&
        cleanupSteps.authHandled
          ? 'success'
          : 'partial';

      // Step 7: Write immutable audit log
      const auditLogged = await appendAuditLogRest(
        baseUrl,
        adminAuth.token,
        {
          action: 'delete_player',
          targetId: targetUserId,
          targetType: 'user',
          targetName,
          moderatorId: adminUid,
          moderatorName: adminDisplay,
          reason: cleanReason,
          outcome,
          previousState: existingUser.status === 'found'
            ? 'active'
            : existingLifecycle.status === 'found'
              ? String(existingLifecycle.data.state || 'deleted_by_admin')
              : 'missing_profile',
          updatedState: `deleted_by_admin (auth:${authCleanup.status})`,
          details: `${authCleanup.message} [subdocs:${subcollectionsDeletedCount}, hostedGames:${hostedGamesUpdated}, participations:${participationsRemoved}, storageFiles:${storageDeletedCount}]`
        },
        fetchImpl
      );

      return {
        status: 200,
        body: {
          success: true,
          applied: true,
          auditLogged,
          action,
          targetUserId,
          actedBy: adminUid,
          lifecycleState: 'deleted_by_admin',
          authCleanupStatus: authCleanup.status,
          authCleanupMessage: authCleanup.message,
          cleanupSteps,
          subcollectionsDeletedCount,
          hostedGamesUpdated,
          participationsRemoved,
          storageDeletedCount,
          outcome,
          message:
            authCleanup.status === 'deleted' || authCleanup.status === 'disabled'
              ? `Player account ${targetUserId} permanently removed and Firebase Auth access revoked.`
              : `Player account ${targetUserId} removed and permanently blocked from resurrection in Firestore (${authCleanup.status}).`
        }
      };
    }

    case 'edit-game': {
      const { gameId, updates, reason } = body;
      if (!isValidResourceId(gameId)) {
        return { status: 400, body: { success: false, error: 'Valid gameId is required.' } };
      }
      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        return { status: 400, body: { success: false, error: 'Valid updates object is required.' } };
      }

      const unknownKeys = Object.keys(updates).filter((k) => !ALLOWED_GAME_EDIT_FIELDS.has(k));
      if (unknownKeys.length > 0) {
        return {
          status: 400,
          body: { success: false, error: `Disallowed game update fields: ${unknownKeys.join(', ')}.` }
        };
      }

      if (updates.maxPlayers !== undefined) {
        const maxP = Number(updates.maxPlayers);
        if (!Number.isInteger(maxP) || maxP < 2 || maxP > 50) {
          return { status: 400, body: { success: false, error: 'Maximum player capacity must be an integer between 2 and 50.' } };
        }
      }

      if (typeof updates.title === 'string') {
        const mod = moderateText(updates.title);
        if (!mod.allowed) {
          return { status: 400, body: { success: false, error: mod.explanationEn || 'Game title violates safety guidelines.' } };
        }
      }
      if (typeof updates.description === 'string') {
        const mod = moderateText(updates.description);
        if (!mod.allowed) {
          return { status: 400, body: { success: false, error: mod.explanationEn || 'Game description violates safety guidelines.' } };
        }
      }

      return {
        status: 200,
        body: {
          success: true,
          action,
          gameId,
          modifiedFields: Object.keys(updates),
          reason: sanitizeReason(reason, 'Administrative edit'),
          actedBy: adminUid,
          message: `Game ${gameId} update validated.`
        }
      };
    }

    case 'cancel-game':
    case 'delete-game': {
      const { gameId, reason } = body;
      if (!isValidResourceId(gameId)) {
        return { status: 400, body: { success: false, error: 'Valid gameId is required.' } };
      }

      return {
        status: 200,
        body: {
          success: true,
          action,
          gameId,
          reason: sanitizeReason(reason, 'Administrative action'),
          actedBy: adminUid,
          message: `Game ${gameId} ${action === 'cancel-game' ? 'cancellation' : 'deletion'} validated.`
        }
      };
    }

    case 'moderate-player-profile': {
      const { targetUserId, updates, reason } = body;
      if (!isValidResourceId(targetUserId)) {
        return { status: 400, body: { success: false, error: 'Valid targetUserId is required.' } };
      }
      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        return { status: 400, body: { success: false, error: 'Valid updates object is required.' } };
      }

      const prohibitedFound = Object.keys(updates).filter((k) => PROHIBITED_PROFILE_FIELDS.has(k));
      if (prohibitedFound.length > 0) {
        return {
          status: 403,
          body: {
            success: false,
            code: 'PROHIBITED_PROFILE_FIELDS',
            error: `Administrator access violation: cannot modify restricted fields: ${prohibitedFound.join(', ')}.`
          }
        };
      }

      const unknownKeys = Object.keys(updates).filter((k) => !ALLOWED_PROFILE_MODERATION_FIELDS.has(k));
      if (unknownKeys.length > 0) {
        return {
          status: 400,
          body: { success: false, error: `Unsupported profile moderation fields: ${unknownKeys.join(', ')}.` }
        };
      }

      const sanitizedUpdates: Record<string, any> = {};
      for (const [k, v] of Object.entries(updates)) {
        if (v !== undefined) sanitizedUpdates[k] = v;
      }

      if (sanitizedUpdates.username !== undefined) {
        const uStr = String(sanitizedUpdates.username).trim().replace(/^@+/, '');
        if (uStr.length < 3 || uStr.length > 25 || !/^[a-zA-Z0-9_]+$/.test(uStr)) {
          return {
            status: 400,
            body: {
              success: false,
              error: 'Username must be between 3 and 25 characters and contain only letters, numbers, and underscores.'
            }
          };
        }
        const mod = moderateText(uStr);
        if (!mod.allowed) {
          return { status: 400, body: { success: false, error: mod.explanationEn || 'Username violates safety guidelines.' } };
        }
        sanitizedUpdates.username = uStr;
      }

      if (typeof sanitizedUpdates.name === 'string') {
        const mod = moderateText(sanitizedUpdates.name);
        if (!mod.allowed) {
          return { status: 400, body: { success: false, error: mod.explanationEn || 'Display name violates safety guidelines.' } };
        }
      }
      if (typeof sanitizedUpdates.bio === 'string') {
        const mod = moderateText(sanitizedUpdates.bio);
        if (!mod.allowed) {
          return { status: 400, body: { success: false, error: mod.explanationEn || 'Bio violates safety guidelines.' } };
        }
      }

      return {
        status: 200,
        body: {
          success: true,
          action,
          targetUserId,
          modifiedFields: Object.keys(sanitizedUpdates),
          reason: sanitizeReason(reason, 'Public profile moderated'),
          actedBy: adminUid,
          message: `Player ${targetUserId} public profile moderation validated.`
        }
      };
    }

    case 'update-payment': {
      // Authoritative admin manual payment adjustment / refund (SEC-12, SEC-16).
      // Clearly distinguishes admin manual adjustments from gateway-verified settlement.
      const { gameId, targetUserId, status: rawTargetStatus, reason } = body;
      if (!isValidResourceId(gameId)) {
        return { status: 400, body: { success: false, error: 'Valid gameId is required.' } };
      }
      if (!isValidResourceId(targetUserId)) {
        return { status: 400, body: { success: false, error: 'Valid targetUserId is required.' } };
      }

      const targetStatus = normalizePaymentStatus(rawTargetStatus);
      if (!targetStatus) {
        return {
          status: 400,
          body: {
            success: false,
            error: 'Valid payment status is required (unpaid, pending, paid, refunded, or cancelled).'
          }
        };
      }

      const gameUrl = `${baseUrl}/games/${encodeURIComponent(gameId)}`;
      const paymentUrl = `${baseUrl}/games/${encodeURIComponent(gameId)}/payments/${encodeURIComponent(targetUserId)}`;

      const [gameDoc, paymentDoc] = await Promise.all([
        getFirestoreDocRest(gameUrl, adminAuth.token, fetchImpl),
        getFirestoreDocRest(paymentUrl, adminAuth.token, fetchImpl)
      ]);

      if (gameDoc.status === 'failed' || paymentDoc.status === 'failed') {
        return {
          status: 503,
          body: { success: false, error: 'Unable to load authoritative game or payment record right now.' }
        };
      }
      if (gameDoc.status === 'not_found') {
        return { status: 404, body: { success: false, error: 'Game not found.' } };
      }
      if (paymentDoc.status === 'not_found') {
        return { status: 404, body: { success: false, error: 'Payment record not found for this player.' } };
      }

      const currentStatus: CanonicalPaymentStatus =
        normalizePaymentStatus(paymentDoc.data.status) || 'unpaid';

      const transition = canAdminTransitionPayment({
        fromStatus: currentStatus,
        toStatus: targetStatus,
        gameStatus: typeof gameDoc.data.status === 'string' ? gameDoc.data.status : '',
        gameModerated: gameDoc.data.moderated === true
      });
      if (!transition.allowed) {
        return {
          status: 409,
          body: {
            success: false,
            code: 'INVALID_PAYMENT_TRANSITION',
            error: transition.reason || 'Requested payment status transition is not permitted.'
          }
        };
      }

      const cleanReason = sanitizeReason(reason, `Administrator manual payment adjustment (${currentStatus} -> ${targetStatus})`);
      const nowIso = new Date().toISOString();
      const patchPayload: Record<string, any> = {
        status: targetStatus,
        verificationSource: 'admin_manual_adjustment',
        adjustedBy: adminUid,
        adjustmentReason: cleanReason,
        updatedAt: nowIso
      };

      if (targetStatus === 'paid') {
        patchPayload.paidAt = nowIso;
      } else if (targetStatus === 'refunded') {
        patchPayload.refundedAt = nowIso;
      }

      const updated = await patchFirestoreDocFieldsRest(paymentUrl, adminAuth.token, patchPayload, fetchImpl);
      if (!updated.ok) {
        return {
          status: updated.status === 403 ? 403 : 503,
          body: { success: false, error: 'Failed to persist payment adjustment to Firestore.' }
        };
      }

      await appendAuditLogRest(
        baseUrl,
        adminAuth.token,
        {
          action: 'update_payment',
          targetId: `${gameId}_${targetUserId}`,
          targetType: 'payment',
          targetName: typeof paymentDoc.data.userName === 'string' ? paymentDoc.data.userName : targetUserId,
          moderatorId: adminUid,
          moderatorName: adminDisplay,
          reason: cleanReason,
          outcome: 'success',
          previousState: currentStatus,
          updatedState: targetStatus,
          details: 'verificationSource=admin_manual_adjustment (not gateway-settled)'
        },
        fetchImpl
      );

      return {
        status: 200,
        body: {
          success: true,
          action,
          gameId,
          targetUserId,
          previousStatus: currentStatus,
          status: targetStatus,
          verificationSource: 'admin_manual_adjustment',
          adjustedBy: adminUid,
          reason: cleanReason,
          updatedAt: nowIso,
          message: `Payment status manually adjusted from ${currentStatus} to ${targetStatus} by administrator.`
        }
      };
    }

    default:
      return {
        status: 404,
        body: { success: false, error: 'Unknown administrator action.' }
      };
  }
}
