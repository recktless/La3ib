/**
 * Support Ticket & Attachment Security Validation (SEC-15)
 *
 * Shared across frontend support components, `supportService.ts`, and backend notification endpoints.
 * Enforces strict attachment URL/MIME/size/ownership validation and prevents XSS, SVG/HTML data-URI
 * injection, arbitrary external URL smuggling, and cross-user Storage path spoofing.
 */

import type { SupportTicketAttachment, SupportTicketCategory, SupportTicketOrigin, SupportTicketPriority } from '../types';

export const ALLOWED_SUPPORT_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp'
] as const;

export const ALLOWED_SUPPORT_IMAGE_MIMES: ReadonlySet<string> = new Set<string>(
  ALLOWED_SUPPORT_IMAGE_MIME_TYPES
);

export const ALLOWED_SUPPORT_CATEGORIES: readonly SupportTicketCategory[] = [
  'general_question',
  'technical_issue',
  'account_profile',
  'games_players',
  'bookings_payments',
  'community_guidelines',
  'other'
] as const;

export const ALLOWED_SUPPORT_PRIORITIES: readonly SupportTicketPriority[] = [
  'low',
  'normal',
  'high',
  'urgent'
] as const;

export const ALLOWED_SUPPORT_ORIGINS: readonly SupportTicketOrigin[] = [
  'help_and_support',
  'community_guidelines'
] as const;

export const MAX_SUPPORT_ATTACHMENTS = 3;
export const MAX_SUPPORT_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5MB for Storage upload
export const MAX_SUPPORT_DATA_URI_LENGTH = 350_000; // ~250KB raw compressed raster fallback
export const MAX_SUPPORT_ATTACHMENT_NAME_LENGTH = 160;
export const MAX_SUPPORT_SUBJECT_LENGTH = 250;
export const MAX_SUPPORT_DESCRIPTION_LENGTH = 4000;
export const MAX_SUPPORT_MESSAGE_LENGTH = 4000;

export const TRUSTED_SUPPORT_STORAGE_BUCKETS = [
  'influential-odyssey-hggh3.firebasestorage.app',
  'influential-odyssey-hggh3.appspot.com'
] as const;

const VALID_UID_RE = /^[A-Za-z0-9_-]{3,128}$/;
const SAFE_DATA_IMAGE_URI_RE = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_STORAGE_FILE_RE = /^[A-Za-z0-9._-]{1,160}$/;

export interface SupportValidationResult<T> {
  valid: boolean;
  value?: T;
  error?: string;
}

/**
 * Validates that a URL is a trusted private support attachment reference strictly scoped to
 * `supportAttachments/{uid}/{safeFileName}`:
 * 1. Canonical Option A Server-Brokered D1 reference:
 *    `/api/storage/download?path=supportAttachments%2F{uid}%2F{safeFileName}`
 *    (or `https://(www.)?la3ibkw.com/api/storage/download?path=...`)
 * 2. Legacy Firebase Storage URL scoped to La3ib's project bucket.
 *
 * When `expectedUploaderUid` is provided, rejects URLs pointing to another user's folder.
 */
