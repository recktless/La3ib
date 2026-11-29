/**
 * Task 7A Regression Test Suite — Four High-Severity (P0) Security Fixes
 *
 * Verifies:
 * 1. Cloudflare rate limiter & concurrency guard persistence across requests, custom env overrides,
 *    KV bindings, Firestore REST backing, and isolate boundaries (`extract-booking` & `support/notify`).
 * 2. Firebase Storage rules cross-service lookup budget optimization (`<= 2` calls in `isStorageAdmin`,
 *    combined booking check), `firebase.json` Storage emulator config, and named-database emulator tests.
 * 3. Deleted-account (`accountLifecycle`) tombstone enforcement across all affected Firestore rules
 *    while preserving voluntary `deletion_pending` cleanup.
 * 4. `scripts/bootstrap-admin.ts` audit-log schema compliance against `firestore.rules` `/moderationLogs`.
 */

import fs from 'fs';
import path from 'path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  onRequestPost as cfExtractBookingPost,
  _resetCfExtractBookingStateForTests,
  _setCfBookingGeminiInvokerForTests
} from '../functions/api/extract-booking';
import {
  onRequestPost as cfSupportNotifyPost,
  _resetSupportNotifyStateForTests
} from '../functions/api/support/notify';
import {
  DEFAULT_BOOKING_EXTRACTION_LIMITS,
  IsolateRateLimiterRegistry,
  type CloudflareKvNamespaceLike
} from '../src/lib/rateLimiter';
import {
  clearJwksCacheForTests,
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID
} from '../src/lib/serverAuth';
import {
  buildBootstrapAdminAuditLog,
  decodeFirebaseIdTokenUid,
  parseArgs
} from '../scripts/bootstrap-admin';

const VALID_PNG_BASE64_A = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01
]).toString('base64');

const VALID_PNG_BASE64_B = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02
]).toString('base64');

const VALID_PNG_BASE64_C = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x03
]).toString('base64');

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
    iss: `https://securetoken.google.com/${DEFAULT_FIREBASE_PROJECT_ID}`,
    aud: DEFAULT_FIREBASE_PROJECT_ID,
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

function createFakeKvNamespace(): CloudflareKvNamespaceLike & { backingMap: Map<string, string> } {
  const backingMap = new Map<string, string>();
  return {
    backingMap,
    async get(key: string) {
      return backingMap.has(key) ? backingMap.get(key)! : null;
    },
    async put(key: string, value: string) {
      backingMap.set(key, value);
    }
  };
}

function makeCfContext(request: Request, env: Record<string, any>) {
  return {
    request,
    functionPath: '/api/test',
    waitUntil: () => {},
    next: async () => new Response('not found', { status: 404 }),
    env,
    params: {},
    data: {}
  };
}

