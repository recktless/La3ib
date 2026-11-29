import http from 'http';
import fs from 'fs';
import path from 'path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  app as expressApp,
  _resetExpressSecurityStateForTests,
  _setExpressBookingTestHooks
} from '../server';
import {
  onRequestPost as cfExtractBookingPost,
  _resetCfExtractBookingStateForTests,
  _setCfBookingGeminiInvokerForTests
} from '../functions/api/extract-booking';
import {
  onRequestPost as cfSupportNotifyPost,
  resolveValidatedZohoEndpoints,
  _resetSupportNotifyStateForTests
} from '../functions/api/support/notify';
import { buildZohoSmtpTransportConfig, sendSupportEmail } from '../src/lib/supportMail';
import {
  validateBookingExtractionPayload,
  MAX_BOOKING_DECODED_BYTES,
  MAX_BOOKING_JSON_BODY_BYTES
} from '../src/lib/bookingExtractionSecurity';
import {
  CloudflareKvRateLimitStore,
  DEFAULT_BOOKING_EXTRACTION_LIMITS,
  EndpointRateLimiter,
  extractSafeClientIp,
  InMemoryRateLimitStore
} from '../src/lib/rateLimiter';
import {
  createSecureLogger,
  getOrCreateRequestId,
  redactSensitiveData,
  redactSensitiveString
} from '../src/lib/secureLogger';
import {
  isTlsVerificationDisabled,
  validateOutboundHttpsUrl,
  validateServerEnvironment
} from '../src/lib/envSecurity';
import { getGoogleMapsApiKey, resolveGoogleMapsApiKey } from '../src/lib/mapsConfig';
import { MapLocationPicker } from '../src/components/MapLocationPicker';
import { GoogleMapDiscover } from '../src/components/GoogleMapDiscover';
import { clearJwksCacheForTests } from '../src/lib/serverAuth';

// Valid minimal magic-byte sample payloads (>= 16 bytes decoded)
const VALID_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01
]).toString('base64');

const VALID_JPEG_BASE64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00
]).toString('base64');

const VALID_WEBP_BASE64 = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  0x18, 0x00, 0x00, 0x00
]).toString('base64');

const VALID_PDF_BASE64 = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF').toString('base64');
const FAKE_HTML_BASE64 = Buffer.from('<html><script>alert(1)</script></html>').toString('base64');

const FAKE_SECRET_GEMINI_KEY = 'AIzaSyFakeTestGeminiSecretKey1234567890';

// RSA key pair helper for cryptographic Firebase JWT signing in Cloudflare Function tests
async function createTestRsaKey(kid: string) {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  );
  const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey;
  return {
    kid,
    privateKey: keyPair.privateKey,
    jwk: {
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      kid,
      n: publicJwk.n!,
      e: publicJwk.e!
    }
  };
}

