/**
 * Booking Document Extraction Security, Payload Validation & Gemini Controls (SEC-09)
 *
 * Shared identically by Express (`server.ts`) and Cloudflare Pages Functions (`functions/api/extract-booking.ts`).
 *
 * Security Controls:
 * 1. Bounded payload size coordinated with Task 5 (`storage.rules` 10MB booking cap):
 *    - Max decoded file: 10MB (`10 * 1024 * 1024` bytes)
 *    - Max base64 string: 14,000,000 chars (~10.5MB encoded)
 *    - Max raw JSON request body: 14,500,000 bytes (~13.8MB) — reduced from 20MB/25MB!
 * 2. Strict MIME allowlist (`image/jpeg`, `image/png`, `image/webp`, `application/pdf`).
 * 3. Strict base64 & data-URL validation + magic-byte header verification BEFORE calling Gemini.
 * 4. Explicit anti-SSRF guard rejecting remote URLs (`fileUrl`, `url`, `http://`, `https://`, etc.).
 * 5. Per-UID SHA-256 deduplication cache (prevents accidental double-billing without cross-user leakage).
 * 6. Explicit Gemini request timeout (`AbortController` / timeout race) and ZERO blind cost-multiplying retries.
 * 7. Safe schema sanitization & safe error classification (never leaks API keys, stack traces, or raw provider bodies).
 */

import { GoogleGenAI } from '@google/genai';
import {
  ALLOWED_BOOKING_DOCUMENT_MIMES,
  normalizeUploadMimeType,
  sanitizeDisplayFileName
} from './storageSecurity';

export const BOOKING_EXTRACTION_MODEL = 'gemini-3.8-flash';

export const MAX_BOOKING_DECODED_BYTES = 10 * 1024 * 1024; // 10MB (coordinated with Task 5 storage.rules)
export const MIN_BOOKING_DECODED_BYTES = 16;
export const MAX_BOOKING_BASE64_CHARS = 14_000_000; // Ceiling for 10MB binary in base64 (4/3 * 10MB = 13,981,014)
export const MAX_BOOKING_JSON_BODY_BYTES = 14_500_000; // Bounded JSON envelope (< 14MB, down from 20MB/25MB)

export const DEFAULT_GEMINI_TIMEOUT_MS = 25_000;
export const MIN_GEMINI_TIMEOUT_MS = 5_000;
export const MAX_GEMINI_TIMEOUT_MS = 45_000;

export const EXTRACTION_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes per-UID deduplication window
export const EXTRACTION_CACHE_MAX_ENTRIES = 200;

export const BOOKING_EXTRACTION_SYSTEM_PROMPT = `You are a sports venue booking verification and extraction engine for Kuwait.
Your task is to analyze this court/venue booking confirmation document (which may be in English or Arabic, e.g., from Li3ib, Padel In, Kuwait Youth Centers, or any booking app/email/receipt).

Extract the following details as accurately as possible. DO NOT hallucinate. If a detail is missing or uncertain, return null.

Fields to extract:
- "venueName": (string or null) The name of the sports facility or club (e.g. "Padel In", "Mishref Youth Center Stadium", "Salmiya SC")
- "courtName": (string or null) The specific court, pitch, or hall name/number (e.g. "Court 2", "Indoor Hall A", "Pitch 1")
- "date": (string or null) The booking date normalized to "YYYY-MM-DD" in Kuwait local time.
- "startTime": (string or null) Start time normalized to 24-hour "HH:MM" format (e.g. "20:00", "18:30")
- "endTime": (string or null) End time normalized to 24-hour "HH:MM" format (e.g. "21:30", "20:00")
- "area": (string or null) The area or district in Kuwait if mentioned (e.g. "Shuwaikh", "Mishref", "Salmiya", "Hawalli", "Kuwait City", "Jabriya")
- "address": (string or null) Street address or location notes if mentioned
- "sport": (string or null) Exactly one of: "Football" | "Padel" | "Basketball" | "Volleyball" | "Tennis" | "Badminton" | "Other" (or null if not explicitly mentioned)
- "totalPriceKWD": (number or null) The total booking fee in Kuwaiti Dinars if mentioned
- "notes": (string or null) Any pertinent booking details, booking reference code, or court number

Return strictly a JSON object conforming to this schema, with no markdown code blocks or surrounding text.`;

