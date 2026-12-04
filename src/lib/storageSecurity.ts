/**
 * Storage & File Upload Security Utilities (SEC-05, SEC-21 & Option A D1 Broker)
 *
 * Centralizes strict MIME allowlists, free-tier D1 file size caps & storage quotas,
 * controlled Storage path builders, path-traversal protection, and safe renderable
 * image URL validation across avatars, banners, venue photos, private booking
 * confirmations, and private support attachments.
 */

import { DEFAULT_GUEST_AVATAR } from '../types';

export type UploadAssetCategory = 'avatar' | 'banner' | 'venue' | 'booking' | 'support';

export const DEFAULT_LA3IB_STORAGE_BUCKET = 'influential-odyssey-hggh3.firebasestorage.app';

export const LA3IB_STORAGE_BUCKETS = [
  'influential-odyssey-hggh3.firebasestorage.app',
  'influential-odyssey-hggh3.appspot.com'
] as const;

export const LA3IB_PUBLIC_MEDIA_HOSTS = new Set<string>([
  'la3ibkw.com',
  'www.la3ibkw.com'
]);

export const ALLOWED_RASTER_IMAGE_MIMES = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/webp'
]);

export const ALLOWED_BOOKING_DOCUMENT_MIMES = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf'
]);

/**
 * Category file size limits tuned for $0 Cloudflare D1 Free Tier (500MB DB, 128MB Worker RAM):
 * - Client compresses avatars (400px JPEG ~20-60KB), banners (1200px JPEG ~80-250KB),
 *   venue photos (1400px JPEG ~100-350KB), and support screenshots (1200px JPEG ~80-300KB).
 * - Booking confirmations support PDFs and images up to 5MB (<= 6 D1 chunks of 900KB).
 */
export const UPLOAD_LIMITS_BYTES: Record<UploadAssetCategory, { maxInputBytes: number; maxStoredBytes: number }> = {
  avatar: {
    maxInputBytes: 10 * 1024 * 1024, // 10MB raw camera image before client resize/compression
    maxStoredBytes: 512 * 1024 // 512KB stored ceiling enforced by server broker
  },
  banner: {
    maxInputBytes: 15 * 1024 * 1024, // 15MB raw camera image before client resize/compression
    maxStoredBytes: 1 * 1024 * 1024 // 1MB stored ceiling enforced by server broker
  },
  venue: {
    maxInputBytes: 10 * 1024 * 1024, // 10MB raw input before client compression
    maxStoredBytes: 1536 * 1024 // 1.5MB stored ceiling enforced by server broker
  },
  booking: {
    maxInputBytes: 5 * 1024 * 1024, // 5MB max for booking PDFs / images
    maxStoredBytes: 5 * 1024 * 1024 // 5MB stored ceiling enforced by server broker
  },
  support: {
    maxInputBytes: 5 * 1024 * 1024, // 5MB raw input before client compression
    maxStoredBytes: 1 * 1024 * 1024 // 1MB stored ceiling enforced by server broker
  }
};

/**
 * Per-user and global free-tier storage quotas enforced server-side before every D1 write.
 */
export const PER_USER_STORAGE_QUOTA_BYTES = 20 * 1024 * 1024; // 20MB per regular user
export const PER_USER_MAX_OBJECTS = 40; // Max 40 stored files per regular user
export const ADMIN_STORAGE_QUOTA_BYTES = 150 * 1024 * 1024; // 150MB for admins managing venue catalog
export const ADMIN_MAX_OBJECTS = 500;
export const D1_FREE_TIER_SOFT_CAP_BYTES = 450 * 1024 * 1024; // 450MB soft cap below 500MB D1 free limit

export const SAFE_RESOURCE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const SAFE_STORAGE_FILENAME_RE = /^[A-Za-z0-9._-]{1,160}$/;
export const BOOKING_STORAGE_PATH_RE = /^bookings\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9._-]{1,160})$/;
export const USER_STORAGE_PATH_RE = /^users\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9._-]{1,160})$/;
export const VENUE_STORAGE_PATH_RE = /^venues\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9._-]{1,160})$/;
export const SUPPORT_ATTACHMENT_STORAGE_PATH_RE =
  /^supportAttachments\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9._-]{1,160})$/;

const PUBLIC_BROKER_PATH_RE = /^\/api\/storage\/public\/(users|venues)\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9._-]{1,160})$/;