function toB64Url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signTestFirebaseToken(
  key: Awaited<ReturnType<typeof createTestRsaKey>>,
  claims: Record<string, any>
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: key.kid };
  const payload = {
    iss: 'https://securetoken.google.com/influential-odyssey-hggh3',
    aud: 'influential-odyssey-hggh3',
    iat: nowSec - 10,
    auth_time: nowSec - 10,
    exp: nowSec + 3600,
    email_verified: true,
    ...claims
  };
  const signingInput = `${toB64Url(JSON.stringify(header))}.${toB64Url(JSON.stringify(payload))}`;
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key.privateKey,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${toB64Url(new Uint8Array(sig))}`;
}

describe('Task 6 — API, Infrastructure & Maintenance Security', () => {
  describe('SEC-09: Booking Extraction Payload Validation & Magic-Byte Enforcement', () => {
    it('accepts valid JPEG, PNG, WebP, and PDF payloads (raw base64 and matching data URL)', () => {
      expect(validateBookingExtractionPayload({ fileBase64: VALID_PNG_BASE64, mimeType: 'image/png', fileName: 'receipt.png' }).ok).toBe(true);
      expect(validateBookingExtractionPayload({ fileBase64: VALID_JPEG_BASE64, mimeType: 'image/jpg', fileName: 'receipt.jpg' }).ok).toBe(true);
      expect(validateBookingExtractionPayload({ fileBase64: VALID_WEBP_BASE64, mimeType: 'image/webp', fileName: 'receipt.webp' }).ok).toBe(true);
      expect(validateBookingExtractionPayload({ fileBase64: VALID_PDF_BASE64, mimeType: 'application/pdf', fileName: 'receipt.pdf' }).ok).toBe(true);

      const withDataUrl = validateBookingExtractionPayload({
        fileBase64: `data:image/png;base64,${VALID_PNG_BASE64}`,
        mimeType: 'image/png',
        fileName: '../../../evil/receipt.png'
      });
      expect(withDataUrl.ok).toBe(true);
      if (withDataUrl.ok) {
        expect(withDataUrl.payload.fileName).toBe('receipt.png');
      }
    });

    it('rejects unsupported MIME types, malformed base64, mismatched magic bytes, and SSRF URL fields', () => {
      const svgRes = validateBookingExtractionPayload({ fileBase64: FAKE_HTML_BASE64, mimeType: 'image/svg+xml' });
      expect(svgRes.ok).toBe(false);
      if (!svgRes.ok) expect(svgRes.statusCode).toBe(400);

      const disguisedPng = validateBookingExtractionPayload({ fileBase64: FAKE_HTML_BASE64, mimeType: 'image/png' });
      expect(disguisedPng.ok).toBe(false);
      if (!disguisedPng.ok) {
        expect(disguisedPng.statusCode).toBe(400);
        expect(disguisedPng.code).toBe('INVALID_FILE_SIGNATURE');
      }

      const badBase64 = validateBookingExtractionPayload({ fileBase64: 'not-valid-base64!!!', mimeType: 'image/png' });
      expect(badBase64.ok).toBe(false);
      if (!badBase64.ok) expect(badBase64.code).toBe('MALFORMED_BASE64');

      const ssrfField = validateBookingExtractionPayload({
        fileBase64: VALID_PNG_BASE64,
        mimeType: 'image/png',
        fileUrl: 'http://169.254.169.254/latest/meta-data/'
      });
      expect(ssrfField.ok).toBe(false);
      if (!ssrfField.ok) expect(ssrfField.code).toBe('REMOTE_URL_REJECTED');

      const ssrfValue = validateBookingExtractionPayload({
        fileBase64: 'https://evil.example.com/receipt.png',
        mimeType: 'image/png'
      });
      expect(ssrfValue.ok).toBe(false);
      if (!ssrfValue.ok) expect(ssrfValue.code).toBe('REMOTE_URL_REJECTED');

      const mismatchDataUrl = validateBookingExtractionPayload({
        fileBase64: `data:image/jpeg;base64,${VALID_JPEG_BASE64}`,
        mimeType: 'image/png'
      });
      expect(mismatchDataUrl.ok).toBe(false);
      if (!mismatchDataUrl.ok) expect(mismatchDataUrl.code).toBe('MIME_MISMATCH');
    });

    it('enforces 10MB decoded file cap and bounded JSON body cap (< 14MB, reduced from 20MB)', () => {
      expect(MAX_BOOKING_DECODED_BYTES).toBe(10 * 1024 * 1024);
      expect(MAX_BOOKING_JSON_BODY_BYTES).toBeLessThan(15 * 1024 * 1024);

      const oversizedBase64 = VALID_PNG_BASE64 + 'A'.repeat(14_100_000);
      const res = validateBookingExtractionPayload({ fileBase64: oversizedBase64, mimeType: 'image/png' });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.statusCode).toBe(413);
        expect(res.code).toBe('PAYLOAD_TOO_LARGE');
      }
    });
  });

  describe('SEC-09: Rate Limiter, Concurrency Guard & Cloudflare KV Adapter', () => {
    it('enforces primary per-UID quota, secondary per-IP quota, and prevents cross-user spoofing', async () => {
      const limiter = new EndpointRateLimiter({
        namespace: 'test_extract',
        rules: {
          ...DEFAULT_BOOKING_EXTRACTION_LIMITS,
          uidWindowMax: 2,
          uidDailyMax: 5,
          ipWindowMax: 3,
          ipDailyMax: 10,
          maxConcurrentPerUid: 1,
          maxConcurrentPerIp: 3
        },
        store: new InMemoryRateLimitStore()
      });

      const r1 = await limiter.acquire({ uid: 'user-a', clientIp: '203.0.113.10', nowMs: 1_000_000 });
      expect(r1.allowed).toBe(true);
      if (r1.allowed) r1.release();

      const r2 = await limiter.acquire({ uid: 'user-a', clientIp: '203.0.113.10', nowMs: 1_001_000 });
      expect(r2.allowed).toBe(true);
      if (r2.allowed) r2.release();

      // 3rd request for user-a exceeds uidWindowMax (2)
      const r3 = await limiter.acquire({ uid: 'user-a', clientIp: '203.0.113.10', nowMs: 1_002_000 });
      expect(r3.allowed).toBe(false);
      if (!r3.allowed) {
        expect(r3.statusCode).toBe(429);
        expect(r3.scope).toBe('uid');
        expect(r3.retryAfterSeconds).toBeGreaterThan(0);
      }

      // User B from a different IP is completely unaffected by User A's quota
      const userB = await limiter.acquire({ uid: 'user-b', clientIp: '198.51.100.22', nowMs: 1_002_000 });
      expect(userB.allowed).toBe(true);
      if (userB.allowed) userB.release();

      // Multi-account abuse from User A's IP hits secondary IP limit
      const userC = await limiter.acquire({ uid: 'user-c', clientIp: '203.0.113.10', nowMs: 1_003_000 });
      expect(userC.allowed).toBe(true); // IP count = 3 (allowed)
      if (userC.allowed) userC.release();

      const userD = await limiter.acquire({ uid: 'user-d', clientIp: '203.0.113.10', nowMs: 1_004_000 });
      expect(userD.allowed).toBe(false); // IP count = 4 > ipWindowMax (3)
      if (!userD.allowed) {
        expect(userD.statusCode).toBe(429);
        expect(userD.scope).toBe('ip');
      }
    });

    it('blocks concurrent burst requests atomically and supports Cloudflare KV persistence adapter', async () => {
      const kvMap = new Map<string, string>();
      const mockKv = {
        get: vi.fn(async (k: string) => kvMap.get(k) ?? null),
        put: vi.fn(async (k: string, v: string) => {
          kvMap.set(k, v);
        })
      };

      const limiter = new EndpointRateLimiter({
        namespace: 'kv_test',
        rules: { ...DEFAULT_BOOKING_EXTRACTION_LIMITS, maxConcurrentPerUid: 1 },
        store: new CloudflareKvRateLimitStore(mockKv)
      });

      const first = await limiter.acquire({ uid: 'burst-user', clientIp: '198.51.100.5' });
      expect(first.allowed).toBe(true);

      // Second simultaneous call BEFORE first releases is blocked atomically
      const concurrent = await limiter.acquire({ uid: 'burst-user', clientIp: '198.51.100.5' });
      expect(concurrent.allowed).toBe(false);
      if (!concurrent.allowed) {
        expect(concurrent.code).toBe('CONCURRENT_REQUEST_LIMIT');
      }

      if (first.allowed) first.release();
      expect(mockKv.put).toHaveBeenCalled();

      // Safe IP extractor ignores spoofed X-Forwarded-For unless trustProxy is enabled
      expect(
        extractSafeClientIp({
          xForwardedFor: '1.2.3.4',
          remoteAddress: '10.0.0.5',
          trustProxy: false
        })
      ).toBe('10.0.0.5');
      expect(
        extractSafeClientIp({
          cfConnectingIp: '203.0.113.99',
          xForwardedFor: '1.2.3.4',
          remoteAddress: '10.0.0.5',
          trustProxy: false
        })
      ).toBe('203.0.113.99');
    });
  });

  describe('SEC-09 & SEC-20: Real Express HTTP Tests (/api/extract-booking)', () => {
    let server: http.Server;
    let baseUrl = '';
    const originalGeminiKey = process.env.GEMINI_API_KEY;
    const originalTimeout = process.env.GEMINI_EXTRACTION_TIMEOUT_MS;

    beforeAll(async () => {
      server = http.createServer(expressApp);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
    });

    afterAll(async () => {
      process.env.GEMINI_API_KEY = originalGeminiKey;
      if (originalTimeout === undefined) delete process.env.GEMINI_EXTRACTION_TIMEOUT_MS;
      else process.env.GEMINI_EXTRACTION_TIMEOUT_MS = originalTimeout;
      _resetExpressSecurityStateForTests();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
      _resetExpressSecurityStateForTests();
      process.env.GEMINI_API_KEY = FAKE_SECRET_GEMINI_KEY;
      delete process.env.GEMINI_EXTRACTION_TIMEOUT_MS;
    });

    it('rejects unauthenticated requests with 401 and emits X-Request-Id correlation header', async () => {
      const res = await fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileBase64: VALID_PNG_BASE64, mimeType: 'image/png' })
      });
      expect(res.status).toBe(401);
      expect(res.headers.get('x-request-id')).toMatch(/^req_/);
      const body = (await res.json()) as any;
      expect(body.success).toBe(false);
    });

    it('rejects banned/hosting-restricted users with 403 before invoking Gemini', async () => {
      const geminiSpy = vi.fn();
      _setExpressBookingTestHooks({
        requireActiveUser: async () => ({
          ok: false,
          statusCode: 403,
          code: 'HOSTING_RESTRICTED',
          error: 'Your account is restricted from hosting.'
        }),
        invokeGemini: geminiSpy
      });

      const res = await fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fake-token' },
        body: JSON.stringify({ fileBase64: VALID_PNG_BASE64, mimeType: 'image/png' })
      });
      expect(res.status).toBe(403);
      expect(geminiSpy).not.toHaveBeenCalled();
    });

    it('rejects invalid MIME/magic-bytes with 400 and oversized payloads with 413 before invoking Gemini', async () => {
      const geminiSpy = vi.fn();
      _setExpressBookingTestHooks({
        requireActiveUser: async () => ({
          ok: true,
          token: 'tok',
          user: { uid: 'uid-valid-1', emailVerified: true, authTime: 1, iat: 1, exp: 9999999999, claims: {} },
          moderation: { allowed: true }
        }),
        invokeGemini: geminiSpy
      });

      // Invalid MIME
      const resMime = await fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ fileBase64: FAKE_HTML_BASE64, mimeType: 'image/svg+xml' })
      });
      expect(resMime.status).toBe(400);

      // Disguised HTML claiming to be PNG
      const resMagic = await fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ fileBase64: FAKE_HTML_BASE64, mimeType: 'image/png' })
      });
      expect(resMagic.status).toBe(400);

      // Oversized body (>14MB Express limit)
      const hugePayload = JSON.stringify({
        fileBase64: VALID_PNG_BASE64 + 'A'.repeat(14_600_000),
        mimeType: 'image/png'
      });
      const resLarge = await fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: hugePayload
      });
      expect(resLarge.status).toBe(413);
      expect(geminiSpy).not.toHaveBeenCalled();
    });

    it('enforces per-UID deduplication caching (isolated per user), rate limiting (429 + Retry-After), and atomic concurrency guard', async () => {
      let currentUid = 'uid-cache-a';
      const geminiSpy = vi.fn(async () =>
        JSON.stringify({
          venueName: 'Padel In',
          courtName: 'Court 2',
          date: '2026-12-10',
          startTime: '20:00',
          endTime: '21:30',
          area: 'Shuwaikh',
          address: 'Shuwaikh Industrial',
          sport: 'Padel',
          totalPriceKWD: 24,
          notes: 'Ref #123'
        })
      );

      _setExpressBookingTestHooks({
        requireActiveUser: async () => ({
          ok: true,
          token: 'tok',
          user: { uid: currentUid, emailVerified: true, authTime: 1, iat: 1, exp: 9999999999, claims: {} },
          moderation: { allowed: true }
        }),
        invokeGemini: geminiSpy,
        rateLimitRules: { uidWindowMax: 2, uidDailyMax: 5, ipWindowMax: 10, maxConcurrentPerUid: 1 }
      });

      // Call 1 by User A -> hits Gemini
      const r1 = await fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ fileBase64: VALID_PNG_BASE64, mimeType: 'image/png', fileName: 'b1.png' })
      });
      expect(r1.status).toBe(200);
      const b1 = (await r1.json()) as any;
      expect(b1.success).toBe(true);
      expect(b1.cached).toBe(false);
      expect(b1.extraction.venueName).toBe('Padel In');
      expect(geminiSpy).toHaveBeenCalledTimes(1);

      // Call 2 by User A with identical payload -> served from per-UID cache (no extra Gemini billing!)
      const r2 = await fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ fileBase64: VALID_PNG_BASE64, mimeType: 'image/png', fileName: 'b1.png' })
      });
      expect(r2.status).toBe(200);
      const b2 = (await r2.json()) as any;
      expect(b2.cached).toBe(true);
      expect(geminiSpy).toHaveBeenCalledTimes(1);

      // Call 3 by User A -> rate limited (429 + Retry-After)
      const r3 = await fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ fileBase64: VALID_JPEG_BASE64, mimeType: 'image/jpeg' })
      });
      expect(r3.status).toBe(429);
      expect(Number(r3.headers.get('retry-after'))).toBeGreaterThan(0);

      // Call 4 by User B with same PNG -> MUST NOT read User A's cached result (hits Gemini!)
      currentUid = 'uid-cache-b';
      const r4 = await fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ fileBase64: VALID_PNG_BASE64, mimeType: 'image/png' })
      });
      expect(r4.status).toBe(200);
      const b4 = (await r4.json()) as any;
      expect(b4.cached).toBe(false);
      expect(geminiSpy).toHaveBeenCalledTimes(2);
    });

    it('blocks parallel burst requests from the same UID via in-flight concurrency guard', async () => {
      let releaseSlowGemini!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlowGemini = resolve;
      });
      const geminiSpy = vi.fn(async () => {
        await slowGate;
        return JSON.stringify({ venueName: 'Salmiya SC', sport: 'Football' });
      });

      _setExpressBookingTestHooks({
        requireActiveUser: async () => ({
          ok: true,
          token: 'tok',
          user: { uid: 'uid-parallel', emailVerified: true, authTime: 1, iat: 1, exp: 9999999999, claims: {} },
          moderation: { allowed: true }
        }),
        invokeGemini: geminiSpy,
        rateLimitRules: { uidWindowMax: 5, maxConcurrentPerUid: 1 }
      });

      const req1 = fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ fileBase64: VALID_PNG_BASE64, mimeType: 'image/png' })
      });

      // Brief yield so req1 enters Gemini await
      await new Promise((r) => setTimeout(r, 40));

      const req2 = fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ fileBase64: VALID_JPEG_BASE64, mimeType: 'image/jpeg' })
      });

      const res2 = await req2;
      expect(res2.status).toBe(429);
      const body2 = (await res2.json()) as any;
      expect(body2.code).toBe('CONCURRENT_REQUEST_LIMIT');

      releaseSlowGemini();
      const res1 = await req1;
      expect(res1.status).toBe(200);
      expect(geminiSpy).toHaveBeenCalledTimes(1);
    });

    it('handles Gemini timeouts and upstream provider errors safely without leaking API keys or stack traces', async () => {
      // 1. Timeout test (AbortError / TimeoutError)
      _setExpressBookingTestHooks({
        requireActiveUser: async () => ({
          ok: true,
          token: 'tok',
          user: { uid: 'uid-timeout', emailVerified: true, authTime: 1, iat: 1, exp: 9999999999, claims: {} },
          moderation: { allowed: true }
        }),
        invokeGemini: async () => {
          const err = new Error(`Request timed out calling ?key=${FAKE_SECRET_GEMINI_KEY}`);
          err.name = 'TimeoutError';
          throw err;
        }
      });

      const timeoutRes = await fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ fileBase64: VALID_PDF_BASE64, mimeType: 'application/pdf' })
      });
      expect(timeoutRes.status).toBe(504);
      const timeoutText = await timeoutRes.text();
      expect(timeoutText).not.toContain(FAKE_SECRET_GEMINI_KEY);
      expect(timeoutText).not.toContain('server.ts');
      expect(JSON.parse(timeoutText).code).toBe('EXTRACTION_TIMEOUT');

      // 2. Provider quota 429 error — must NOT leak key or return success:true
      _setExpressBookingTestHooks({
        requireActiveUser: async () => ({
          ok: true,
          token: 'tok',
          user: { uid: 'uid-quota', emailVerified: true, authTime: 1, iat: 1, exp: 9999999999, claims: {} },
          moderation: { allowed: true }
        }),
        invokeGemini: async () => {
          const err: any = new Error(`RESOURCE_EXHAUSTED for key ${FAKE_SECRET_GEMINI_KEY}`);
          err.status = 429;
          throw err;
        }
      });

      const quotaRes = await fetch(`${baseUrl}/api/extract-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ fileBase64: VALID_PDF_BASE64, mimeType: 'application/pdf' })
      });
      expect(quotaRes.status).toBe(429);
      const quotaText = await quotaRes.text();
      expect(quotaText).not.toContain(FAKE_SECRET_GEMINI_KEY);
      expect(JSON.parse(quotaText).success).toBe(false);
    });
  });

  describe('SEC-09: Cloudflare Pages Function (/functions/api/extract-booking.ts)', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      globalThis.fetch = originalFetch;
      clearJwksCacheForTests();
      _resetCfExtractBookingStateForTests();
    });

    it('enforces auth, payload validation, rate limit (429 + Retry-After), and scoped caching in CF Pages Function', async () => {
      const rsaKey = await createTestRsaKey('cf-kid-1');
      const token = await signTestFirebaseToken(rsaKey, { sub: 'cf-host-1', user_id: 'cf-host-1' });

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('securetoken@system.gserviceaccount.com')) {
          return new Response(JSON.stringify({ keys: [rsaKey.jwk] }), { status: 200 });
        }
        if (url.includes('/accountLifecycle/cf-host-1')) {
          return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
        }
        if (url.includes('/userModeration/cf-host-1')) {
          return new Response(
            JSON.stringify({ fields: { isBanned: { booleanValue: false }, canOrganize: { booleanValue: true } } }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 404 });
      }) as any;

      _resetCfExtractBookingStateForTests({ uidWindowMax: 2 });
      const geminiSpy = vi.fn(async () => JSON.stringify({ venueName: 'Mishref Stadium', sport: 'Football' }));
      _setCfBookingGeminiInvokerForTests(geminiSpy);

      const env = {
        NODE_ENV: 'production',
        GEMINI_API_KEY: FAKE_SECRET_GEMINI_KEY,
        FIREBASE_PROJECT_ID: 'influential-odyssey-hggh3',
        FIRESTORE_DATABASE_ID: 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d'
      };

      const callCf = (payload: any) =>
        cfExtractBookingPost({
          request: new Request('https://la3ibkw.com/api/extract-booking', {
            method: 'POST',
            headers: {
              Origin: 'https://la3ibkw.com',
              Authorization: `Bearer ${token}`,
              'CF-Connecting-IP': '198.51.100.77',
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
          }),
          env,
          params: {},
          functionPath: '/api/extract-booking',
          waitUntil: () => {},
          next: async () => new Response(),
          data: {}
        });

      // Invalid payload blocked BEFORE Gemini
      const badRes = await callCf({ fileBase64: FAKE_HTML_BASE64, mimeType: 'image/png' });
      expect(badRes.status).toBe(400);
      expect(geminiSpy).not.toHaveBeenCalled();

      // Valid request #1 -> 200 (Gemini called once)
      const ok1 = await callCf({ fileBase64: VALID_PNG_BASE64, mimeType: 'image/png', fileName: 'ok.png' });
      expect(ok1.status).toBe(200);
      expect(ok1.headers.get('x-request-id')).toMatch(/^req_/);
      expect(geminiSpy).toHaveBeenCalledTimes(1);

      // Valid request #2 (same payload) -> 200 cached (Gemini still called once)
      const ok2 = await callCf({ fileBase64: VALID_PNG_BASE64, mimeType: 'image/png', fileName: 'ok.png' });
      expect(ok2.status).toBe(200);
      expect((await ok2.json() as any).cached).toBe(true);
      expect(geminiSpy).toHaveBeenCalledTimes(1);

      // Request #3 -> 429 rate limited
      const limited = await callCf({ fileBase64: VALID_JPEG_BASE64, mimeType: 'image/jpeg' });
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    });
  });

  describe('SEC-10: Dormant Zoho Integration Security & Strict TLS', () => {
    const originalSupportEnabled = process.env.SUPPORT_EMAIL_ENABLED;
    const originalZohoUser = process.env.ZOHO_MAIL_USER;
    const originalZohoPass = process.env.ZOHO_MAIL_PASSWORD;
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      if (originalSupportEnabled === undefined) delete process.env.SUPPORT_EMAIL_ENABLED;
      else process.env.SUPPORT_EMAIL_ENABLED = originalSupportEnabled;
      if (originalZohoUser === undefined) delete process.env.ZOHO_MAIL_USER;
      else process.env.ZOHO_MAIL_USER = originalZohoUser;
      if (originalZohoPass === undefined) delete process.env.ZOHO_MAIL_PASSWORD;
      else process.env.ZOHO_MAIL_PASSWORD = originalZohoPass;
      globalThis.fetch = originalFetch;
      clearJwksCacheForTests();
      _resetSupportNotifyStateForTests();
    });

    it('confirms zero rejectUnauthorized: false anywhere in codebase and enforces strict TLSv1.2 in SMTP config', () => {
      const filesToCheck = [
        'src/lib/supportMail.ts',
        'server.ts',
        'functions/api/support/notify.ts',
        'functions/api/extract-booking.ts'
      ];
      for (const rel of filesToCheck) {
        const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf-8');
        expect(content).not.toMatch(/rejectUnauthorized\s*:\s*false/);
      }

      const validCfg = buildZohoSmtpTransportConfig({
        ZOHO_MAIL_USER: 'info@la3ibkw.com',
        ZOHO_MAIL_PASSWORD: 'app-password-placeholder',
        ZOHO_MAIL_HOST: 'smtp.zoho.com',
        ZOHO_MAIL_PORT: '465'
      });
      expect(validCfg.ok).toBe(true);
      if (validCfg.ok) {
        expect(validCfg.config.tls.rejectUnauthorized).toBe(true);
        expect(validCfg.config.tls.minVersion).toBe('TLSv1.2');
        expect(validCfg.config.requireTLS).toBe(true);
      }

      // Rejects untrusted SMTP host and plaintext port 25
      expect(
        buildZohoSmtpTransportConfig({
          ZOHO_MAIL_USER: 'u',
          ZOHO_MAIL_PASSWORD: 'p',
          ZOHO_MAIL_HOST: 'evil.attacker.com',
          ZOHO_MAIL_PORT: '465'
        }).ok
      ).toBe(false);
      expect(
        buildZohoSmtpTransportConfig({
          ZOHO_MAIL_USER: 'u',
          ZOHO_MAIL_PASSWORD: 'p',
          ZOHO_MAIL_HOST: 'smtp.zoho.com',
          ZOHO_MAIL_PORT: '25'
        }).ok
      ).toBe(false);
    });

    it('keeps Zoho disabled by default and fails safely without leaking PII when misconfigured', async () => {
      delete process.env.SUPPORT_EMAIL_ENABLED;
      const ticket: any = {
        id: 't1',
        ticketNumber: 'TK-2026-00001',
        userId: 'u1',
        userName: 'Ahmad',
        userEmail: 'ahmad@example.com',
        subject: 'Help',
        description: 'Need help',
        category: 'general_question',
        status: 'open'
      };

      const dormantRes = await sendSupportEmail({ event: 'ticket_created', ticket });
      expect(dormantRes.success).toBe(true);
      expect(dormantRes.emailSent).toBe(false);
      expect(dormantRes.code).toBe('SUPPORT_EMAIL_DISABLED');

      // When enabled without credentials: fails safely (never misleading success:true, never echoes email)
      process.env.SUPPORT_EMAIL_ENABLED = 'true';
      delete process.env.ZOHO_MAIL_USER;
      delete process.env.ZOHO_MAIL_PASSWORD;
      const unconfiguredRes = await sendSupportEmail({ event: 'ticket_created', ticket });
      expect(unconfiguredRes.success).toBe(false);
      expect(unconfiguredRes.emailSent).toBe(false);
      expect(JSON.stringify(unconfiguredRes)).not.toContain('ahmad@example.com');
    });

    it('rejects insecure or non-Zoho REST endpoints and ignores client-supplied recipient emails', async () => {
      expect(
        resolveValidatedZohoEndpoints({
          ZOHO_ACCOUNTS_URL: 'http://accounts.zoho.com',
          ZOHO_MAIL_API_BASE: 'https://mail.zoho.com/api'
        }).ok
      ).toBe(false);

      expect(
        resolveValidatedZohoEndpoints({
          ZOHO_ACCOUNTS_URL: 'https://169.254.169.254',
          ZOHO_MAIL_API_BASE: 'https://mail.zoho.com/api'
        }).ok
      ).toBe(false);

      expect(
        resolveValidatedZohoEndpoints({
          ZOHO_REGION: 'com'
        }).ok
      ).toBe(true);

      // Verify CF /api/support/notify ignores spoofed ticket.userEmail and stays dormant when SUPPORT_EMAIL_ENABLED=false
      const rsaKey = await createTestRsaKey('sup-kid-1');
      const ownerToken = await signTestFirebaseToken(rsaKey, { sub: 'user-owner', user_id: 'user-owner' });
      let dedupDocExists = false;

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('securetoken@system.gserviceaccount.com')) {
          return new Response(JSON.stringify({ keys: [rsaKey.jwk] }), { status: 200 });
        }
        if (url.includes('/accountLifecycle/user-owner')) {
          return new Response('{}', { status: 404 });
        }
        if (url.includes('/supportTickets/ticket-real-1')) {
          return new Response(
            JSON.stringify({
              fields: {
                userId: { stringValue: 'user-owner' },
                userName: { stringValue: 'Real Owner' },
                userEmail: { stringValue: 'authoritative@example.com' },
                ticketNumber: { stringValue: 'TK-2026-REAL1' },
                subject: { stringValue: 'Real Subject' },
                description: { stringValue: 'Real body' },
                category: { stringValue: 'general_question' },
                status: { stringValue: 'open' }
              }
            }),
            { status: 200 }
          );
        }
        if (url.includes('/supportNotifications')) {
          if (init?.method === 'POST') {
            dedupDocExists = true;
            return new Response('{}', { status: 200 });
          }
          return new Response('{}', { status: dedupDocExists ? 200 : 404 });
        }
        return new Response('{}', { status: 404 });
      }) as any;

      const makeNotifyCall = () =>
        cfSupportNotifyPost({
          request: new Request('https://la3ibkw.com/api/support/notify', {
            method: 'POST',
            headers: {
              Origin: 'https://la3ibkw.com',
              Authorization: `Bearer ${ownerToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              event: 'ticket_created',
              ticket: {
                id: 'ticket-real-1',
                userEmail: 'attacker-spoofed@evil.com',
                ticketNumber: 'SPOOFED-999'
              }
            })
          }),
          env: {
            NODE_ENV: 'production',
            SUPPORT_EMAIL_ENABLED: 'false',
            FIREBASE_PROJECT_ID: 'influential-odyssey-hggh3',
            FIRESTORE_DATABASE_ID: 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d'
          },
          params: {},
          functionPath: '/api/support/notify',
          waitUntil: () => {},
          next: async () => new Response(),
          data: {}
        });

      const first = await makeNotifyCall();
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as any;
      expect(firstBody.emailSent).toBe(false);
      // Authoritative ticketNumber from Firestore used, NOT spoofed client value
      expect(firstBody.ticketNumber).toBe('TK-2026-REAL1');

      // Duplicate call suppressed within 15s dedup bucket
      const dup = await makeNotifyCall();
      expect(dup.status).toBe(200);
      expect(((await dup.json()) as any).message).toContain('Duplicate notification suppressed');
    });
  });

  describe('SEC-18: Google Maps API Key Hygiene & Safe Missing-Key Fallback', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('contains ZERO hardcoded Google Maps API key fallbacks across source files and vite.config.ts', () => {
      const files = [
        'src/components/MapLocationPicker.tsx',
        'src/components/KuwaitMapTab.tsx',
        'src/components/GoogleMapDiscover.tsx',
        'src/lib/mapsConfig.ts',
        'vite.config.ts',
        'index.html'
      ];
      for (const rel of files) {
        const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf-8');
        expect(content).not.toContain('AIzaSyDhptS1jdCokoThPk61B9DdE-WGzdotF8s');
        expect(content).not.toMatch(/AIza[0-9A-Za-z_-]{20,}/);
      }

      // vite.config.ts must not inject private server secrets into client bundles
      const viteCfg = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.ts'), 'utf-8');
      expect(viteCfg).not.toContain('GEMINI_API_KEY');
      expect(viteCfg).not.toContain('ZOHO_');
      expect(viteCfg).not.toContain('FIREBASE_SERVICE_ACCOUNT');
    });

    it('rejects empty/placeholder keys and renders safe fallback UI when VITE_GOOGLE_MAPS_API_KEY is unset', () => {
      expect(resolveGoogleMapsApiKey('')).toBe('');
      expect(resolveGoogleMapsApiKey('YOUR_GOOGLE_MAPS_API_KEY')).toBe('');
      expect(resolveGoogleMapsApiKey('REPLACE_ME_KEY')).toBe('');
      expect(resolveGoogleMapsApiKey('short')).toBe('');

      vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', '');
      expect(getGoogleMapsApiKey()).toBe('');

      const pickerHtml = renderToStaticMarkup(
        React.createElement(MapLocationPicker, {
          value: { latitude: 29.3759, longitude: 47.9774, locationLabel: 'Kuwait City' },
          onChange: () => {}
        })
      );
      expect(pickerHtml).toContain('data-testid="maps-unavailable-fallback"');
      expect(pickerHtml).toContain('29.3759° N, 47.9774° E');

      const discoverHtml = renderToStaticMarkup(
        React.createElement(GoogleMapDiscover, {
          games: [],
          onSelectGame: () => {},
          language: 'en',
          t: (en: string) => en
        })
      );
      expect(discoverHtml).toContain('data-testid="maps-unavailable-fallback"');
    });
  });

  describe('SEC-20: Structured Redacting Logger & Sensitive Data Redaction', () => {
    it('recursively redacts tokens, API keys, passwords, raw base64 payloads, emails, phones, and circular objects', () => {
      const circular: Record<string, any> = {
        password: 'SuperSecretPassword123!',
        authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlMTIzNDU2',
        cookie: 'la3ib_admin_session=abc.def',
        geminiApiKey: FAKE_SECRET_GEMINI_KEY,
        nested: {
          fileBase64: VALID_PNG_BASE64,
          messageContent: 'Private support appeal message with sensitive details',
          userEmail: 'player.secret@kuwaitmail.com',
          wamdPhone: '+965 9988 7766',
          rawUrl: `https://generativelanguage.googleapis.com/v1beta/models?key=${FAKE_SECRET_GEMINI_KEY}&token=xyz987654`
        }
      };
      circular.self = circular;

      const redacted = redactSensitiveData(circular) as Record<string, any>;
      const serialized = JSON.stringify(redacted);

      expect(serialized).not.toContain('SuperSecretPassword123!');
      expect(serialized).not.toContain('eyJhbGciOiJSUzI1NiJ9');
      expect(serialized).not.toContain('la3ib_admin_session=abc.def');
      expect(serialized).not.toContain(FAKE_SECRET_GEMINI_KEY);
      expect(serialized).not.toContain(VALID_PNG_BASE64);
      expect(serialized).not.toContain('Private support appeal message');
      expect(serialized).not.toContain('player.secret@kuwaitmail.com');
      expect(serialized).not.toContain('9988 7766');
      expect(serialized).not.toContain('xyz987654');
      expect(redacted.self).toBe('[CIRCULAR]');
      expect(redacted.nested.userEmail).toContain('***');
      expect(redacted.nested.wamdPhone).toBe('***7766');

      const pemInput = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0\n-----END PRIVATE KEY-----';
      expect(redactSensitiveString(pemInput)).toBe('[REDACTED_PRIVATE_KEY]');
    });

    it('emits structured JSON logs with correlation IDs and suppresses debug/stack traces in production', () => {
      const emitted: string[] = [];
      const logger = createSecureLogger('test-component', {
        isProduction: true,
        sink: (_sev, serialized) => emitted.push(serialized)
      });

      const reqId = getOrCreateRequestId('custom-req-123456');
      expect(reqId).toBe('custom-req-123456');
      expect(getOrCreateRequestId('bad id with spaces!!!')).toMatch(/^req_/);

      // Debug is suppressed in production
      expect(logger.debug('debug_only', { a: 1 }, reqId)).toBeNull();
      expect(emitted).toHaveLength(0);

      // Error strips stack in production and redacts embedded credentials
      const err = new Error(`Upstream failed with Bearer secretTokenValue99999 and ${FAKE_SECRET_GEMINI_KEY}`);
      logger.error('upstream_failure', { error: err, userEmail: 'user@domain.kw' }, reqId);

      expect(emitted).toHaveLength(1);
      const parsed = JSON.parse(emitted[0]);
      expect(parsed.severity).toBe('error');
      expect(parsed.component).toBe('test-component');
      expect(parsed.requestId).toBe('custom-req-123456');
      expect(parsed.meta.error.stack).toBeUndefined();
      expect(emitted[0]).not.toContain('secretTokenValue99999');
      expect(emitted[0]).not.toContain(FAKE_SECRET_GEMINI_KEY);
      expect(emitted[0]).not.toContain('user@domain.kw');
    });
  });

  describe('SEC-24: Secrets, TLS & Environment Configuration Validation', () => {
    it('rejects TLS bypass, private secrets in VITE_* vars, (default) DB, and insecure prod origins without printing secrets', () => {
      expect(isTlsVerificationDisabled({ NODE_TLS_REJECT_UNAUTHORIZED: '0' })).toBe(true);
      expect(isTlsVerificationDisabled({ NODE_TLS_REJECT_UNAUTHORIZED: '1' })).toBe(false);

      const secretVal = 'TOP_SECRET_SHOULD_NEVER_APPEAR_IN_LOGS';
      const result = validateServerEnvironment({
        NODE_ENV: 'production',
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
        VITE_GEMINI_API_KEY: secretVal,
        FIRESTORE_DATABASE_ID: '(default)',
        ALLOWED_ORIGINS: 'http://insecure.example.com,*'
      });

      expect(result.ok).toBe(false);
      expect(result.environment).toBe('production');
      expect(result.errors.length).toBeGreaterThanOrEqual(4);
      expect(JSON.stringify(result)).not.toContain(secretVal);

      // Rejects plaintext http:// and cloud metadata SSRF URLs
      expect(validateOutboundHttpsUrl('http://api.example.com', { label: 'test' }).valid).toBe(false);
      expect(validateOutboundHttpsUrl('https://169.254.169.254/latest', { label: 'test' }).valid).toBe(false);
      expect(validateOutboundHttpsUrl('https://user:pass@api.example.com', { label: 'test' }).valid).toBe(false);
      expect(validateOutboundHttpsUrl('https://mail.zoho.com/api', { label: 'test' }).valid).toBe(true);
    });

    it('passes clean production config and verifies .env.example & .gitignore hygiene', () => {
      const cleanProd = validateServerEnvironment({
        NODE_ENV: 'production',
        FIREBASE_PROJECT_ID: 'influential-odyssey-hggh3',
        FIRESTORE_DATABASE_ID: 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d',
        GEMINI_API_KEY: 'configured-in-prod-env',
        FIREBASE_API_KEY: 'configured-in-prod-env',
        SUPPORT_EMAIL_ENABLED: 'false'
      });
      expect(cleanProd.ok).toBe(true);
      expect(cleanProd.errors).toHaveLength(0);
      expect(cleanProd.warnings).toHaveLength(0);

      const envExample = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf-8');
      expect(envExample).toContain('GEMINI_API_KEY=');
      expect(envExample).toContain('SUPPORT_EMAIL_ENABLED=false');
      expect(envExample).not.toMatch(/AIza[0-9A-Za-z_-]{20,}/);
      expect(envExample).not.toContain('BEGIN PRIVATE KEY');

      const gitignore = fs.readFileSync(path.resolve(process.cwd(), '.gitignore'), 'utf-8');
      expect(gitignore).toContain('.env*');
      expect(gitignore).toContain('!.env.example');
      expect(gitignore).toContain('.dev.vars');
      expect(gitignore).toContain('*.pem');
    });
  });
});