const DISALLOWED_URL_FIELDS = ['url', 'fileUrl', 'imageUrl', 'documentUrl', 'uri', 'src', 'remoteUrl', 'href'];
const ALLOWED_SPORTS = new Set(['Football', 'Padel', 'Basketball', 'Volleyball', 'Tennis', 'Badminton', 'Other']);
const DATA_URL_PREFIX_RE = /^data:([a-z0-9/+.-]+);base64,/i;
const URL_SCHEME_RE = /^(https?|ftp|file|javascript|vbscript):/i;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export interface ValidatedBookingPayload {
  cleanBase64: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';
  fileName: string;
  decodedBytes: number;
}

export type BookingPayloadValidationResult =
  | { ok: true; payload: ValidatedBookingPayload }
  | { ok: false; statusCode: 400 | 413; code: string; error: string };

/**
 * Decodes only the first `maxBytes` bytes from a validated base64 string (constant time & memory).
 */
function decodeBase64HeaderBytes(cleanBase64: string, maxBytes = 16): Uint8Array | null {
  const neededChars = Math.min(cleanBase64.length, Math.ceil(maxBytes / 3) * 4);
  if (neededChars < 4 || neededChars % 4 !== 0) return null;
  const slice = cleanBase64.slice(0, neededChars);
  try {
    const binary = atob(slice);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Verifies file magic bytes match the declared MIME type to block disguised HTML/SVG/corrupt files
 * before incurring Gemini API costs.
 */
export function verifyBookingFileMagicBytes(
  headerBytes: Uint8Array,
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf'
): boolean {
  if (headerBytes.length < 4) return false;

  switch (mimeType) {
    case 'image/jpeg':
      // JPEG SOI marker: FF D8 FF
      return headerBytes[0] === 0xff && headerBytes[1] === 0xd8 && headerBytes[2] === 0xff;
    case 'image/png':
      // PNG signature: 89 50 4E 47 0D 0A 1A 0A
      return (
        headerBytes.length >= 8 &&
        headerBytes[0] === 0x89 &&
        headerBytes[1] === 0x50 &&
        headerBytes[2] === 0x4e &&
        headerBytes[3] === 0x47 &&
        headerBytes[4] === 0x0d &&
        headerBytes[5] === 0x0a &&
        headerBytes[6] === 0x1a &&
        headerBytes[7] === 0x0a
      );
    case 'image/webp':
      // WebP signature: "RIFF" (0..3) + 4-byte size + "WEBP" (8..11)
      return (
        headerBytes.length >= 12 &&
        headerBytes[0] === 0x52 &&
        headerBytes[1] === 0x49 &&
        headerBytes[2] === 0x46 &&
        headerBytes[3] === 0x46 &&
        headerBytes[8] === 0x57 &&
        headerBytes[9] === 0x45 &&
        headerBytes[10] === 0x42 &&
        headerBytes[11] === 0x50
      );
    case 'application/pdf':
      // PDF signature: "%PDF-" (25 50 44 46 2D)
      return (
        headerBytes.length >= 5 &&
        headerBytes[0] === 0x25 &&
        headerBytes[1] === 0x50 &&
        headerBytes[2] === 0x44 &&
        headerBytes[3] === 0x46 &&
        headerBytes[4] === 0x2d
      );
    default:
      return false;
  }
}

/**
 * Strictly validates `/api/extract-booking` JSON request body BEFORE any expensive processing or Gemini calls.
 */
export function validateBookingExtractionPayload(body: unknown): BookingPayloadValidationResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_PAYLOAD',
      error: 'Request payload must be a JSON object.'
    };
  }

  const record = body as Record<string, unknown>;

  // Anti-SSRF: explicitly reject arbitrary remote URL fields
  for (const forbiddenKey of DISALLOWED_URL_FIELDS) {
    if (record[forbiddenKey] !== undefined && record[forbiddenKey] !== null && record[forbiddenKey] !== '') {
      return {
        ok: false,
        statusCode: 400,
        code: 'REMOTE_URL_REJECTED',
        error: 'Remote document URLs are not supported. Please upload a local booking file.'
      };
    }
  }

  const rawFileBase64 = record.fileBase64;
  const rawMimeType = record.mimeType;
  const rawFileName = record.fileName;

  if (typeof rawFileBase64 !== 'string' || !rawFileBase64.trim()) {
    return {
      ok: false,
      statusCode: 400,
      code: 'MISSING_FILE_DATA',
      error: 'Missing fileBase64 in request payload.'
    };
  }

  if (typeof rawMimeType !== 'string' || !rawMimeType.trim()) {
    return {
      ok: false,
      statusCode: 400,
      code: 'MISSING_MIME_TYPE',
      error: 'Missing mimeType in request payload.'
    };
  }

  const normalizedMime = normalizeUploadMimeType(rawMimeType);
  if (!ALLOWED_BOOKING_DOCUMENT_MIMES.has(normalizedMime)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'UNSUPPORTED_MIME_TYPE',
      error: 'Unsupported document format. Please provide a JPG, PNG, WebP, or PDF.'
    };
  }

  // Size check BEFORE stripping/regex work to prevent CPU/memory DoS
  if (rawFileBase64.length > MAX_BOOKING_BASE64_CHARS + 128) {
    return {
      ok: false,
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      error: 'Document exceeds the 10MB limit. Please upload a smaller file.'
    };
  }

  let candidate = rawFileBase64.trim();

  // Reject remote URLs stuffed into fileBase64
  if (URL_SCHEME_RE.test(candidate)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'REMOTE_URL_REJECTED',
      error: 'Remote URLs are not permitted in fileBase64.'
    };
  }

  // Support optional data URL prefix ONLY if it is well-formed base64 and matches declared MIME
  if (candidate.toLowerCase().startsWith('data:')) {
    const match = DATA_URL_PREFIX_RE.exec(candidate);
    if (!match) {
      return {
        ok: false,
        statusCode: 400,
        code: 'MALFORMED_DATA_URL',
        error: 'Malformed data URL. Expected base64-encoded JPG, PNG, WebP, or PDF.'
      };
    }
    const dataUrlMime = normalizeUploadMimeType(match[1]);
    if (!ALLOWED_BOOKING_DOCUMENT_MIMES.has(dataUrlMime) || dataUrlMime !== normalizedMime) {
      return {
        ok: false,
        statusCode: 400,
        code: 'MIME_MISMATCH',
        error: 'Data URL MIME type does not match the declared document format.'
      };
    }
    candidate = candidate.slice(match[0].length);
  }

  // Normalize whitespace inside base64 payload
  const cleanBase64 = candidate.replace(/\s+/g, '');

  if (!cleanBase64) {
    return {
      ok: false,
      statusCode: 400,
      code: 'EMPTY_FILE_DATA',
      error: 'Uploaded document data is empty.'
    };
  }

  if (cleanBase64.length > MAX_BOOKING_BASE64_CHARS) {
    return {
      ok: false,
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      error: 'Document exceeds the 10MB limit. Please upload a smaller file.'
    };
  }

  if (cleanBase64.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleanBase64)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'MALFORMED_BASE64',
      error: 'Malformed base64 document payload.'
    };
  }

  const padding = cleanBase64.endsWith('==') ? 2 : cleanBase64.endsWith('=') ? 1 : 0;
  const decodedBytes = Math.floor((cleanBase64.length * 3) / 4) - padding;

  if (decodedBytes < MIN_BOOKING_DECODED_BYTES) {
    return {
      ok: false,
      statusCode: 400,
      code: 'FILE_TOO_SMALL',
      error: 'Uploaded document appears empty or corrupted.'
    };
  }

  if (decodedBytes > MAX_BOOKING_DECODED_BYTES) {
    return {
      ok: false,
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      error: 'Document exceeds the 10MB limit. Please upload a smaller file.'
    };
  }

  const headerBytes = decodeBase64HeaderBytes(cleanBase64, 16);
  const typedMime = normalizedMime as ValidatedBookingPayload['mimeType'];
  if (!headerBytes || !verifyBookingFileMagicBytes(headerBytes, typedMime)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_FILE_SIGNATURE',
      error: 'Document file content does not match the declared JPG, PNG, WebP, or PDF format.'
    };
  }

  return {
    ok: true,
    payload: {
      cleanBase64,
      mimeType: typedMime,
      fileName: sanitizeDisplayFileName(rawFileName, 'booking_document'),
      decodedBytes
    }
  };
}