const MIME_TO_SAFE_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf'
};

/**
 * Normalizes a browser File.type string. Never infers MIME from filename extensions.
 * Only normalizes legacy alias `image/jpg` -> `image/jpeg`.
 */
export function normalizeUploadMimeType(rawMime: unknown): string {
  if (typeof rawMime !== 'string') return '';
  const cleaned = rawMime.split(';')[0].trim().toLowerCase();
  if (cleaned === 'image/jpg') return 'image/jpeg';
  return cleaned;
}

export function isValidStorageResourceId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_RESOURCE_ID_RE.test(id) && !id.includes('..');
}

export function isSafeStorageFileName(fileName: unknown): fileName is string {
  return (
    typeof fileName === 'string' &&
    SAFE_STORAGE_FILENAME_RE.test(fileName) &&
    !fileName.includes('..') &&
    !fileName.includes('/') &&
    !fileName.includes('\\')
  );
}

export function sanitizeDisplayFileName(rawName: unknown, fallback = 'document'): string {
  if (typeof rawName !== 'string' || !rawName.trim()) return fallback;
  const base = rawName.split(/[\\/]/).pop() || fallback;
  const cleaned = base
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[^A-Za-z0-9._ -]/g, '_')
    .replace(/\.{2,}/g, '.')
    .trim()
    .slice(0, 140);
  return cleaned || fallback;
}

export function formatBytesLimitLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return Number.isInteger(mb) ? `${mb}MB` : `${mb.toFixed(1)}MB`;
  }
  return `${Math.round(bytes / 1024)}KB`;
}

export interface FileUploadValidationResult {
  valid: boolean;
  normalizedMime?: string;
  extension?: string;
  error?: string;
  errorAr?: string;
}

/**
 * Validates an uploaded File strictly using its actual MIME type and byte size.
 * Never trusts filename extensions to bypass MIME checks (e.g. blocks SVG/HTML renamed to .jpg).
 */
export function validateUploadFile(
  file: Pick<File, 'type' | 'size' | 'name'> | null | undefined,
  category: UploadAssetCategory
): FileUploadValidationResult {
  if (!file) {
    return {
      valid: false,
      error: 'No file selected.',
      errorAr: 'لم يتم اختيار أي ملف.'
    };
  }

  const normalizedMime = normalizeUploadMimeType(file.type);
  const allowedSet =
    category === 'booking' ? ALLOWED_BOOKING_DOCUMENT_MIMES : ALLOWED_RASTER_IMAGE_MIMES;

  if (!normalizedMime || !allowedSet.has(normalizedMime)) {
    if (category === 'booking') {
      return {
        valid: false,
        error: 'Unsupported file format. Only JPEG, PNG, WebP images and PDF documents are allowed.',
        errorAr: 'صيغة الملف غير مدعومة. يُسمح فقط بصور JPEG وPNG وWebP ومستندات PDF.'
      };
    }
    return {
      valid: false,
      error: 'Invalid file type. Only JPEG, PNG, and WebP images are supported.',
      errorAr: 'نوع الملف غير صالح. يُسمح فقط بصور JPEG وPNG وWebP.'
    };
  }

  if (typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size <= 0) {
    return {
      valid: false,
      error: 'The selected file is empty or unreadable.',
      errorAr: 'الملف المختار فارغ أو غير قابل للقراءة.'
    };
  }

  const { maxInputBytes } = UPLOAD_LIMITS_BYTES[category];
  if (file.size > maxInputBytes) {
    const limitLabel = formatBytesLimitLabel(maxInputBytes);
    const limitMb = Math.round(maxInputBytes / (1024 * 1024));
    return {
      valid: false,
      error: `File size exceeds the ${limitLabel} limit. Please choose a smaller file.`,
      errorAr: `حجم الملف يتجاوز الحد الأقصى (${limitMb} ميجابايت). يرجى اختيار ملف أصغر.`
    };
  }

  const extension = MIME_TO_SAFE_EXT[normalizedMime];
  if (!extension) {
    return {
      valid: false,
      error: 'Unsupported file content type.',
      errorAr: 'نوع محتوى الملف غير مدعوم.'
    };
  }

  return {
    valid: true,
    normalizedMime,
    extension
  };
}

function randomToken(): string {
  return Math.random().toString(36).slice(2, 10);
}

