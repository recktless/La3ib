/**
 * Option A — Server-Brokered Cloudflare D1 Storage Authorization & Binary Proxy Engine
 * (SEC-05, SEC-06, SEC-11, SEC-15, SEC-21)
 *
 * Runtime-agnostic (works identically in Cloudflare Pages Functions and Node.js Express).
 *
 * $0 Free-Tier Architecture:
 * - Zero Firebase Cloud Storage bucket dependency (no Blaze upgrade required).
 * - Zero GCP IAM / service-account credentials required for Storage.
 * - Binary files are stored chunked (<= 900KB/row) inside private Cloudflare D1 (`STORAGE_D1`)
 *   and served exclusively through `/api/storage/*`:
 *   1. `POST /api/storage/upload` — Verifies Firebase ID token (RS256 + optional live status) and
 *      real-time named Firestore database authorization (`/admins/{uid}`, `/accountLifecycle/{uid}`,
 *      `/userModeration/{uid}` with legacy `/users/{uid}` fallback) using the caller's own token,
 *      validates MIME + size + magic bytes, enforces per-user & global D1 free-tier quotas,
 *      writes chunks atomically, and automatically cleans up replaced avatars/banners.
 *   2. `GET /api/storage/public/{prefix}/{ownerId}/{fileName}` — Edge-cached public display images
 *      ONLY for `users/*` and `venues/*` (`is_private = 0`). Strictly denies `bookings/*` and
 *      `supportAttachments/*` (`403`).
 *   3. `GET /api/storage/download?path=...` — Authenticated private binary download ONLY for
 *      `bookings/*` and `supportAttachments/*` (`is_private = 1`), enforcing owner/admin real-time
 *      named-DB checks with `Cache-Control: private, no-store`.
 *   4. `POST /api/storage/delete` — Authorized immediate deletion of object metadata and all chunks.
 */

import { verifyBookingFileMagicBytes } from './bookingExtractionSecurity';
import type { StorageBackendAdapter, StorageObjectPrefix } from './d1StorageAdapter';
import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  checkAccountLifecycleViaFirestoreRest,
  requireAuthenticatedUser,
  verifyAdminInFirestoreRest,
  type VerifyFirebaseTokenOptions
} from './serverAuth';
import { checkUserModerationViaFirestoreRest } from './serverModerationCheck';
import {
  ADMIN_MAX_OBJECTS,
  ADMIN_STORAGE_QUOTA_BYTES,
  ALLOWED_BOOKING_DOCUMENT_MIMES,
  ALLOWED_RASTER_IMAGE_MIMES,
  BOOKING_STORAGE_PATH_RE,
  D1_FREE_TIER_SOFT_CAP_BYTES,
  PER_USER_MAX_OBJECTS,
  PER_USER_STORAGE_QUOTA_BYTES,
  SUPPORT_ATTACHMENT_STORAGE_PATH_RE,
  UPLOAD_LIMITS_BYTES,
  USER_STORAGE_PATH_RE,
  VENUE_STORAGE_PATH_RE,
  buildPrivateSupportAttachmentRef,
  buildPublicBrokerMediaUrl,
  formatBytesLimitLabel,
  isSafeStorageFileName,
  isValidStorageResourceId,
  normalizeUploadMimeType,
  sanitizeDisplayFileName,
  type UploadAssetCategory
} from './storageSecurity';
import type { RateLimitRuleConfig } from './rateLimiter';

export const MAX_SERVER_STORAGE_UPLOAD_BYTES = 5 * 1024 * 1024; // 5MB hard ceiling (Cloudflare Free Worker & D1)

export const DEFAULT_STORAGE_UPLOAD_LIMITS: RateLimitRuleConfig = {
  uidWindowMax: 20,
  uidWindowMs: 5 * 60 * 1000, // 20 uploads / 5 minutes per UID
  uidDailyMax: 100, // 100 uploads / 24h per UID
  uidDailyMs: 24 * 60 * 60 * 1000,
  ipWindowMax: 40,
  ipWindowMs: 5 * 60 * 1000,
  ipDailyMax: 200,
  ipDailyMs: 24 * 60 * 60 * 1000,
  maxConcurrentPerUid: 2,
  maxConcurrentPerIp: 6
};

export const DEFAULT_STORAGE_DOWNLOAD_LIMITS: RateLimitRuleConfig = {
  uidWindowMax: 60,
  uidWindowMs: 5 * 60 * 1000,
  uidDailyMax: 400,
  uidDailyMs: 24 * 60 * 60 * 1000,
  ipWindowMax: 120,
  ipWindowMs: 5 * 60 * 1000,
  ipDailyMax: 800,
  ipDailyMs: 24 * 60 * 60 * 1000,
  maxConcurrentPerUid: 4,
  maxConcurrentPerIp: 12
};

export const DEFAULT_STORAGE_PUBLIC_READ_LIMITS: RateLimitRuleConfig = {
  uidWindowMax: 300,
  uidWindowMs: 5 * 60 * 1000,
  uidDailyMax: 3000,
  uidDailyMs: 24 * 60 * 60 * 1000,
  ipWindowMax: 300,
  ipWindowMs: 5 * 60 * 1000,
  ipDailyMax: 3000,
  ipDailyMs: 24 * 60 * 60 * 1000,
  maxConcurrentPerUid: 20,
  maxConcurrentPerIp: 20
};