export interface SanitizedBookingExtraction {
  venueName: string | null;
  courtName: string | null;
  date: string | null;
  startTime: string | null;
  endTime: string | null;
  area: string | null;
  address: string | null;
  sport: string | null;
  totalPriceKWD: number | null;
  notes: string | null;
}

/**
 * Sanitizes Gemini's structured JSON output to the exact allowed extraction schema.
 */
export function sanitizeExtractionOutput(raw: unknown): SanitizedBookingExtraction | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const cleanStr = (val: unknown, maxLen = 200): string | null => {
    if (typeof val !== 'string') return null;
    const trimmed = val.trim().slice(0, maxLen);
    return trimmed || null;
  };

  const rawSport = cleanStr(obj.sport, 32);
  const sport = rawSport && ALLOWED_SPORTS.has(rawSport) ? rawSport : null;

  let totalPriceKWD: number | null = null;
  if (typeof obj.totalPriceKWD === 'number' && Number.isFinite(obj.totalPriceKWD) && obj.totalPriceKWD >= 0 && obj.totalPriceKWD <= 10_000) {
    totalPriceKWD = Number(obj.totalPriceKWD.toFixed(3));
  }

  const rawDate = cleanStr(obj.date, 20);
  const date = rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;

  const rawStart = cleanStr(obj.startTime, 10);
  const startTime = rawStart && /^([01]\d|2[0-3]):[0-5]\d$/.test(rawStart) ? rawStart : null;

  const rawEnd = cleanStr(obj.endTime, 10);
  const endTime = rawEnd && /^([01]\d|2[0-3]):[0-5]\d$/.test(rawEnd) ? rawEnd : null;

  return {
    venueName: cleanStr(obj.venueName, 160),
    courtName: cleanStr(obj.courtName, 160),
    date,
    startTime,
    endTime,
    area: cleanStr(obj.area, 100),
    address: cleanStr(obj.address, 240),
    sport,
    totalPriceKWD,
    notes: cleanStr(obj.notes, 400)
  };
}