export function buildAvatarStoragePath(userId: string, nowMs = Date.now()): string {
  if (!isValidStorageResourceId(userId)) {
    throw new Error('Invalid user identifier for avatar upload.');
  }
  return `users/${userId}/avatar_${nowMs}_${randomToken()}.jpg`;
}

export function buildBannerStoragePath(userId: string, nowMs = Date.now()): string {
  if (!isValidStorageResourceId(userId)) {
    throw new Error('Invalid user identifier for banner upload.');
  }
  return `users/${userId}/banner_${nowMs}_${randomToken()}.jpg`;
}

export function buildVenuePhotoStoragePath(
  venueId: string,
  normalizedMime: string,
  nowMs = Date.now()
): string {
  if (!isValidStorageResourceId(venueId)) {
    throw new Error('Invalid venue identifier for photo upload.');
  }
  const ext = MIME_TO_SAFE_EXT[normalizeUploadMimeType(normalizedMime)];
  if (!ext || ext === 'pdf') {
    throw new Error('Invalid image content type for venue photo upload.');
  }
  return `venues/${venueId}/photo_${nowMs}_${randomToken()}.${ext}`;
}

export function buildBookingConfirmationStoragePath(
  userId: string,
  normalizedMime: string,
  nowMs = Date.now()
): string {
  if (!isValidStorageResourceId(userId)) {
    throw new Error('Invalid user identifier for booking confirmation upload.');
  }
  const ext = MIME_TO_SAFE_EXT[normalizeUploadMimeType(normalizedMime)];
  if (!ext) {
    throw new Error('Invalid content type for booking confirmation upload.');
  }
  return `bookings/${userId}/booking_${nowMs}_${randomToken()}.${ext}`;
}

/**
 * Builds the canonical same-origin public display media URL served by Cloudflare Pages Functions.
 * Strictly restricted to `users/*` and `venues/*` (NEVER `bookings/*` or `supportAttachments/*`).
 */
export function buildPublicBrokerMediaUrl(storagePath: string): string {
  const trimmed = storagePath.trim();
  const userMatch = USER_STORAGE_PATH_RE.exec(trimmed);
  if (userMatch && isValidStorageResourceId(userMatch[1]) && isSafeStorageFileName(userMatch[2])) {
    return `/api/storage/public/users/${userMatch[1]}/${userMatch[2]}`;
  }
  const venueMatch = VENUE_STORAGE_PATH_RE.exec(trimmed);
  if (venueMatch && isValidStorageResourceId(venueMatch[1]) && isSafeStorageFileName(venueMatch[2])) {
    return `/api/storage/public/venues/${venueMatch[1]}/${venueMatch[2]}`;
  }
  throw new Error('Only public user avatars/banners and venue photos may receive public media URLs.');
}

/**
 * Builds the canonical authenticated download reference for private support ticket attachments.
 * Requires a verified Firebase ID token via `GET /api/storage/download?path=...`.
 */
export function buildPrivateSupportAttachmentRef(storagePath: string): string {
  if (!isValidSupportAttachmentStoragePath(storagePath)) {
    throw new Error('Invalid private support attachment storage path.');
  }
  return `/api/storage/download?path=${encodeURIComponent(storagePath.trim())}`;
}

/**
 * Validates that a Storage path is strictly under `/bookings/{userId}/{safeFileName}`
 * with no traversal sequences. Optionally enforces ownership against `expectedUserId`.
 */
export function isValidBookingStoragePath(path: unknown, expectedUserId?: string): path is string {
  if (typeof path !== 'string') return false;
  const trimmed = path.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('%')) {
    return false;
  }
  const match = BOOKING_STORAGE_PATH_RE.exec(trimmed);
  if (!match) return false;
  const [, ownerUid, fileName] = match;
  if (!isValidStorageResourceId(ownerUid) || !isSafeStorageFileName(fileName)) return false;
  if (expectedUserId && ownerUid !== expectedUserId) return false;
  return true;
}

/**
 * Validates that a Storage path is strictly under `/supportAttachments/{userId}/{safeFileName}`
 * with no traversal sequences. Optionally enforces ownership against `expectedUserId`.
 */