export const DEFAULT_STORAGE_DELETE_LIMITS: RateLimitRuleConfig = {
  uidWindowMax: 30,
  uidWindowMs: 5 * 60 * 1000,
  uidDailyMax: 150,
  uidDailyMs: 24 * 60 * 60 * 1000,
  ipWindowMax: 60,
  ipWindowMs: 5 * 60 * 1000,
  ipDailyMax: 300,
  ipDailyMs: 24 * 60 * 60 * 1000,
  maxConcurrentPerUid: 2,
  maxConcurrentPerIp: 6
};

const VALID_UPLOAD_CATEGORIES = new Set<UploadAssetCategory>(['avatar', 'banner', 'venue', 'booking', 'support']);

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf'
};

export interface StorageBrokerRuntimeConfig {
  projectId?: string;
  databaseId?: string;
  firebaseApiKey?: string;
  storageAdapter?: StorageBackendAdapter | null;
  fetchImpl?: typeof fetch;
  jwksOverride?: VerifyFirebaseTokenOptions['jwksOverride'];
  checkLiveAccountStatus?: boolean;
  nowMs?: number;
  userQuotaBytes?: number;
  userMaxObjects?: number;
  globalSoftCapBytes?: number;
}

export interface StorageUploadRequestInput extends StorageBrokerRuntimeConfig {
  authHeader: string | null | undefined;
  category: string | null | undefined;
  targetId?: string | null | undefined;
  fileName?: string | null | undefined;
  contentType: string | null | undefined;
  bytes: Uint8Array;
  deferReplace?: boolean;
}

export interface StoragePublicReadRequestInput {
  storagePath: string | null | undefined;
  storageAdapter?: StorageBackendAdapter | null;
}

export interface StorageDownloadRequestInput extends StorageBrokerRuntimeConfig {
  authHeader: string | null | undefined;
  storagePath: string | null | undefined;
}

export interface StorageDeleteRequestInput extends StorageBrokerRuntimeConfig {
  authHeader: string | null | undefined;
  storagePath: string | null | undefined;
}

export interface StorageJsonResult {
  status: number;
  body: Record<string, any>;
}

export type StorageDownloadResult =
  | {
      ok: true;
      status: 200;
      bytes: Uint8Array;
      contentType: string;
      fileName: string;
      headers: Record<string, string>;
    }
  | {
      ok: false;
      status: number;
      body: Record<string, any>;
    };

export type ParsedStorageObjectPath =
  | { prefix: 'users'; ownerId: string; fileName: string; normalizedPath: string }
  | { prefix: 'venues'; venueId: string; fileName: string; normalizedPath: string }
  | { prefix: 'bookings'; ownerId: string; fileName: string; normalizedPath: string }
  | { prefix: 'supportAttachments'; ownerId: string; fileName: string; normalizedPath: string };

/**
 * Strictly parses and validates a Storage object path against La3ib's 4 controlled prefixes.
 * Rejects path traversal, percent-encoding tricks, backslashes, leading slashes, and unknown prefixes.
 */
export function parseControlledStoragePath(rawPath: unknown): ParsedStorageObjectPath | null {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    trimmed.length > 320 ||
    trimmed.startsWith('/') ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.includes('%') ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return null;
  }

  let match = USER_STORAGE_PATH_RE.exec(trimmed);
  if (match && isValidStorageResourceId(match[1]) && isSafeStorageFileName(match[2])) {
    return { prefix: 'users', ownerId: match[1], fileName: match[2], normalizedPath: trimmed };
  }

  match = VENUE_STORAGE_PATH_RE.exec(trimmed);
  if (match && isValidStorageResourceId(match[1]) && isSafeStorageFileName(match[2])) {
    return { prefix: 'venues', venueId: match[1], fileName: match[2], normalizedPath: trimmed };
  }

  match = BOOKING_STORAGE_PATH_RE.exec(trimmed);
  if (match && isValidStorageResourceId(match[1]) && isSafeStorageFileName(match[2])) {
    return { prefix: 'bookings', ownerId: match[1], fileName: match[2], normalizedPath: trimmed };
  }

  match = SUPPORT_ATTACHMENT_STORAGE_PATH_RE.exec(trimmed);
  if (match && isValidStorageResourceId(match[1]) && isSafeStorageFileName(match[2])) {
    return { prefix: 'supportAttachments', ownerId: match[1], fileName: match[2], normalizedPath: trimmed };
  }

  return null;
}

function generateCryptoHexToken(byteLen = 8): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Generates a strictly server-controlled Storage object path for the given upload category.
 * File extension is ALWAYS derived from the verified MIME type (never from client fileName).
 */
export function buildServerControlledUploadPath(params: {
  category: UploadAssetCategory;
  uid: string;
  targetId: string;
  normalizedMime: string;
  nowMs?: number;
}): string {
  const ext = MIME_TO_EXT[params.normalizedMime];
  if (!ext) {
    throw new Error('Unsupported content type.');
  }
  const nowMs = params.nowMs ?? Date.now();
  const rand = generateCryptoHexToken(6);

  switch (params.category) {
    case 'avatar':
      return `users/${params.uid}/avatar_${nowMs}_${rand}.${ext}`;
    case 'banner':
      return `users/${params.uid}/banner_${nowMs}_${rand}.${ext}`;
    case 'venue':
      return `venues/${params.targetId}/photo_${nowMs}_${rand}.${ext}`;
    case 'booking':
      return `bookings/${params.uid}/booking_${nowMs}_${rand}.${ext}`;
    case 'support':
      return `supportAttachments/${params.uid}/att_${nowMs}_${rand}.${ext}`;
  }
}