/**
 * Computes a collision-resistant SHA-256 hash scoped to (uid + mimeType + payload)
 * so identical re-submissions from the same user can avoid duplicate Gemini billing
 * without ever leaking cached results across different users.
 */
export async function computeScopedPayloadHash(
  uid: string,
  mimeType: string,
  cleanBase64: string
): Promise<string> {
  const input = new TextEncoder().encode(`${uid}|${mimeType}|${cleanBase64}`);
  const digest = await crypto.subtle.digest('SHA-256', input);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

interface ExtractionCacheEntry {
  extraction: SanitizedBookingExtraction;
  expiresAtMs: number;
}

export class ScopedExtractionCache {
  private readonly cache = new Map<string, ExtractionCacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs = EXTRACTION_CACHE_TTL_MS, maxEntries = EXTRACTION_CACHE_MAX_ENTRIES) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  get(key: string, nowMs = Date.now()): SanitizedBookingExtraction | null {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (hit.expiresAtMs <= nowMs) {
      this.cache.delete(key);
      return null;
    }
    return { ...hit.extraction };
  }

  set(key: string, extraction: SanitizedBookingExtraction, nowMs = Date.now()): void {
    this.cache.set(key, { extraction: { ...extraction }, expiresAtMs: nowMs + this.ttlMs });
    if (this.cache.size > this.maxEntries) {
      for (const [k, v] of this.cache.entries()) {
        if (v.expiresAtMs <= nowMs) this.cache.delete(k);
      }
      while (this.cache.size > this.maxEntries) {
        const oldest = this.cache.keys().next().value;
        if (!oldest) break;
        this.cache.delete(oldest);
      }
    }
  }

  clear(): void {
    this.cache.clear();
  }
}