export function isValidSupportAttachmentStoragePath(path: unknown, expectedUserId?: string): path is string {
  if (typeof path !== 'string') return false;
  const trimmed = path.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('%')) {
    return false;
  }
  const match = SUPPORT_ATTACHMENT_STORAGE_PATH_RE.exec(trimmed);
  if (!match) return false;
  const [, ownerUid, fileName] = match;
  if (!isValidStorageResourceId(ownerUid) || !isSafeStorageFileName(fileName)) return false;
  if (expectedUserId && ownerUid !== expectedUserId) return false;
  return true;
}

function parsePublicBrokerPathname(pathname: string): string | null {
  if (pathname.includes('..') || pathname.includes('\\') || pathname.includes('%')) return null;
  const match = PUBLIC_BROKER_PATH_RE.exec(pathname);
  if (!match) return null;
  const [, prefix, ownerId, fileName] = match;
  if (!isValidStorageResourceId(ownerId) || !isSafeStorageFileName(fileName)) return null;
  return `${prefix}/${ownerId}/${fileName}`;
}

function parsePrivateBrokerDownloadUrl(parsed: URL): string | null {
  if (parsed.pathname !== '/api/storage/download') return null;
  const rawQueryPath = parsed.searchParams.get('path');
  if (!rawQueryPath || rawQueryPath.includes('..') || rawQueryPath.includes('\\') || rawQueryPath.includes('%')) {
    return null;
  }
  if (isValidSupportAttachmentStoragePath(rawQueryPath)) return rawQueryPath;
  if (isValidBookingStoragePath(rawQueryPath)) return rawQueryPath;
  return null;
}

/**
 * Extracts a canonical La3ib storage object path (`users/...`, `venues/...`, `bookings/...`,
 * or `supportAttachments/...`) from either:
 * 1. Same-origin Server-Brokered D1 URLs (`/api/storage/public/...`, `/api/storage/download?path=...`,
 *    or `https://(www.)?la3ibkw.com/api/storage/...`), OR
 * 2. Legacy Firebase Storage download URLs scoped to La3ib's project bucket.
 */
export function extractLa3ibStoragePathFromUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\u0000-\u001f]/.test(trimmed)) return null;

  // 1. Same-origin relative broker paths
  if (trimmed.startsWith('/api/storage/')) {
    try {
      const parsed = new URL(trimmed, 'https://la3ibkw.com');
      const publicPath = parsePublicBrokerPathname(parsed.pathname);
      if (publicPath && !parsed.search && !parsed.hash) return publicPath;
      return parsePrivateBrokerDownloadUrl(parsed);
    } catch {
      return null;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();

    // 2. Absolute La3ib production origin broker URLs
    if (LA3IB_PUBLIC_MEDIA_HOSTS.has(host) && parsed.pathname.startsWith('/api/storage/')) {
      const publicPath = parsePublicBrokerPathname(parsed.pathname);
      if (publicPath && !parsed.search && !parsed.hash) return publicPath;
      return parsePrivateBrokerDownloadUrl(parsed);
    }

    // 3. Legacy Firebase Storage URLs scoped to La3ib's project bucket
    if (host === 'firebasestorage.googleapis.com') {
      const bucketMatch = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(parsed.pathname);
      if (!bucketMatch) return null;
      const [, bucket, encodedPath] = bucketMatch;
      if (!LA3IB_STORAGE_BUCKETS.includes(bucket as any)) return null;
      if (/%2e/i.test(encodedPath) || encodedPath.includes('..')) return null;
      const decoded = decodeURIComponent(encodedPath);
      if (!decoded || decoded.includes('..') || decoded.includes('\\')) return null;
      return decoded;
    }

    return null;
  } catch {
    return null;
  }
}

export function isLa3ibStorageDownloadUrl(
  rawUrl: unknown,
  allowedPrefix?: 'users/' | 'venues/' | 'supportAttachments/'
): boolean {
  const objectPath = extractLa3ibStoragePathFromUrl(rawUrl);
  if (!objectPath) return false;
  if (objectPath.startsWith('bookings/')) {
    // Private booking confirmations must NEVER be rendered or persisted via public download URLs
    return false;
  }
  if (allowedPrefix && !objectPath.startsWith(allowedPrefix)) {
    return false;
  }
  return true;
}

function isTrustedGoogleAvatarUrl(parsed: URL): boolean {
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'lh3.googleusercontent.com' ||
    host === 'lh4.googleusercontent.com' ||
    host === 'lh5.googleusercontent.com' ||
    host === 'lh6.googleusercontent.com' ||
    host.endsWith('.googleusercontent.com')
  );
}