function categoryToPrefix(category: UploadAssetCategory): StorageObjectPrefix {
  switch (category) {
    case 'avatar':
    case 'banner':
      return 'users';
    case 'venue':
      return 'venues';
    case 'booking':
      return 'bookings';
    case 'support':
      return 'supportAttachments';
  }
}

/**
 * Reads a bounded binary request body from a Fetch `Request`, aborting early if Content-Length
 * or streamed bytes exceed `maxBytes` (protects Workers free-tier 128MB RAM against floods).
 */
export async function readBoundedBinaryBody(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: 400 | 413; code: string; error: string }> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return {
        ok: false,
        status: 413,
        code: 'FILE_TOO_LARGE',
        error: `Uploaded file exceeds the maximum allowed size (${formatBytesLimitLabel(maxBytes)}).`
      };
    }
  }

  if (!request.body) {
    return { ok: false, status: 400, code: 'EMPTY_FILE', error: 'Uploaded file is empty.' };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          status: 413,
          code: 'FILE_TOO_LARGE',
          error: `Uploaded file exceeds the maximum allowed size (${formatBytesLimitLabel(maxBytes)}).`
        };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, code: 'BODY_READ_ERROR', error: 'Could not read uploaded file body.' };
  }

  if (total <= 0) {
    return { ok: false, status: 400, code: 'EMPTY_FILE', error: 'Uploaded file is empty.' };
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

function validateNamedDatabaseConfig(databaseId: string): StorageJsonResult | null {
  if (!databaseId || databaseId === '(default)') {
    return {
      status: 503,
      body: {
        success: false,
        code: 'INVALID_DATABASE_CONFIG',
        error: 'Storage authorization requires La3ib named Firestore database configuration.'
      }
    };
  }
  return null;
}

function storageBackendUnconfiguredResponse(): StorageJsonResult {
  return {
    status: 503,
    body: {
      success: false,
      code: 'STORAGE_BACKEND_UNCONFIGURED',
      error:
        'Storage database binding (STORAGE_D1) is not configured on the server. Bind a Cloudflare D1 database named STORAGE_D1.'
    }
  };
}

/**
 * Resolves authoritative admin status for a verified Firebase Auth user against La3ib's named Firestore DB.
 * Requires verified email, non-deleted account lifecycle, and active non-revoked `/admins/{uid}` doc.
 * Uses the caller's own Firebase ID token — zero GCP IAM or service-account credentials required.
 */
async function resolveVerifiedActiveAdmin(params: {
  uid: string;
  emailVerified: boolean;
  bearerToken: string;
  projectId: string;
  databaseId: string;
  fetchImpl: typeof fetch;
}): Promise<
  | { isAdmin: true }
  | { isAdmin: false; unavailable?: boolean; statusCode?: 403 | 503; code?: string; error?: string }
> {
  if (!params.emailVerified) {
    return { isAdmin: false };
  }

  const adminRes = await verifyAdminInFirestoreRest({
    uid: params.uid,
    bearerToken: params.bearerToken,
    projectId: params.projectId,
    databaseId: params.databaseId,
    fetchImpl: params.fetchImpl
  });

  if (adminRes.isAdmin) {
    const lifecycle = await checkAccountLifecycleViaFirestoreRest({
      uid: params.uid,
      bearerToken: params.bearerToken,
      projectId: params.projectId,
      databaseId: params.databaseId,
      fetchImpl: params.fetchImpl
    });
    if (!lifecycle.active) {
      return {
        isAdmin: false,
        statusCode: lifecycle.statusCode,
        code: lifecycle.code,
        error: lifecycle.error
      };
    }
    return { isAdmin: true };
  }

  if (adminRes.code === 'ADMIN_CHECK_UNAVAILABLE') {
    return {
      isAdmin: false,
      unavailable: true,
      statusCode: 503,
      code: adminRes.code,
      error: adminRes.error
    };
  }

  return { isAdmin: false };
}

/**
 * 1. SERVER-BROKERED UPLOAD (`POST /api/storage/upload`)
 *
 * Enforces:
 * - Cryptographic Firebase ID token verification (+ live disabled/revoked check when FIREBASE_API_KEY is set).
 * - Named Firestore database real-time authorization (using caller's own token; zero GCP IAM):
 *   - `avatar` / `banner`: owner only (non-deleted, non-banned/suspended) OR verified active admin.
 *   - `venue`: verified active admin ONLY (`email_verified == true` + active `/admins/{uid}`).
 *   - `booking`: owner only (non-deleted, non-banned/suspended, hosting-eligible `canOrganize != false`) OR verified active admin.
 *   - `support`: owner only (non-deleted — preserves Task 4 banned-user appeal uploads!) OR verified active admin.
 * - Strict MIME allowlist, free-tier category byte limits, and actual binary magic-byte inspection.
 * - Per-user storage quota (20MB / 40 files; admins 150MB / 500 files) + global 450MB D1 soft cap.
 * - Atomic chunked persistence in Cloudflare D1 (`STORAGE_D1`) and automatic cleanup of replaced avatars/banners.
 * - Public display URL (`/api/storage/public/...`) ONLY for `avatar`/`banner`/`venue`.
 * - Private booking confirmations NEVER return a URL; private support attachments return `/api/storage/download?path=...`.
 */
export async function handleStorageUpload(input: StorageUploadRequestInput): Promise<StorageJsonResult> {
  const projectId = (input.projectId || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const databaseId = (input.databaseId || DEFAULT_FIRESTORE_DATABASE_ID).trim();
  const fetchImpl = input.fetchImpl || fetch;
  const nowMs = input.nowMs ?? Date.now();

  const dbConfigErr = validateNamedDatabaseConfig(databaseId);
  if (dbConfigErr) return dbConfigErr;

  // Step 1: Verify Firebase ID token
  const auth = await requireAuthenticatedUser(input.authHeader, {
    projectId,
    firebaseApiKey: input.firebaseApiKey,
    fetchImpl,
    jwksOverride: input.jwksOverride,
    checkLiveAccountStatus: input.checkLiveAccountStatus ?? Boolean(input.firebaseApiKey)
  });
  if (!auth.ok) {
    return {
      status: auth.statusCode,
      body: { success: false, code: auth.code, error: auth.error }
    };
  }

  // Step 2: Validate category & targetId
  const rawCategory = (input.category || '').trim().toLowerCase() as UploadAssetCategory;
  if (!VALID_UPLOAD_CATEGORIES.has(rawCategory)) {
    return {
      status: 400,
      body: {
        success: false,
        code: 'INVALID_UPLOAD_CATEGORY',
        error: 'Upload category must be one of: avatar, banner, venue, booking, support.'
      }
    };
  }

  const rawTargetId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  let resolvedTargetId = auth.user.uid;
  if (rawCategory === 'venue') {
    if (!isValidStorageResourceId(rawTargetId)) {
      return {
        status: 400,
        body: { success: false, code: 'INVALID_VENUE_ID', error: 'A valid venue identifier is required.' }
      };
    }
    resolvedTargetId = rawTargetId;
  } else if (rawTargetId && rawTargetId !== auth.user.uid) {
    return {
      status: 403,
      body: {
        success: false,
        code: 'CROSS_USER_UPLOAD_DENIED',
        error: 'Unauthorized: You can only upload files under your own account.'
      }
    };
  }

  // Step 3: Validate MIME allowlist, free-tier category byte cap, and actual binary magic bytes BEFORE DB writes
  const normalizedMime = normalizeUploadMimeType(input.contentType || '');
  const allowedMimes = rawCategory === 'booking' ? ALLOWED_BOOKING_DOCUMENT_MIMES : ALLOWED_RASTER_IMAGE_MIMES;
  if (!normalizedMime || !allowedMimes.has(normalizedMime)) {
    return {
      status: 400,
      body: {
        success: false,
        code: 'UNSUPPORTED_CONTENT_TYPE',
        error:
          rawCategory === 'booking'
            ? 'Unsupported file format. Only JPEG, PNG, WebP images and PDF documents are allowed.'
            : 'Invalid file type. Only JPEG, PNG, and WebP images are supported.'
      }
    };
  }

  if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength <= 0) {
    return {
      status: 400,
      body: { success: false, code: 'EMPTY_FILE', error: 'Uploaded file is empty.' }
    };
  }

  const maxAllowedBytes = UPLOAD_LIMITS_BYTES[rawCategory].maxStoredBytes;
  if (input.bytes.byteLength > maxAllowedBytes) {
    return {
      status: 413,
      body: {
        success: false,
        code: 'FILE_TOO_LARGE',
        error: `File size exceeds the ${formatBytesLimitLabel(maxAllowedBytes)} limit.`
      }
    };
  }

  const magicValid = verifyBookingFileMagicBytes(
    input.bytes.subarray(0, 16),
    normalizedMime as 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf'
  );
  if (!magicValid) {
    return {
      status: 400,
      body: {
        success: false,
        code: 'INVALID_FILE_SIGNATURE',
        error: 'Uploaded file binary signature does not match the declared content type.'
      }
    };
  }

  // Step 4: Real-time named-Firestore-database authorization
  const adminStatus = await resolveVerifiedActiveAdmin({
    uid: auth.user.uid,
    emailVerified: auth.user.emailVerified,
    bearerToken: auth.token,
    projectId,
    databaseId,
    fetchImpl
  });

  if (!adminStatus.isAdmin && adminStatus.unavailable) {
    return {
      status: 503,
      body: { success: false, code: adminStatus.code || 'ADMIN_CHECK_UNAVAILABLE', error: adminStatus.error }
    };
  }
  if (!adminStatus.isAdmin && adminStatus.code === 'ACCOUNT_DELETED') {
    return {
      status: adminStatus.statusCode || 403,
      body: { success: false, code: adminStatus.code, error: adminStatus.error }
    };
  }

  if (rawCategory === 'venue') {
    if (!adminStatus.isAdmin) {
      return {
        status: 403,
        body: {
          success: false,
          code: auth.user.emailVerified ? 'ADMIN_REQUIRED' : 'EMAIL_NOT_VERIFIED',
          error: 'Unauthorized: Verified administrator privileges are required to upload venue photos.'
        }
      };
    }
  } else if (!adminStatus.isAdmin) {
    const lifecycle = await checkAccountLifecycleViaFirestoreRest({
      uid: auth.user.uid,
      bearerToken: auth.token,
      projectId,
      databaseId,
      fetchImpl
    });
    if (!lifecycle.active) {
      return {
        status: lifecycle.statusCode,
        body: { success: false, code: lifecycle.code, error: lifecycle.error }
      };
    }

    // `support` intentionally permits banned/suspended (non-deleted) users for Task 4 appeals.
    // `avatar`, `banner`, and `booking` enforce ban/suspension; `booking` also enforces hosting eligibility.
    if (rawCategory === 'avatar' || rawCategory === 'banner' || rawCategory === 'booking') {
      const moderation = await checkUserModerationViaFirestoreRest({
        uid: auth.user.uid,
        idToken: auth.token,
        requireHostingPrivilege: rawCategory === 'booking',
        projectId,
        databaseId,
        fetchImpl,
        nowMs
      });
      if (!moderation.allowed) {
        return {
          status: moderation.statusCode || 403,
          body: {
            success: false,
            code: moderation.code || 'USER_RESTRICTED',
            error: moderation.error || 'Your account is restricted from uploading this file.'
          }
        };
      }
    }
  }

  // Step 5: Fail closed if Cloudflare D1 storage adapter is not configured
  const storageAdapter = input.storageAdapter;
  if (!storageAdapter) {
    return storageBackendUnconfiguredResponse();
  }

  // Step 6: Enforce per-user and global free-tier D1 storage quotas BEFORE writing
  const quotaOwnerId = rawCategory === 'venue' ? auth.user.uid : resolvedTargetId;
  const userQuotaBytes =
    input.userQuotaBytes ?? (adminStatus.isAdmin ? ADMIN_STORAGE_QUOTA_BYTES : PER_USER_STORAGE_QUOTA_BYTES);
  const userMaxObjects =
    input.userMaxObjects ?? (adminStatus.isAdmin ? ADMIN_MAX_OBJECTS : PER_USER_MAX_OBJECTS);
  const globalSoftCapBytes = input.globalSoftCapBytes ?? D1_FREE_TIER_SOFT_CAP_BYTES;

  const isReplaceableCategory = rawCategory === 'avatar' || rawCategory === 'banner';

  try {
    const [usage, totalDbBytes, existingReplaceablePaths] = await Promise.all([
      storageAdapter.getUsageByOwner(quotaOwnerId),
      storageAdapter.getTotalDatabaseBytes(),
      isReplaceableCategory
        ? storageAdapter.listOwnerCategoryPaths(auth.user.uid, rawCategory)
        : Promise.resolve<string[]>([])
    ]);

    // When replacing an avatar or banner (not deferred), existing objects in that category will be pruned
    const willPruneCount =
      isReplaceableCategory && !input.deferReplace ? existingReplaceablePaths.length : 0;
    const projectedObjectCount = Math.max(0, usage.objectCount - willPruneCount) + 1;

    if (projectedObjectCount > userMaxObjects) {
      return {
        status: 413,
        body: {
          success: false,
          code: 'STORAGE_QUOTA_EXCEEDED',
          error: `You have reached the maximum stored file limit (${userMaxObjects} files). Please delete older files first.`
        }
      };
    }

    if (usage.totalBytes + input.bytes.byteLength > userQuotaBytes) {
      return {
        status: 413,
        body: {
          success: false,
          code: 'STORAGE_QUOTA_EXCEEDED',
          error: `Account storage quota exceeded (${formatBytesLimitLabel(userQuotaBytes)} limit). Please remove older files before uploading.`
        }
      };
    }

    if (totalDbBytes + input.bytes.byteLength > globalSoftCapBytes) {
      return {
        status: 507,
        body: {
          success: false,
          code: 'STORAGE_CAPACITY_LIMIT',
          error: 'Storage capacity limit reached. Please contact support or try again later.'
        }
      };
    }

    // Step 7: Persist object + chunks atomically in Cloudflare D1
    const storagePath = buildServerControlledUploadPath({
      category: rawCategory,
      uid: auth.user.uid,
      targetId: resolvedTargetId,
      normalizedMime,
      nowMs
    });

    const safeDisplayName = sanitizeDisplayFileName(
      input.fileName,
      rawCategory === 'booking' ? 'booking_confirmation' : 'attachment'
    );
    const isPublicDisplayAsset = rawCategory === 'avatar' || rawCategory === 'banner' || rawCategory === 'venue';

    await storageAdapter.putObject(
      {
        path: storagePath,
        prefix: categoryToPrefix(rawCategory),
        category: rawCategory,
        ownerId: rawCategory === 'venue' ? resolvedTargetId : auth.user.uid,
        contentType: normalizedMime,
        fileName: safeDisplayName,
        sizeBytes: input.bytes.byteLength,
        isPrivate: !isPublicDisplayAsset,
        uploadedBy: auth.user.uid,
        createdAt: new Date(nowMs).toISOString()
      },
      input.bytes
    );

    // Step 8: Automatic cleanup of replaced avatars & banners (best-effort AFTER new write succeeds)
    let replacedCount = 0;
    if (isReplaceableCategory && existingReplaceablePaths.length > 0) {
      // If deferReplace is true (e.g., banner upload awaiting Firestore updateDoc for atomic rollback),
      // keep ONLY the newest 1 previous object and prune any older stale copies immediately.
      const pathsToPrune = input.deferReplace
        ? existingReplaceablePaths.slice(1)
        : existingReplaceablePaths;
      for (const stalePath of pathsToPrune) {
        if (stalePath === storagePath) continue;
        try {
          const removed = await storageAdapter.deleteObject(stalePath);
          if (removed) replacedCount += 1;
        } catch {
          // Non-fatal: new object is already persisted safely
        }
      }
    }

    if (isPublicDisplayAsset) {
      const downloadUrl = buildPublicBrokerMediaUrl(storagePath);
      return {
        status: 200,
        body: {
          success: true,
          category: rawCategory,
          storagePath,
          downloadUrl,
          contentType: normalizedMime,
          sizeBytes: input.bytes.byteLength,
          isPrivate: false,
          replacedCount
        }
      };
    }

    if (rawCategory === 'booking') {
      // SEC-05: Booking confirmations NEVER return a downloadUrl or attachmentUrl!
      return {
        status: 200,
        body: {
          success: true,
          category: 'booking',
          storagePath,
          fileName: safeDisplayName,
          mimeType: normalizedMime,
          contentType: normalizedMime,
          sizeBytes: input.bytes.byteLength,
          isPrivate: true
        }
      };
    }

    // `support`: Canonical authenticated download ref (ZERO public URL; strictly served via /api/storage/download)
    const attachmentUrl = buildPrivateSupportAttachmentRef(storagePath);
    return {
      status: 200,
      body: {
        success: true,
        category: 'support',
        storagePath,
        attachmentUrl,
        fileName: safeDisplayName,
        contentType: normalizedMime,
        sizeBytes: input.bytes.byteLength,
        isPrivate: true
      }
    };
  } catch (err: any) {
    const rawMsg = typeof err?.message === 'string' ? err.message : 'Unknown storage adapter error';
    const isMissingSchema = /no such table:\s*storage_(objects|chunks)/i.test(rawMsg);
    console.error('[Storage Broker] Storage upload write failed:', {
      category: rawCategory,
      targetId: resolvedTargetId,
      adapterKind: storageAdapter.kind,
      code: isMissingSchema ? 'STORAGE_SCHEMA_MISSING' : 'STORAGE_UPLOAD_FAILED',
      error: rawMsg
    });
    return {
      status: 502,
      body: {
        success: false,
        code: isMissingSchema ? 'STORAGE_SCHEMA_MISSING' : 'STORAGE_UPLOAD_FAILED',
        error: isMissingSchema
          ? 'Storage database schema is not initialized. Run d1-storage-schema.sql on STORAGE_D1 and try again.'
          : 'Could not save file to storage right now. Please try again.'
      }
    };
  }
}

/**
 * 2. PUBLIC DISPLAY MEDIA READ (`GET /api/storage/public/{prefix}/{ownerId}/{fileName}`)
 *
 * Exclusively serves PUBLIC display images (`users/*` avatars/banners and `venues/*` photos):
 * - Strictly REJECTS `bookings/*`, `supportAttachments/*`, or any record with `isPrivate === true` (HTTP 403).
 * - Re-validates stored MIME allowlist & binary magic bytes before serving.
 * - Emits immutable edge-caching headers (`Cache-Control: public, max-age=31536000, immutable`)
 *   and `X-Content-Type-Options: nosniff` + sandbox CSP.
 */
export async function handleStoragePublicRead(
  input: StoragePublicReadRequestInput
): Promise<StorageDownloadResult> {
  const parsed = parseControlledStoragePath(input.storagePath);
  if (!parsed) {
    return {
      ok: false,
      status: 400,
      body: {
        success: false,
        code: 'INVALID_STORAGE_PATH',
        error: 'Invalid public media path.'
      }
    };
  }

  if (parsed.prefix !== 'users' && parsed.prefix !== 'venues') {
    return {
      ok: false,
      status: 403,
      body: {
        success: false,
        code: 'PUBLIC_ACCESS_DENIED',
        error: 'Private booking confirmations and support attachments cannot be accessed publicly.'
      }
    };
  }

  if (!input.storageAdapter) {
    const err = storageBackendUnconfiguredResponse();
    return { ok: false, status: err.status, body: err.body };
  }

  try {
    const obj = await input.storageAdapter.getObject(parsed.normalizedPath);
    if (!obj) {
      return {
        ok: false,
        status: 404,
        body: { success: false, code: 'OBJECT_NOT_FOUND', error: 'Requested image was not found.' }
      };
    }

    // Defense-in-depth: never serve any object marked private through the public endpoint
    if (obj.meta.isPrivate || (obj.meta.prefix !== 'users' && obj.meta.prefix !== 'venues')) {
      return {
        ok: false,
        status: 403,
        body: {
          success: false,
          code: 'PUBLIC_ACCESS_DENIED',
          error: 'Private files cannot be served from the public media endpoint.'
        }
      };
    }

    const normalizedMime = normalizeUploadMimeType(obj.meta.contentType);
    if (
      !ALLOWED_RASTER_IMAGE_MIMES.has(normalizedMime) ||
      !verifyBookingFileMagicBytes(
        obj.bytes.subarray(0, 16),
        normalizedMime as 'image/jpeg' | 'image/png' | 'image/webp'
      )
    ) {
      return {
        ok: false,
        status: 415,
        body: {
          success: false,
          code: 'INVALID_STORED_MEDIA',
          error: 'Stored media failed integrity verification.'
        }
      };
    }

    const safeFileName = sanitizeDisplayFileName(parsed.fileName, 'image');
    return {
      ok: true,
      status: 200,
      bytes: obj.bytes,
      contentType: normalizedMime,
      fileName: safeFileName,
      headers: {
        'Content-Type': normalizedMime,
        'Content-Length': String(obj.bytes.byteLength),
        'Content-Disposition': `inline; filename="${safeFileName}"`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'public, max-age=31536000, immutable'
      }
    };
  } catch (err: any) {
    console.error('[Storage Broker] Public storage read failed:', {
      path: parsed.normalizedPath,
      adapterKind: input.storageAdapter.kind,
      error: typeof err?.message === 'string' ? err.message : 'Unknown storage read error'
    });
    return {
      ok: false,
      status: 502,
      body: {
        success: false,
        code: 'STORAGE_READ_FAILED',
        error: 'Unable to retrieve the requested image right now.'
      }
    };
  }
}

/**
 * 3. SERVER-BROKERED PRIVATE DOWNLOAD (`GET /api/storage/download?path=...`)
 *
 * Exclusively serves private `/bookings/{userId}/{fileName}` and `/supportAttachments/{userId}/{fileName}`:
 * - Requires verified Firebase ID token.
 * - Strictly allows ONLY:
 *   - Verified active administrator (`email_verified == true` + active `/admins/{uid}` + non-deleted), OR
 *   - Non-deleted owner (`callerUid === ownerId` and `/accountLifecycle/{uid}` not deleted/pending).
 * - Serves binary bytes from Cloudflare D1 with `Cache-Control: private, no-store, max-age=0`
 *   and `X-Content-Type-Options: nosniff` + sandbox CSP.
 */
export async function handleStorageDownload(input: StorageDownloadRequestInput): Promise<StorageDownloadResult> {
  const projectId = (input.projectId || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const databaseId = (input.databaseId || DEFAULT_FIRESTORE_DATABASE_ID).trim();
  const fetchImpl = input.fetchImpl || fetch;

  const dbConfigErr = validateNamedDatabaseConfig(databaseId);
  if (dbConfigErr) return { ok: false, status: dbConfigErr.status, body: dbConfigErr.body };

  const auth = await requireAuthenticatedUser(input.authHeader, {
    projectId,
    firebaseApiKey: input.firebaseApiKey,
    fetchImpl,
    jwksOverride: input.jwksOverride,
    checkLiveAccountStatus: input.checkLiveAccountStatus ?? Boolean(input.firebaseApiKey)
  });
  if (!auth.ok) {
    return {
      ok: false,
      status: auth.statusCode,
      body: { success: false, code: auth.code, error: auth.error }
    };
  }

  const parsed = parseControlledStoragePath(input.storagePath);
  if (!parsed || (parsed.prefix !== 'bookings' && parsed.prefix !== 'supportAttachments')) {
    return {
      ok: false,
      status: 400,
      body: {
        success: false,
        code: 'INVALID_STORAGE_PATH',
        error: 'Download path must reference a valid private booking or support attachment object.'
      }
    };
  }

  const isOwner = auth.user.uid === parsed.ownerId;
  const adminStatus = await resolveVerifiedActiveAdmin({
    uid: auth.user.uid,
    emailVerified: auth.user.emailVerified,
    bearerToken: auth.token,
    projectId,
    databaseId,
    fetchImpl
  });

  if (!adminStatus.isAdmin && adminStatus.unavailable) {
    return {
      ok: false,
      status: 503,
      body: { success: false, code: adminStatus.code || 'ADMIN_CHECK_UNAVAILABLE', error: adminStatus.error }
    };
  }

  if (!adminStatus.isAdmin) {
    if (!isOwner) {
      return {
        ok: false,
        status: 403,
        body: {
          success: false,
          code: 'STORAGE_ACCESS_DENIED',
          error: 'Access denied. You do not have permission to view this private file.'
        }
      };
    }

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
        status: lifecycle.statusCode,
        body: { success: false, code: lifecycle.code, error: lifecycle.error }
      };
    }
  }

  if (!input.storageAdapter) {
    const err = storageBackendUnconfiguredResponse();
    return { ok: false, status: err.status, body: err.body };
  }

  try {
    const obj = await input.storageAdapter.getObject(parsed.normalizedPath);
    if (!obj) {
      return {
        ok: false,
        status: 404,
        body: { success: false, code: 'OBJECT_NOT_FOUND', error: 'Requested file was not found.' }
      };
    }

    const allowedSet =
      parsed.prefix === 'bookings' ? ALLOWED_BOOKING_DOCUMENT_MIMES : ALLOWED_RASTER_IMAGE_MIMES;
    const normalizedMime = normalizeUploadMimeType(obj.meta.contentType);
    if (
      !allowedSet.has(normalizedMime) ||
      !verifyBookingFileMagicBytes(
        obj.bytes.subarray(0, 16),
        normalizedMime as 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf'
      )
    ) {
      return {
        ok: false,
        status: 415,
        body: {
          success: false,
          code: 'INVALID_STORED_MEDIA',
          error: 'Stored file failed binary signature verification.'
        }
      };
    }

    const safeFileName = sanitizeDisplayFileName(obj.meta.fileName || parsed.fileName, 'document');
    return {
      ok: true,
      status: 200,
      bytes: obj.bytes,
      contentType: normalizedMime,
      fileName: safeFileName,
      headers: {
        'Content-Type': normalizedMime,
        'Content-Length': String(obj.bytes.byteLength),
        'Content-Disposition': `inline; filename="${safeFileName}"`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, no-store, max-age=0',
        Pragma: 'no-cache'
      }
    };
  } catch (err: any) {
    console.error('[Storage Broker] Private storage download failed:', {
      path: parsed.normalizedPath,
      adapterKind: input.storageAdapter.kind,
      error: typeof err?.message === 'string' ? err.message : 'Unknown storage download error'
    });
    return {
      ok: false,
      status: 502,
      body: {
        success: false,
        code: 'STORAGE_DOWNLOAD_FAILED',
        error: 'Unable to retrieve the requested file right now.'
      }
    };
  }
}