export function isTrustedSupportStorageUrl(url: string, expectedUploaderUid?: string): boolean {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return false;
  if (/[\s\u0000-\u001f]/.test(url)) return false;

  const validateSupportObjectPath = (decodedObjectPath: string): boolean => {
    if (!decodedObjectPath || decodedObjectPath.includes('..') || decodedObjectPath.includes('\\') || decodedObjectPath.includes('%')) {
      return false;
    }
    const segments = decodedObjectPath.split('/');
    if (segments.length !== 3 || segments[0] !== 'supportAttachments') {
      return false;
    }
    const [, pathUid, fileName] = segments;
    if (!VALID_UID_RE.test(pathUid) || !SAFE_STORAGE_FILE_RE.test(fileName)) {
      return false;
    }
    if (expectedUploaderUid && pathUid !== expectedUploaderUid) {
      return false;
    }
    return true;
  };

  // 1. Canonical same-origin private broker download reference
  if (url.startsWith('/api/storage/download?')) {
    if (/%2e/i.test(url) || url.includes('..') || /%25/i.test(url)) return false;
    let parsed: URL;
    try {
      parsed = new URL(url, 'https://la3ibkw.com');
    } catch {
      return false;
    }
    if (parsed.pathname !== '/api/storage/download' || parsed.hash) return false;
    const rawPath = parsed.searchParams.get('path');
    if (!rawPath) return false;
    return validateSupportObjectPath(rawPath);
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();

  // 2. Absolute La3ib production origin private broker reference
  if ((host === 'la3ibkw.com' || host === 'www.la3ibkw.com') && parsed.pathname === '/api/storage/download') {
    if (/%2e/i.test(parsed.search) || parsed.search.includes('..') || /%25/i.test(parsed.search)) return false;
    const rawPath = parsed.searchParams.get('path');
    if (!rawPath) return false;
    return validateSupportObjectPath(rawPath);
  }

  // 3. Legacy Firebase Storage URL scoped to La3ib's project bucket
  if (host !== 'firebasestorage.googleapis.com') {
    return false;
  }

  const pathMatch = parsed.pathname.match(/^\/v0\/b\/([^/]+)\/o\/(.+)$/);
  if (!pathMatch) return false;

  const bucket = pathMatch[1];
  const rawEncodedObjectPath = pathMatch[2];
  if (!(TRUSTED_SUPPORT_STORAGE_BUCKETS as readonly string[]).includes(bucket)) {
    return false;
  }

  // Must not contain double-encoded traversal or path tricks
  if (/%2e/i.test(rawEncodedObjectPath) || rawEncodedObjectPath.includes('..')) {
    return false;
  }

  let decodedObjectPath: string;
  try {
    decodedObjectPath = decodeURIComponent(rawEncodedObjectPath);
  } catch {
    return false;
  }

  return validateSupportObjectPath(decodedObjectPath);
}

/**
 * Validates that a data URI is strictly a bounded base64 raster image (JPEG, PNG, or WebP).
 * Explicitly rejects SVG (`image/svg+xml`), HTML, JavaScript, and oversized payloads.
 */
export function isSafeSupportImageDataUri(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_SUPPORT_DATA_URI_LENGTH) {
    return false;
  }
  return SAFE_DATA_IMAGE_URI_RE.test(url);
}

/**
 * Defense-in-depth UI rendering guard before putting any attachment URL into `<a href>` or `<img src>`.
 * Blocks `javascript:`, `vbscript:`, `data:image/svg+xml`, `data:text/html`, and arbitrary external URLs.
 */
export function isSafeRenderableAttachmentUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  return isTrustedSupportStorageUrl(trimmed) || isSafeSupportImageDataUri(trimmed);
}

export function isAllowedSupportImageMimeType(mime: unknown): boolean {
  if (typeof mime !== 'string') return false;
  const normalized = mime.trim().toLowerCase();
  return (ALLOWED_SUPPORT_IMAGE_MIME_TYPES as readonly string[]).includes(normalized);
}

export function sanitizeAttachmentFilename(name: string): string {
  const cleaned = String(name || 'attachment.jpg')
    .replace(/[/\\?%*:|"<>]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/\.{2,}/g, '.')
    .trim();
  return (cleaned || 'attachment.jpg').slice(0, MAX_SUPPORT_ATTACHMENT_NAME_LENGTH);
}

export function validateSupportAttachment(
  raw: unknown,
  uploaderUid?: string
): SupportValidationResult<SupportTicketAttachment> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, error: 'Attachment must be a valid object.' };
  }

  const att = raw as Record<string, unknown>;
  const id = typeof att.id === 'string' ? att.id.trim() : '';
  const name = typeof att.name === 'string' ? att.name.trim() : '';
  const url = typeof att.url === 'string' ? att.url.trim() : '';
  const type = typeof att.type === 'string' ? att.type.trim().toLowerCase() : undefined;
  const size = typeof att.size === 'number' ? att.size : undefined;

  if (!id || id.length > 128 || !/^[A-Za-z0-9._-]+$/.test(id)) {
    return { valid: false, error: 'Attachment has an invalid identifier.' };
  }

  if (!name || name.length > MAX_SUPPORT_ATTACHMENT_NAME_LENGTH) {
    return { valid: false, error: 'Attachment filename is missing or too long.' };
  }

  if (type !== undefined && !isAllowedSupportImageMimeType(type)) {
    return {
      valid: false,
      error: `Unsupported attachment type "${type}". Only JPEG, PNG, and WebP images are permitted.`
    };
  }

  if (size !== undefined && (!Number.isFinite(size) || size < 0 || size > MAX_SUPPORT_ATTACHMENT_BYTES)) {
    return { valid: false, error: 'Attachment size exceeds the 5MB limit.' };
  }

  const isStorageUrl = isTrustedSupportStorageUrl(url, uploaderUid);
  const isDataUri = isSafeSupportImageDataUri(url);

  if (!isStorageUrl && !isDataUri) {
    return {
      valid: false,
      error: 'Attachment URL is rejected. Only authorized La3ib Storage image uploads or safe raster image previews are permitted.'
    };
  }

  const sanitized: SupportTicketAttachment = {
    id,
    name: sanitizeAttachmentFilename(name),
    url,
    ...(size !== undefined ? { size: Math.round(size) } : {}),
    ...(type !== undefined ? { type } : {})
  };

  return { valid: true, value: sanitized };
}