function isTrustedUnsplashUrl(parsed: URL): boolean {
  return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'images.unsplash.com';
}

function isSafeLocalAssetPath(rawUrl: string): boolean {
  return (
    rawUrl.startsWith('/assets/') &&
    !rawUrl.includes('..') &&
    !rawUrl.includes('\\') &&
    /^\/assets\/[A-Za-z0-9/._-]{1,200}$/.test(rawUrl)
  );
}

/**
 * Validates whether a URL is safe to render or persist as a public profile avatar.
 * - Allows La3ib `/api/storage/public/users/*` (relative or `https://la3ibkw.com/...`),
 *   legacy La3ib Firebase Storage `/users/*` URLs, Google OAuth avatar hosts, curated Unsplash
 *   demo images, local `/assets/*`, and the exact built-in `DEFAULT_GUEST_AVATAR`.
 * - Rejects `javascript:`, `vbscript:`, arbitrary `data:` (including base64 raster & arbitrary SVG),
 *   private `/bookings/*` and `/supportAttachments/*` references, and untrusted third-party domains.
 */
export function isSafeProfileImageUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (trimmed === DEFAULT_GUEST_AVATAR) return true;
  if (isSafeLocalAssetPath(trimmed)) return true;
  if (isLa3ibStorageDownloadUrl(trimmed, 'users/')) return true;

  // Reject all non-HTTPS schemes (data:, blob:, javascript:, vbscript:, file:, etc.)
  if (!trimmed.startsWith('https://')) return false;

  try {
    const parsed = new URL(trimmed);
    return isTrustedGoogleAvatarUrl(parsed) || isTrustedUnsplashUrl(parsed);
  } catch {
    return false;
  }
}

/**
 * Validates whether a URL is safe to render or persist as a public profile banner.
 * Strictly blocks base64 `data:` URLs, `javascript:`, private booking URLs, and untrusted hosts.
 */
export function isSafeBannerImageUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (isSafeLocalAssetPath(trimmed)) return true;
  if (isLa3ibStorageDownloadUrl(trimmed, 'users/')) return true;
  if (!trimmed.startsWith('https://')) return false;

  try {
    const parsed = new URL(trimmed);
    return isTrustedUnsplashUrl(parsed);
  } catch {
    return false;
  }
}

/**
 * Validates whether a URL is safe to render or persist as a venue/court photo.
 */
export function isSafeVenueImageUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (isSafeLocalAssetPath(trimmed)) return true;
  if (isLa3ibStorageDownloadUrl(trimmed, 'venues/')) return true;
  if (!trimmed.startsWith('https://')) return false;

  try {
    const parsed = new URL(trimmed);
    return isTrustedUnsplashUrl(parsed);
  } catch {
    return false;
  }
}

/**
 * Validates whether a URL is safe for an ephemeral in-browser private booking preview.
 * Permits ONLY short-lived local `blob:` URLs (from File or authenticated `/api/storage/download`).
 * Rejects permanent download-token URLs, `javascript:`, `data:`, and external URLs.
 */
export function isSafeBookingPreviewUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) return false;
  return trimmed.startsWith('blob:');
}

/**
 * Returns a validated renderable image URL or the provided safe fallback.
 */
export function sanitizeRenderableImageUrl(
  rawUrl: unknown,
  kind: 'avatar' | 'banner' | 'venue',
  fallback = ''
): string {
  if (kind === 'avatar') {
    return isSafeProfileImageUrl(rawUrl) ? String(rawUrl).trim() : fallback || DEFAULT_GUEST_AVATAR;
  }
  if (kind === 'banner') {
    return isSafeBannerImageUrl(rawUrl) ? String(rawUrl).trim() : fallback;
  }
  return isSafeVenueImageUrl(rawUrl) ? String(rawUrl).trim() : fallback;
}

/**
 * Sanitizes an avatar URL before persisting to Firestore documents.
 * firestore.rules rejects `data:` URIs (including DEFAULT_GUEST_AVATAR) on `/users/{uid}`.
 * Returns `''` for empty, DEFAULT_GUEST_AVATAR, `data:`, or unsafe URLs; otherwise returns the trimmed URL.
 */
export function sanitizePersistedAvatarUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === DEFAULT_GUEST_AVATAR || /^data:/i.test(trimmed)) return '';
  return isSafeProfileImageUrl(trimmed) ? trimmed : '';
}