/**
 * 4. SERVER-BROKERED DELETE (`POST /api/storage/delete`)
 *
 * Authorizes strictly against La3ib's named Firestore database:
 * - `venues/*`: verified active administrator ONLY.
 * - `users/*`: verified active admin, OR non-deleted & non-banned owner.
 * - `bookings/*` & `supportAttachments/*`: verified active admin, OR non-deleted owner.
 *
 * Immediately deletes both object metadata and all binary chunks from Cloudflare D1.
 */
export async function handleStorageDelete(input: StorageDeleteRequestInput): Promise<StorageJsonResult> {
  const projectId = (input.projectId || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const databaseId = (input.databaseId || DEFAULT_FIRESTORE_DATABASE_ID).trim();
  const fetchImpl = input.fetchImpl || fetch;
  const nowMs = input.nowMs ?? Date.now();

  const dbConfigErr = validateNamedDatabaseConfig(databaseId);
  if (dbConfigErr) return dbConfigErr;

  const auth = await requireAuthenticatedUser(input.authHeader, {
    projectId,
    firebaseApiKey: input.firebaseApiKey,
    fetchImpl,
    jwksOverride: input.jwksOverride,
    checkLiveAccountStatus: input.checkLiveAccountStatus ?? Boolean(input.firebaseApiKey)
  });
  if (!auth.ok) {
    return {
      status: auth.statusCode,
      body: { success: false, code: auth.code, error: auth.error }
    };
  }

  const parsed = parseControlledStoragePath(input.storagePath);
  if (!parsed) {
    return {
      status: 400,
      body: { success: false, code: 'INVALID_STORAGE_PATH', error: 'Invalid storage object path.' }
    };
  }

  const adminStatus = await resolveVerifiedActiveAdmin({
    uid: auth.user.uid,
    emailVerified: auth.user.emailVerified,
    bearerToken: auth.token,
    projectId,
    databaseId,
    fetchImpl
  });

  if (!adminStatus.isAdmin && adminStatus.unavailable) {
    return {
      status: 503,
      body: { success: false, code: adminStatus.code || 'ADMIN_CHECK_UNAVAILABLE', error: adminStatus.error }
    };
  }

  if (!adminStatus.isAdmin) {
    if (parsed.prefix === 'venues') {
      return {
        status: 403,
        body: {
          success: false,
          code: auth.user.emailVerified ? 'ADMIN_REQUIRED' : 'EMAIL_NOT_VERIFIED',
          error: 'Unauthorized: Verified administrator privileges are required to delete venue photos.'
        }
      };
    }

    if (auth.user.uid !== parsed.ownerId) {
      return {
        status: 403,
        body: {
          success: false,
          code: 'STORAGE_DELETE_DENIED',
          error: 'Unauthorized: You can only delete files belonging to your own account.'
        }
      };
    }

    const lifecycle = await checkAccountLifecycleViaFirestoreRest({
      uid: auth.user.uid,
      bearerToken: auth.token,
      projectId,
      databaseId,
      fetchImpl
    });
    if (!lifecycle.active) {
      return {
        status: lifecycle.statusCode,
        body: { success: false, code: lifecycle.code, error: lifecycle.error }
      };
    }

    if (parsed.prefix === 'users') {
      const moderation = await checkUserModerationViaFirestoreRest({
        uid: auth.user.uid,
        idToken: auth.token,
        requireHostingPrivilege: false,
        projectId,
        databaseId,
        fetchImpl,
        nowMs
      });
      if (!moderation.allowed) {
        return {
          status: moderation.statusCode || 403,
          body: {
            success: false,
            code: moderation.code || 'USER_RESTRICTED',
            error: moderation.error || 'Your account is restricted from modifying profile media.'
          }
        };
      }
    }
  }

  if (!input.storageAdapter) {
    return storageBackendUnconfiguredResponse();
  }

  try {
    const deleted = await input.storageAdapter.deleteObject(parsed.normalizedPath);
    if (!deleted) {
      return {
        status: 200,
        body: { success: true, deleted: false, notFound: true, storagePath: parsed.normalizedPath }
      };
    }

    return {
      status: 200,
      body: { success: true, deleted: true, storagePath: parsed.normalizedPath }
    };
  } catch (err: any) {
    console.error('[Storage Broker] Storage delete failed:', {
      path: parsed.normalizedPath,
      adapterKind: input.storageAdapter.kind,
      error: typeof err?.message === 'string' ? err.message : 'Unknown storage delete error'
    });
    return {
      status: 502,
      body: {
        success: false,
        code: 'STORAGE_DELETE_FAILED',
        error: 'Unable to delete the requested file right now.'
      }
    };
  }
}