export type GeminiInvokeFn = (params: {
  cleanBase64: string;
  mimeType: ValidatedBookingPayload['mimeType'];
  apiKey: string;
  signal: AbortSignal;
}) => Promise<string>;

export type GeminiExtractionResult =
  | {
      ok: true;
      extraction: SanitizedBookingExtraction;
      cached: boolean;
      durationMs: number;
    }
  | {
      ok: false;
      statusCode: 429 | 502 | 503 | 504;
      code: 'EXTRACTION_TIMEOUT' | 'EXTRACTION_QUOTA_EXCEEDED' | 'EXTRACTION_INVALID_OUTPUT' | 'EXTRACTION_PROVIDER_ERROR';
      error: string;
      errorAr: string;
      durationMs: number;
    };

function parseModelJsonResponse(rawText: string): unknown {
  try {
    return JSON.parse(rawText);
  } catch {
    const cleaned = rawText
      .replace(/```json/gi, '')
      .replace(/```/g, '')
      .trim();
    return JSON.parse(cleaned);
  }
}

export async function defaultGeminiInvoke(params: {
  cleanBase64: string;
  mimeType: ValidatedBookingPayload['mimeType'];
  apiKey: string;
  signal: AbortSignal;
}): Promise<string> {
  const ai = new GoogleGenAI({
    apiKey: params.apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });

  const response = await ai.models.generateContent({
    model: BOOKING_EXTRACTION_MODEL,
    contents: [
      {
        role: 'user',
        parts: [
          { text: BOOKING_EXTRACTION_SYSTEM_PROMPT },
          {
            inlineData: {
              data: params.cleanBase64,
              mimeType: params.mimeType
            }
          }
        ]
      }
    ],
    config: {
      responseMimeType: 'application/json',
      abortSignal: params.signal
    }
  });

  return response.text || '';
}