export function validateSupportAttachments(
  rawAttachments: unknown,
  uploaderUid?: string
): SupportValidationResult<SupportTicketAttachment[]> {
  if (rawAttachments === undefined || rawAttachments === null) {
    return { valid: true, value: [] };
  }
  if (!Array.isArray(rawAttachments)) {
    return { valid: false, error: 'Attachments must be an array.' };
  }
  if (rawAttachments.length > MAX_SUPPORT_ATTACHMENTS) {
    return {
      valid: false,
      error: `A maximum of ${MAX_SUPPORT_ATTACHMENTS} image attachments is allowed per ticket or message.`
    };
  }

  const sanitized: SupportTicketAttachment[] = [];
  for (const item of rawAttachments) {
    const res = validateSupportAttachment(item, uploaderUid);
    if (!res.valid || !res.value) {
      return { valid: false, error: res.error || 'Invalid attachment.' };
    }
    sanitized.push(res.value);
  }

  return { valid: true, value: sanitized };
}

export function validateSupportTicketCreateFields(input: {
  userId: string;
  userEmail: string;
  category: string;
  priority?: string;
  subject: string;
  description: string;
  origin?: string;
  attachments?: unknown;
}): SupportValidationResult<{
  subject: string;
  description: string;
  userEmail: string;
  attachments: SupportTicketAttachment[];
}> {
  if (!input.userId || !VALID_UID_RE.test(input.userId)) {
    return { valid: false, error: 'Valid authenticated userId is required.' };
  }

  const email = (input.userEmail || '').trim();
  if (!email || email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { valid: false, error: 'A valid contact email address is required.' };
  }

  if (!(ALLOWED_SUPPORT_CATEGORIES as readonly string[]).includes(input.category)) {
    return { valid: false, error: 'Invalid support ticket category.' };
  }

  if (input.priority !== undefined && !(ALLOWED_SUPPORT_PRIORITIES as readonly string[]).includes(input.priority)) {
    return { valid: false, error: 'Invalid support ticket priority.' };
  }

  const origin = input.origin || 'help_and_support';
  if (!(ALLOWED_SUPPORT_ORIGINS as readonly string[]).includes(origin)) {
    return { valid: false, error: 'Invalid support ticket origin.' };
  }

  const subject = (input.subject || '').trim();
  if (!subject || subject.length > MAX_SUPPORT_SUBJECT_LENGTH) {
    return { valid: false, error: `Subject must be between 1 and ${MAX_SUPPORT_SUBJECT_LENGTH} characters.` };
  }

  const description = (input.description || '').trim();
  if (!description || description.length > MAX_SUPPORT_DESCRIPTION_LENGTH) {
    return { valid: false, error: `Description must be between 1 and ${MAX_SUPPORT_DESCRIPTION_LENGTH} characters.` };
  }

  const attCheck = validateSupportAttachments(input.attachments, input.userId);
  if (!attCheck.valid) {
    return { valid: false, error: attCheck.error };
  }

  return {
    valid: true,
    value: {
      subject,
      description,
      userEmail: email,
      attachments: attCheck.value || []
    }
  };
}

export function validateSupportMessageCreateFields(input: {
  senderId: string;
  senderRole: string;
  content: string;
  attachments?: unknown;
}): SupportValidationResult<{
  content: string;
  attachments: SupportTicketAttachment[];
}> {
  if (!input.senderId || !VALID_UID_RE.test(input.senderId)) {
    return { valid: false, error: 'Valid senderId is required.' };
  }
  if (input.senderRole !== 'user' && input.senderRole !== 'support') {
    return { valid: false, error: 'Invalid sender role.' };
  }

  const content = (input.content || '').trim();
  if (!content || content.length > MAX_SUPPORT_MESSAGE_LENGTH) {
    return { valid: false, error: `Message must be between 1 and ${MAX_SUPPORT_MESSAGE_LENGTH} characters.` };
  }

  const attCheck = validateSupportAttachments(input.attachments, input.senderId);
  if (!attCheck.valid) {
    return { valid: false, error: attCheck.error };
  }

  return {
    valid: true,
    value: {
      content,
      attachments: attCheck.value || []
    }
  };
}