describe('Task 7A — Four High-Severity (P0) Security Fixes', () => {
  let rsaKey: Awaited<ReturnType<typeof createTestRsaKey>>;

  beforeAll(async () => {
    rsaKey = await createTestRsaKey('kid-task7a-1');
  });

  beforeEach(() => {
    clearJwksCacheForTests();
    _resetCfExtractBookingStateForTests();
    _resetSupportNotifyStateForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearJwksCacheForTests();
    _resetCfExtractBookingStateForTests();
    _resetSupportNotifyStateForTests();
  });

  // =========================================================================
  // FINDING 1: Cloudflare Rate Limiter & Concurrency Guard Persistence
  // =========================================================================
  describe('Finding 1: Cloudflare Rate Limiter & Concurrency Guard Persistence', () => {
    function installActiveUserFetchMock() {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('service_accounts/v1/jwk')) {
          return new Response(JSON.stringify({ keys: [rsaKey.jwk] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' }
          });
        }
        // Account lifecycle & moderation checks return 404 (not deleted, not banned)
        if (url.includes('/accountLifecycle/') || url.includes('/userModeration/') || url.includes('/users/')) {
          return new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND' } }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
      });
    }

    it('persists counters across requests in CF /api/extract-booking when custom BOOKING_EXTRACT_* env vars are set (previously reset to 0 on every request)', async () => {
      installActiveUserFetchMock();
      const token = await signTestFirebaseToken(rsaKey, { sub: 'uid-cf-env-1', user_id: 'uid-cf-env-1', email: 'player1@la3ibkw.com' });

      let geminiCalls = 0;
      _setCfBookingGeminiInvokerForTests(async () => {
        geminiCalls += 1;
        return JSON.stringify({ venue: 'Qadsia Padel', sport: 'Padel', date: '2026-12-01', startTime: '18:00', endTime: '19:30' });
      });

      const env = {
        GEMINI_API_KEY: 'AIzaSyFakeTask7AKey1234567890',
        BOOKING_EXTRACT_UID_WINDOW_MAX: '2',
        BOOKING_EXTRACT_UID_DAILY_MAX: '5',
        BOOKING_EXTRACT_MAX_CONCURRENT_UID: '2'
      };

      const payloads = [VALID_PNG_BASE64_A, VALID_PNG_BASE64_B, VALID_PNG_BASE64_C];
      const statuses: number[] = [];
      let thirdRes: Response | null = null;

      for (let i = 0; i < payloads.length; i++) {
        const req = new Request('https://la3ibkw.com/api/extract-booking', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://la3ibkw.com',
            Authorization: `Bearer ${token}`,
            'CF-Connecting-IP': '198.51.100.10'
          },
          body: JSON.stringify({ fileBase64: payloads[i], mimeType: 'image/png', fileName: `r${i}.png` })
        });
        const res = await cfExtractBookingPost(makeCfContext(req, env) as any);
        statuses.push(res.status);
        if (i === 2) thirdRes = res;
      }

      expect(statuses).toEqual([200, 200, 429]);
      expect(geminiCalls).toBe(2);
      expect(thirdRes?.headers.get('Retry-After')).toBeTruthy();
      const body = await thirdRes!.json();
      expect(body.code).toBe('RATE_LIMIT_UID_WINDOW');
    });

    it('enforces atomic concurrency guard in CF /api/extract-booking EVEN WHEN RATE_LIMIT_KV is bound (previously bypassed by per-request new EndpointRateLimiter)', async () => {
      installActiveUserFetchMock();
      const token = await signTestFirebaseToken(rsaKey, { sub: 'uid-cf-kv-conc', user_id: 'uid-cf-kv-conc', email: 'player2@la3ibkw.com' });
      const kv = createFakeKvNamespace();

      let releaseFirstGemini!: () => void;
      const firstGeminiStarted = new Promise<void>((resolve) => {
        _setCfBookingGeminiInvokerForTests(async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseFirstGemini = done;
          });
          return JSON.stringify({ venue: 'Salmiya Courts', sport: 'Football', date: '2026-12-02', startTime: '19:00', endTime: '20:30' });
        });
      });

      const env = {
        GEMINI_API_KEY: 'AIzaSyFakeTask7AKey1234567890',
        RATE_LIMIT_KV: kv,
        BOOKING_EXTRACT_UID_WINDOW_MAX: '10',
        BOOKING_EXTRACT_MAX_CONCURRENT_UID: '1'
      };

      const makeReq = (b64: string, name: string) =>
        new Request('https://la3ibkw.com/api/extract-booking', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://la3ibkw.com',
            Authorization: `Bearer ${token}`,
            'CF-Connecting-IP': '198.51.100.11'
          },
          body: JSON.stringify({ fileBase64: b64, mimeType: 'image/png', fileName: name })
        });

      const firstPromise = cfExtractBookingPost(makeCfContext(makeReq(VALID_PNG_BASE64_A, 'a.png'), env) as any);
      await firstGeminiStarted;

      // Launch second overlapping request while first is still in flight
      const secondRes = await cfExtractBookingPost(makeCfContext(makeReq(VALID_PNG_BASE64_B, 'b.png'), env) as any);
      expect(secondRes.status).toBe(429);
      const secondBody = await secondRes.json();
      expect(secondBody.code).toBe('CONCURRENT_REQUEST_LIMIT');

      // Release first request and verify it succeeds cleanly and releases the slot
      releaseFirstGemini();
      const firstRes = await firstPromise;
      expect(firstRes.status).toBe(200);

      // Verify KV persisted the counter for cross-isolate visibility
      expect(kv.backingMap.size).toBeGreaterThan(0);

      // After first request finishes, a third sequential request succeeds (slot released)
      _setCfBookingGeminiInvokerForTests(async () =>
        JSON.stringify({ venue: 'Salmiya Courts', sport: 'Football', date: '2026-12-02', startTime: '20:00', endTime: '21:30' })
      );
      const thirdRes = await cfExtractBookingPost(makeCfContext(makeReq(VALID_PNG_BASE64_C, 'c.png'), env) as any);
      expect(thirdRes.status).toBe(200);
    });

    it('shares persisted KV counters across independent Cloudflare isolates via IsolateRateLimiterRegistry', async () => {
      const sharedKv = createFakeKvNamespace();
      const isolateA = new IsolateRateLimiterRegistry();
      const isolateB = new IsolateRateLimiterRegistry();

      const rules = {
        ...DEFAULT_BOOKING_EXTRACTION_LIMITS,
        uidWindowMax: 2,
        uidDailyMax: 10,
        ipWindowMax: 20,
        ipDailyMax: 50
      };

      const limA = isolateA.getOrCreate({
        namespace: 'booking_extract',
        rules,
        env: { RATE_LIMIT_KV: sharedKv }
      });
      const limB = isolateB.getOrCreate({
        namespace: 'booking_extract',
        rules,
        env: { RATE_LIMIT_KV: sharedKv }
      });

      expect(limA.getStoreKind()).toBe('cloudflare_kv');
      expect(limB.getStoreKind()).toBe('cloudflare_kv');

      // Request 1 hits Isolate A
      const r1 = await limA.acquire({ uid: 'uid-cross-iso', clientIp: '198.51.100.20' });
      expect(r1.allowed).toBe(true);
      if (r1.allowed) r1.release();

      // Request 2 hits Isolate B (different isolate, same shared KV)
      const r2 = await limB.acquire({ uid: 'uid-cross-iso', clientIp: '198.51.100.20' });
      expect(r2.allowed).toBe(true);
      if (r2.allowed) r2.release();

      // Request 3 hits Isolate A again -> blocked because KV counter is already 2
      const r3 = await limA.acquire({ uid: 'uid-cross-iso', clientIp: '198.51.100.20' });
      expect(r3.allowed).toBe(false);
      if (!r3.allowed) expect(r3.code).toBe('RATE_LIMIT_UID_WINDOW');
    });

    it('reuses FirestoreRestRateLimitStore across requests when FIREBASE_SERVICE_ACCOUNT_JSON is provided without KV', () => {
      const registry = new IsolateRateLimiterRegistry();
      const fakeSa = JSON.stringify({
        project_id: DEFAULT_FIREBASE_PROJECT_ID,
        client_email: 'rl-worker@influential-odyssey-hggh3.iam.gserviceaccount.com',
        private_key: '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n'
      });

      const first = registry.getOrCreate({
        namespace: 'booking_extract',
        rules: DEFAULT_BOOKING_EXTRACTION_LIMITS,
        env: {
          FIREBASE_SERVICE_ACCOUNT_JSON: fakeSa,
          FIREBASE_PROJECT_ID: DEFAULT_FIREBASE_PROJECT_ID,
          FIRESTORE_DATABASE_ID: DEFAULT_FIRESTORE_DATABASE_ID
        }
      });
      const second = registry.getOrCreate({
        namespace: 'booking_extract',
        rules: DEFAULT_BOOKING_EXTRACTION_LIMITS,
        env: {
          FIREBASE_SERVICE_ACCOUNT_JSON: fakeSa,
          FIREBASE_PROJECT_ID: DEFAULT_FIREBASE_PROJECT_ID,
          FIRESTORE_DATABASE_ID: DEFAULT_FIRESTORE_DATABASE_ID
        }
      });

      expect(first.getStoreKind()).toBe('firestore_rest');
      expect(second).toBe(first);
    });

    it('persists window limits and concurrency guards in CF /api/support/notify when RATE_LIMIT_KV and SUPPORT_NOTIFY_* env overrides are set', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('service_accounts/v1/jwk')) {
          return new Response(JSON.stringify({ keys: [rsaKey.jwk] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' }
          });
        }
        if (url.includes('/accountLifecycle/')) {
          return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
        }
        if (url.includes('/supportTickets/ticket-1')) {
          return new Response(
            JSON.stringify({
              fields: {
                userId: { stringValue: 'uid-support-rl' },
                ticketNumber: { stringValue: 'TK-1001' },
                subject: { stringValue: 'Need help' },
                status: { stringValue: 'open' },
                category: { stringValue: 'technical_issue' }
              }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/supportNotifications/')) {
          return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
        }
        if (url.includes('/supportNotifications?')) {
          return new Response(JSON.stringify({ name: 'ok' }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
      });

      const token = await signTestFirebaseToken(rsaKey, {
        sub: 'uid-support-rl',
        user_id: 'uid-support-rl',
        email: 'support-user@la3ibkw.com'
      });
      const kv = createFakeKvNamespace();
      const env = {
        SUPPORT_EMAIL_ENABLED: 'false',
        RATE_LIMIT_KV: kv,
        SUPPORT_NOTIFY_UID_WINDOW_MAX: '2',
        SUPPORT_NOTIFY_UID_DAILY_MAX: '5',
        SUPPORT_NOTIFY_MAX_CONCURRENT_UID: '1'
      };

      const makeReq = (i: number) =>
        new Request('https://la3ibkw.com/api/support/notify', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://la3ibkw.com',
            Authorization: `Bearer ${token}`,
            'CF-Connecting-IP': '198.51.100.33'
          },
          body: JSON.stringify({ event: 'ticket_created', ticket: { id: 'ticket-1' }, messageContent: `Help ${i}` })
        });

      const r1 = await cfSupportNotifyPost(makeCfContext(makeReq(1), env) as any);
      const r2 = await cfSupportNotifyPost(makeCfContext(makeReq(2), env) as any);
      const r3 = await cfSupportNotifyPost(makeCfContext(makeReq(3), env) as any);

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(r3.headers.get('Retry-After')).toBeTruthy();
      expect(kv.backingMap.size).toBeGreaterThan(0);
    });
  });

  // =========================================================================
  // FINDING 2: Firebase Storage Rules, Lookup Budget, firebase.json & Emulator Tests
  // =========================================================================
  describe('Finding 2: Storage Rules Optimization, Emulator Config & Named-DB Emulator Tests', () => {
    const firebaseJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'firebase.json'), 'utf8'));
    const storageRules = fs.readFileSync(path.resolve(process.cwd(), 'storage.rules'), 'utf8');
    const storageEmulatorTest = fs.readFileSync(
      path.resolve(process.cwd(), 'tests/security/storage-rules-sec05-task5.emulator.test.ts'),
      'utf8'
    );

    it('configures the Storage emulator in firebase.json alongside Auth and Firestore for the named database', () => {
      expect(firebaseJson.storage?.rules).toBe('storage.rules');
      expect(firebaseJson.firestore?.database).toBe(DEFAULT_FIRESTORE_DATABASE_ID);
      expect(firebaseJson.emulators?.storage).toEqual({ host: '127.0.0.1', port: 9199 });
      expect(firebaseJson.emulators?.firestore).toBeDefined();
      expect(firebaseJson.emulators?.auth).toBeDefined();
    });

    it('optimizes isStorageAdmin() in storage.rules to at most 1 firestore.exists + 1 firestore.get (down from 6 calls)', () => {
      const adminFnMatch = storageRules.match(/function isStorageAdmin\(\) \{[\s\S]*?\n    \}/);
      expect(adminFnMatch).toBeTruthy();
      const adminFn = adminFnMatch![0];
      const existsCalls = (adminFn.match(/firestore\.exists\(/g) || []).length;
      const getCalls = (adminFn.match(/firestore\.get\(/g) || []).length;
      expect(existsCalls).toBe(1);
      expect(getCalls).toBe(1);
      expect(adminFn).toContain('request.auth.token.email_verified == true');
      expect(adminFn).toContain('isStorageAdminDataValid');
    });

    it('uses combined helpers for booking uploads and targets the canonical named Firestore database & accountLifecycle tombstones', () => {
      expect(storageRules).toContain(DEFAULT_FIRESTORE_DATABASE_ID);
      expect(storageRules).toContain('function canStorageUserUploadBooking()');
      expect(storageRules).toContain('function isStorageUserEligibleForHostingDirect()');
      expect(storageRules).toContain('function isStorageAccountDeleted()');
      expect(storageRules).toContain("['deleted_by_admin', 'deleted_by_user', 'deletion_pending']");

      // Verify the bookings match block calls canStorageUserUploadBooking() instead of chaining 4 separate lookup helpers
      const bookingsMatch = storageRules.match(/match \/bookings\/\{userId\}\/\{fileName\} \{[\s\S]*?\n    \}/);
      expect(bookingsMatch).toBeTruthy();
      expect(bookingsMatch![0]).toContain('canStorageUserUploadBooking()');
    });

    it('targets the named Firestore database and canonical accountLifecycle collection in storage-rules-sec05-task5.emulator.test.ts', () => {
      expect(storageEmulatorTest).toContain('ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d');
      expect(storageEmulatorTest).toContain("'accountLifecycle'");
      expect(storageEmulatorTest).not.toMatch(/['"]deletedAccounts['"]/);
      expect(storageEmulatorTest).toContain('email_verified: true');
      expect(storageEmulatorTest).toContain('deleted_by_admin');
      expect(storageEmulatorTest).toContain('deleted_by_user');
      expect(storageEmulatorTest).toContain('deletion_pending');
    });
  });

  // =========================================================================
  // FINDING 3: Deleted-Account Tombstone Enforcement in Firestore Rules
  // =========================================================================
  describe('Finding 3: Deleted-Account Tombstone Enforcement Across Firestore Rules', () => {
    const firestoreRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const sec03EmulatorTest = fs.readFileSync(
      path.resolve(process.cwd(), 'tests/security/firestore-rules-sec03.emulator.test.ts'),
      'utf8'
    );

    it('defines isVoluntaryDeletionInProgress(uid) strictly scoped to voluntary deletion_pending', () => {
      const fnMatch = firestoreRules.match(/function isVoluntaryDeletionInProgress\(uid\) \{[\s\S]*?\n    \}/);
      expect(fnMatch).toBeTruthy();
      const fn = fnMatch![0];
      expect(fn).toContain("state == 'deletion_pending'");
      expect(fn).toContain("deletionType == 'voluntary'");
    });

    it('enforces !isAuthAccountDeleted() / isActiveUser() across all previously bypassed Firestore paths', () => {
      // 1. /users/{userId} read blocks permanently deleted accounts
      expect(firestoreRules).toContain(
        'allow read: if isSignedIn() && (isAdmin() || !isAuthAccountDeleted() || isVoluntaryDeletionInProgress(request.auth.uid));'
      );

      // 2. isValidTargetSocialCounterUpdate blocks deleted accounts on follow/friend/block while preserving voluntary deletion cleanup
      const targetSocialFn = firestoreRules.match(/function isValidTargetSocialCounterUpdate\(userId\) \{[\s\S]*?\n    \}/);
      expect(targetSocialFn).toBeTruthy();
      expect(targetSocialFn![0]).toContain('!isAuthAccountDeleted() && keys.hasOnly([\'followerCount\', \'updatedAt\']) && followerAdded');
      expect(targetSocialFn![0]).toContain('!isAuthAccountDeleted() && keys.hasOnly([\'friendCount\', \'updatedAt\']) && friendAdded');
      expect(targetSocialFn![0]).toContain('!isAuthAccountDeleted()\n            && isBlockingTarget');
      expect(targetSocialFn![0]).toContain('(!isAuthAccountDeleted() || isVoluntaryDeletionInProgress(caller))');

      // 3. /games/{gameId} allow update enforces isActiveUser() on Branch 1 (organizer edit/cancel) as well as Branches 2-4
      const gamesUpdateHeader = firestoreRules.match(/allow update: if isSignedIn\(\) && \(\s*isAdmin\(\) \|\| \(\s*isActiveUser\(\) && \(/);
      expect(gamesUpdateHeader).toBeTruthy();

      // 4. /games/{gameId}/invites enforces isActiveUser() / !isAuthAccountDeleted() on read, create, update, delete
      const invitesBlock = firestoreRules.match(/match \/invites\/\{inviteeUserId\} \{[\s\S]*?\n      \}/);
      expect(invitesBlock).toBeTruthy();
      expect(invitesBlock![0]).toContain('!isAuthAccountDeleted()');
      expect(invitesBlock![0]).toContain('isActiveUser() && isGameActionable(getGameData())');
      expect(invitesBlock![0]).not.toContain('!isAuthUserBanned()');

      // 5. /games/{gameId}/messages enforces !isAuthAccountDeleted() on read and isActiveUser() on create
      const messagesBlock = firestoreRules.match(/match \/messages\/\{messageId\} \{\s*function getGameData\(\)[\s\S]*?\n      \}/);
      expect(messagesBlock).toBeTruthy();
      expect(messagesBlock![0]).toContain('allow read: if isParticipant() && (isAdmin() || !isAuthAccountDeleted());');
      expect(messagesBlock![0]).toContain('(isAdmin() || (isActiveUser() && isGameActionable(getGameData())))');

      // 6. /reports/{reportId} enforces !isAuthAccountDeleted() on get and create
      const reportsBlock = firestoreRules.match(/match \/reports\/\{reportId\} \{[\s\S]*?\n    \}/);
      expect(reportsBlock).toBeTruthy();
      expect(reportsBlock![0]).toContain('allow get: if isAdmin() || (isSignedIn() && !isAuthAccountDeleted() && resource.data.reporterId == request.auth.uid);');
      expect(reportsBlock![0]).toContain('allow create: if isSignedIn()\n        && !isAuthAccountDeleted()');

      // 7. /users/{userId}/blocked and /users/{userId}/notifications enforce !isAuthAccountDeleted()
      const blockedBlock = firestoreRules.match(/match \/blocked\/\{blockedUserId\} \{[\s\S]*?\n      \}/);
      expect(blockedBlock).toBeTruthy();
      expect(blockedBlock![0]).toContain('allow create: if isOwner(userId)\n          && !isAuthAccountDeleted()');
      expect(blockedBlock![0]).toContain('allow update: if isOwner(userId)\n          && !isAuthAccountDeleted()');

      const notifBlock = firestoreRules.match(/match \/notifications\/\{notificationId\} \{[\s\S]*?allow delete:[\s\S]*?;\n/);
      expect(notifBlock).toBeTruthy();
      expect(notifBlock![0]).toContain('allow read: if isSignedIn() && request.auth.uid == userId && !isAuthAccountDeleted();');
      expect(notifBlock![0]).toContain('allow update: if isSignedIn()\n          && !isAuthAccountDeleted()');

      // 8. Collection group queries for friendRequests & invites block deleted accounts
      const cgSection = firestoreRules.slice(firestoreRules.indexOf('match /{path=**}/friendRequests/{requesterUserId}'));
      expect((cgSection.match(/!isAuthAccountDeleted\(\)/g) || []).length).toBeGreaterThanOrEqual(2);
    });

    it('uses canonical accountLifecycle `state` schema (never stale `status`) in firestore-rules-sec03.emulator.test.ts', () => {
      expect(sec03EmulatorTest).toContain("state: 'deleted_by_admin'");
      expect(sec03EmulatorTest).toContain("state: 'deleted_by_user'");
      expect(sec03EmulatorTest).toContain("state: 'deletion_pending'");
      expect(sec03EmulatorTest).not.toContain("status: 'deleted_by_admin'");
      expect(sec03EmulatorTest).not.toContain("status: 'deleted_by_user'");
    });
  });

  // =========================================================================
  // FINDING 4: Admin Bootstrap Audit-Log Schema Compliance
  // =========================================================================
  describe('Finding 4: scripts/bootstrap-admin.ts Audit Log Schema Compliance', () => {
    const firestoreRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const modLogsBlock = firestoreRules.match(/match \/moderationLogs\/\{logId\} \{[\s\S]*?\n    \}/)?.[0] || '';

    // Parse allowed action & targetType arrays directly from firestore.rules so drift is immediately caught
    const allowedActions = Array.from(modLogsBlock.matchAll(/'([a-z_]+)'/g)).map((m) => m[1]);

    it('produces grant_admin and revoke_admin audit records that strictly satisfy every /moderationLogs Firestore rule predicate', () => {
      const nowIso = '2026-11-29T16:00:00.000Z';
      const validIdRe = /^[a-zA-Z0-9_-]{1,128}$/;

      const grantLog = buildBootstrapAdminAuditLog({
        logId: 'admin_grant_1700000000000',
        action: 'grant_admin',
        actorUid: 'uid-owner-actor-1',
        targetUid: 'uid-target-admin-1',
        targetEmail: 'admin@la3ibkw.com',
        wasActive: false,
        nowIso
      });

      const revokeLog = buildBootstrapAdminAuditLog({
        logId: 'admin_revoke_1700000000001',
        action: 'revoke_admin',
        actorUid: 'uid-owner-actor-1',
        targetUid: 'uid-target-admin-2',
        targetEmail: 'former-admin@la3ibkw.com',
        wasActive: true,
        nowIso
      });

      // Confirm actions match firestore.rules exact allowlist (not legacy admin_granted/admin_revoked)
      expect(grantLog.action).toBe('grant_admin');
      expect(revokeLog.action).toBe('revoke_admin');
      expect(allowedActions).toContain(grantLog.action);
      expect(allowedActions).toContain(revokeLog.action);

      for (const entry of [grantLog, revokeLog]) {
        expect(validIdRe.test(entry.id)).toBe(true);
        expect(validIdRe.test(entry.targetId)).toBe(true);
        expect(entry.moderatorId).toBe('uid-owner-actor-1');
        expect(entry.targetType).toBe('admin');
        expect(allowedActions).toContain(entry.targetType);
        expect(entry.outcome).toBe('success');
        expect(typeof entry.createdAt).toBe('string');
        expect(entry.createdAt).toBe(nowIso);

        // Critical Task 7 Finding 4 fix: previousState and updatedState MUST be strings <= 500 chars (never objects!)
        expect(typeof entry.previousState).toBe('string');
        expect(entry.previousState.length).toBeGreaterThan(0);
        expect(entry.previousState.length).toBeLessThanOrEqual(500);

        expect(typeof entry.updatedState).toBe('string');
        expect(entry.updatedState.length).toBeGreaterThan(0);
        expect(entry.updatedState.length).toBeLessThanOrEqual(500);

        expect(typeof entry.details).toBe('string');
        expect(entry.details.length).toBeLessThanOrEqual(2000);
        expect(Array.isArray(entry.modifiedFields)).toBe(true);
        expect(entry.modifiedFields.every((f) => typeof f === 'string')).toBe(true);
      }

      expect(grantLog.previousState).toContain('active=false');
      expect(grantLog.updatedState).toContain('active=true');
      expect(revokeLog.previousState).toContain('active=true');
      expect(revokeLog.updatedState).toContain('active=false');
    });

    it('keeps previousState, updatedState, and details within Firestore rule length bounds', () => {
      const entry = buildBootstrapAdminAuditLog({
        logId: 'admin_grant_bounds_test',
        action: 'grant_admin',
        actorUid: 'uid-actor',
        targetUid: 'uid-target',
        targetEmail: 'a@la3ibkw.com',
        wasActive: false,
        nowIso: new Date().toISOString()
      });
      expect(entry.details.length).toBeLessThanOrEqual(2000);
      expect(entry.previousState.length).toBeLessThanOrEqual(500);
      expect(entry.updatedState.length).toBeLessThanOrEqual(500);
    });

    it('decodes Firebase ID token UIDs accurately so actorUid matches request.auth.uid in Firestore rules', async () => {
      const token = await signTestFirebaseToken(rsaKey, {
        user_id: 'uid-decoded-admin-42',
        sub: 'uid-decoded-admin-42',
        email: 'owner@la3ibkw.com'
      });
      expect(decodeFirebaseIdTokenUid(token)).toBe('uid-decoded-admin-42');
      expect(decodeFirebaseIdTokenUid('not-a-jwt')).toBeNull();
      expect(decodeFirebaseIdTokenUid('')).toBeNull();
    });

    it('parses CLI flags cleanly without triggering main execution on import', () => {
      const parsed = parseArgs([
        '--action', 'grant',
        '--uid', 'uid_123',
        '--email', 'Admin@La3ibKW.com',
        '--actor-uid', 'uid_owner',
        '--dry-run'
      ]);
      expect(parsed.action).toBe('grant');
      expect(parsed.uid).toBe('uid_123');
      expect(parsed.email).toBe('admin@la3ibkw.com');
      expect(parsed.actorUid).toBe('uid_owner');
      expect(parsed.actorUidExplicit).toBe(true);
      expect(parsed.execute).toBe(false);
    });
  });
});