export function resolveGeminiTimeoutMs(rawEnvValue?: string): number {
  if (!rawEnvValue) return DEFAULT_GEMINI_TIMEOUT_MS;
  const parsed = Number.parseInt(rawEnvValue, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_GEMINI_TIMEOUT_MS;
  return Math.min(MAX_GEMINI_TIMEOUT_MS, Math.max(MIN_GEMINI_TIMEOUT_MS, parsed));
}

/**
 * Executes booking extraction via Gemini with:
 * - Per-UID SHA-256 payload deduplication cache
 * - Strict timeout via AbortController + Promise.race
 * - ZERO blind retries (prevents cost multiplication)
 * - Safe provider/quota error classification (never returns fake success or raw API errors)
 */
export async function executeBookingExtractionWithGemini(options: {
  uid: string;
  payload: ValidatedBookingPayload;
  apiKey: string;
  timeoutMs?: number;
  cache?: ScopedExtractionCache;
  invokeGemini?: GeminiInvokeFn;
}): Promise<GeminiExtractionResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
  const invoke = options.invokeGemini ?? defaultGeminiInvoke;

  const cacheKey = options.cache
    ? await computeScopedPayloadHash(options.uid, options.payload.mimeType, options.payload.cleanBase64)
    : null;

  if (options.cache && cacheKey) {
    const cached = options.cache.get(cacheKey);
    if (cached) {
      return {
        ok: true,
        extraction: cached,
        cached: true,
        durationMs: Date.now() - startedAt
      };
    }
  }

  const controller = new AbortController();
  let timerId: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timerId = setTimeout(() => {
      controller.abort();
      const timeoutErr = new Error('GEMINI_EXTRACTION_TIMEOUT');
      timeoutErr.name = 'TimeoutError';
      reject(timeoutErr);
    }, timeoutMs);
  });

  try {
    const rawText = await Promise.race([
      invoke({
        cleanBase64: options.payload.cleanBase64,
        mimeType: options.payload.mimeType,
        apiKey: options.apiKey,
        signal: controller.signal
      }),
      timeoutPromise
    ]);

    if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
      return {
        ok: false,
        statusCode: 502,
        code: 'EXTRACTION_INVALID_OUTPUT',
        error: 'Unable to read details from this document. Please enter your booking details manually.',
        errorAr: 'تعذر قراءة تفاصيل هذا المستند. يرجى إدخال تفاصيل الحجز يدوياً.',
        durationMs: Date.now() - startedAt
      };
    }

    let parsed: unknown;
    try {
      parsed = parseModelJsonResponse(rawText);
    } catch {
      return {
        ok: false,
        statusCode: 502,
        code: 'EXTRACTION_INVALID_OUTPUT',
        error: 'Document extraction returned an unreadable format. Please enter details manually.',
        errorAr: 'تعذر قراءة نتيجة التحليل. يرجى إدخال التفاصيل يدوياً.',
        durationMs: Date.now() - startedAt
      };
    }

    const sanitized = sanitizeExtractionOutput(parsed);
    if (!sanitized) {
      return {
        ok: false,
        statusCode: 502,
        code: 'EXTRACTION_INVALID_OUTPUT',
        error: 'Document extraction returned an invalid structure. Please enter details manually.',
        errorAr: 'تعذر قراءة نتيجة التحليل. يرجى إدخال التفاصيل يدوياً.',
        durationMs: Date.now() - startedAt
      };
    }

    if (options.cache && cacheKey) {
      options.cache.set(cacheKey, sanitized);
    }

    return {
      ok: true,
      extraction: sanitized,
      cached: false,
      durationMs: Date.now() - startedAt
    };
  } catch (err: any) {
    const durationMs = Date.now() - startedAt;
    const msg = String(err?.message || '').toLowerCase();
    const status = Number(err?.status ?? err?.statusCode ?? 0);

    if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || msg.includes('gemini_extraction_timeout') || msg.includes('timed out')) {
      return {
        ok: false,
        statusCode: 504,
        code: 'EXTRACTION_TIMEOUT',
        error: 'Document analysis timed out. Please try again or enter your booking details manually.',
        errorAr: 'انتهت مهلة تحليل المستند. يرجى المحاولة مرة أخرى أو إدخال التفاصيل يدوياً.',
        durationMs
      };
    }

    if (status === 429 || msg.includes('quota') || msg.includes('resource_exhausted') || msg.includes('rate limit')) {
      return {
        ok: false,
        statusCode: 429,
        code: 'EXTRACTION_QUOTA_EXCEEDED',
        error: 'Automatic extraction is temporarily busy. Please try again shortly or enter details manually.',
        errorAr: 'خدمة التحليل التلقائي مشغولة مؤقتاً. يرجى المحاولة بعد قليل أو إدخال التفاصيل يدوياً.',
        durationMs
      };
    }

    if (status === 503 || msg.includes('unavailable') || msg.includes('overloaded')) {
      return {
        ok: false,
        statusCode: 503,
        code: 'EXTRACTION_PROVIDER_ERROR',
        error: 'Document analysis service is temporarily unavailable. You can still enter details manually.',
        errorAr: 'خدمة تحليل المستندات غير متاحة مؤقتاً. يمكنك إدخال التفاصيل يدوياً.',
        durationMs
      };
    }

    return {
      ok: false,
      statusCode: 502,
      code: 'EXTRACTION_PROVIDER_ERROR',
      error: 'Failed to analyze booking document. You can still enter your booking details manually.',
      errorAr: 'تعذر تحليل مستند الحجز. لا يزال بإمكانك إدخال التفاصيل يدوياً.',
      durationMs
    };
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}
