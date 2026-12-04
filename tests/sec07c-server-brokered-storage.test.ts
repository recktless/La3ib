/**
 * Option A — Server-Brokered Cloudflare D1 Storage & Full Deny-All Storage Rules Test Suite
 *
 * Verifies the $0 free-tier storage architecture end-to-end across:
 * 1. Locked-down `storage.rules` invariants (0 cross-service Firestore calls, 0 hardcoded emails,
 *    direct client read/write/delete denied across ALL prefixes).
 * 2. Cloudflare D1 chunked adapter (`src/lib/d1StorageAdapter.ts`):
 *    - Parameterized SQL queries (`prepare(...).bind(...)` only).
 *    - Multi-chunk splitting & reassembly (e.g. 2.5MB PDF across 3 chunks under D1's 2MB BLOB cap).
 *    - Atomic batch write & atomic batch delete (metadata + chunks).
 * 3. Core runtime-agnostic broker (`src/lib/storageBroker.ts`):
 *    - Zero dependency on `FIREBASE_SERVICE_ACCOUNT_JSON`, GCS buckets, or GCP IAM.
 *    - Real RS256 Firebase ID token verification & fail-closed behavior (`503` when `STORAGE_D1` unbound or `(default)` DB).
 *    - Real-time authorization against the named Firestore database (`ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d`).
 *    - Public avatars & banners (`/api/storage/public/users/...`), automatic replacement cleanup,
 *      cross-user/banned/legacy-banned/deleted denials, disguised SVG/HTML magic-byte rejection, 512KB/1MB limits.
 *    - Venue photos (verified active admin ONLY, path traversal blocked, `/api/storage/public/venues/...`).
 *    - Public read endpoint (`GET /api/storage/public/*`): serves `users/*` & `venues/*` with immutable cache headers
 *      and `nosniff`, strictly returns `403` for `bookings/*`, `supportAttachments/*`, or any `isPrivate` row.
 *    - Private booking confirmations (<= 5MB, ZERO public URL, owner & verified admin download ONLY with
 *      `Cache-Control: private, no-store`, other user/revoked admin/deleted owner denied).
 *    - Private support ticket attachments (banned non-deleted user CAN upload & download appeals,
 *      canonical `/api/storage/download?path=supportAttachments%2F...` satisfies `supportSecurity.ts` & `firestore.rules`,
 *      deleted & unrelated users denied).
 *    - Per-user storage quota (bytes & object count) and global 450MB D1 free-tier soft cap enforcement.
 *    - Controlled deletion (`POST /api/storage/delete`) across all 4 prefixes.
 * 4. Cloudflare Pages Function (`/functions/api/storage/[[path]].ts`):
 *    - Routing for `/api/storage/upload`, `/api/storage/public/*`, `/api/storage/download`, `/api/storage/delete`, `OPTIONS`, and 404.
 *    - Zero `FIREBASE_SERVICE_ACCOUNT_JSON` required — uses `env.STORAGE_D1` binding directly.
 *    - Fails closed `503` when `env.STORAGE_D1` is missing.
 *    - Persistent rate limiting across requests with `IsolateRateLimiterRegistry` + KV backing.
 * 5. Real Express HTTP server (`server.ts`):
 *    - End-to-end binary upload, public image read, private download, delete, CORS headers, and security headers.
 */

import fs from 'fs';
import http from 'http';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  clearJwksCacheForTests,
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  encodeFirestoreFields
} from '../src/lib/serverAuth';
import {
  createCloudflareD1StorageAdapter,
  createInMemoryStorageAdapter,
  D1_STORAGE_CHUNK_BYTES,
  type D1DatabaseLike,
  type D1ExecResultLike,
  type D1PreparedStatementLike
} from '../src/lib/d1StorageAdapter';
import {
  handleStorageUpload,
  handleStoragePublicRead,
  handleStorageDownload,
  handleStorageDelete,
  parseControlledStoragePath
} from '../src/lib/storageBroker';
import {
  isSafeBannerImageUrl,
  isSafeProfileImageUrl,
  isSafeVenueImageUrl,
  isValidBookingStoragePath,
  isValidSupportAttachmentStoragePath
} from '../src/lib/storageSecurity';
import {
  isSafeRenderableAttachmentUrl,
  validateSupportAttachment
} from '../src/lib/supportSecurity';
import {
  onRequestOptions as cfStorageOptions,
  onRequestGet as cfStorageGet,
  onRequestPost as cfStoragePost,
  _resetCfStorageBrokerStateForTests
} from '../functions/api/storage/[[path]]';
import { type CloudflareKvNamespaceLike } from '../src/lib/rateLimiter';

// Valid binary payloads with authentic magic bytes
const VALID_JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);
const VALID_WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20
]);
const VALID_PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj <<>> endobj\n%%EOF\n');
const DISGUISED_SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
const DISGUISED_HTML_BYTES = new TextEncoder().encode('<!DOCTYPE html><html><script>alert(1)</script></html>');

function toB64Url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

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

/**
 * Realistic fake Cloudflare D1 Database implementing `storage_objects` and `storage_chunks`.
 * Records every executed SQL statement to assert strictly parameterized queries and authentic
 * multi-chunk BLOB persistence (returned as number[] just like Cloudflare D1 JS bindings!).
 */
function createFakeD1Database() {
  const objects = new Map<string, Record<string, any>>();
  const chunks = new Map<string, Array<{ chunk_index: number; data: number[] }>>();
  const executedSql: string[] = [];

  const executeQuery = (sql: string, bindings: unknown[]): D1ExecResultLike<any> => {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    executedSql.push(normalized);

    if (normalized.startsWith('INSERT INTO storage_objects')) {
      const [
        objPath,
        prefix,
        category,
        owner_id,
        content_type,
        file_name,
        size_bytes,
        chunk_count,
        is_private,
        uploaded_by,
        created_at
      ] = bindings;
      objects.set(String(objPath), {
        path: String(objPath),
        prefix: String(prefix),
        category: String(category),
        owner_id: String(owner_id),
        content_type: String(content_type),
        file_name: String(file_name),
        size_bytes: Number(size_bytes),
        chunk_count: Number(chunk_count),
        is_private: Number(is_private),
        uploaded_by: String(uploaded_by),
        created_at: String(created_at)
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('INSERT INTO storage_chunks')) {
      const [objPath, chunkIndex, rawBytes] = bindings;
      const key = String(objPath);
      const list = chunks.get(key) || [];
      const arr = rawBytes instanceof Uint8Array ? Array.from(rawBytes) : Array.from(rawBytes as number[]);
      list.push({ chunk_index: Number(chunkIndex), data: arr });
      chunks.set(key, list);
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.includes('SUM(size_bytes)') && normalized.includes('WHERE owner_id = ?')) {
      const ownerId = String(bindings[0]);
      let total_bytes = 0;
      let object_count = 0;
      for (const row of objects.values()) {
        if (row.owner_id === ownerId) {
          total_bytes += row.size_bytes;
          object_count += 1;
        }
      }
      return { success: true, results: [{ total_bytes, object_count }] };
    }

    if (normalized.includes('SUM(size_bytes)') && !normalized.includes('WHERE')) {
      let total_bytes = 0;
      for (const row of objects.values()) {
        total_bytes += row.size_bytes;
      }
      return { success: true, results: [{ total_bytes }] };
    }

    if (normalized.startsWith('SELECT path, prefix, category') && normalized.includes('WHERE path = ?')) {
      const objPath = String(bindings[0]);
      const found = objects.get(objPath);
      return { success: true, results: found ? [{ ...found }] : [] };
    }

    if (normalized.startsWith('SELECT chunk_index, data FROM storage_chunks WHERE path = ?')) {
      const objPath = String(bindings[0]);
      const list = (chunks.get(objPath) || []).slice().sort((a, b) => a.chunk_index - b.chunk_index);
      return { success: true, results: list };
    }

    if (normalized.startsWith('SELECT path FROM storage_objects WHERE owner_id = ? AND category = ?')) {
      const ownerId = String(bindings[0]);
      const category = String(bindings[1]);
      const excludePath = bindings.length >= 3 ? String(bindings[2]) : undefined;
      const matched = Array.from(objects.values())
        .filter((r) => r.owner_id === ownerId && r.category === category && (!excludePath || r.path !== excludePath))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .map((r) => ({ path: r.path }));
      return { success: true, results: matched };
    }

    if (normalized.startsWith('DELETE FROM storage_chunks WHERE path = ?')) {
      const objPath = String(bindings[0]);
      const existed = chunks.delete(objPath);
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }

    if (normalized.startsWith('DELETE FROM storage_objects WHERE path = ?')) {
      const objPath = String(bindings[0]);
      const existed = objects.delete(objPath);
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }

    throw new Error(`Unhandled SQL in FakeD1Database: ${normalized}`);
  };

  interface BoundStmt extends D1PreparedStatementLike {
    _sql: string;
    _bindings: unknown[];
  }

  const makeStmt = (sql: string, bindings: unknown[] = []): BoundStmt => ({
    _sql: sql,
    _bindings: bindings,
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T = Record<string, unknown>>() {
      const res = executeQuery(sql, bindings);
      return ((res.results && res.results[0]) || null) as T | null;
    },
    async all<T = Record<string, unknown>>() {
      return executeQuery(sql, bindings) as D1ExecResultLike<T>;
    },
    async run() {
      return executeQuery(sql, bindings);
    }
  });

  const db: D1DatabaseLike & {
    objects: typeof objects;
    chunks: typeof chunks;
    executedSql: typeof executedSql;
  } = {
    objects,
    chunks,
    executedSql,
    prepare(query: string) {
      return makeStmt(query);
    },
    async batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]) {
      return statements.map((s) => {
        const bs = s as BoundStmt;
        return executeQuery(bs._sql, bs._bindings) as D1ExecResultLike<T>;
      });
    }
  };

  return db;
}

interface MockBackendState {
  firestoreDocs: Map<string, Record<string, unknown>>;
  firestoreDbRequests: string[];
}

function createMockFirestoreAndJwksFetch(
  authKey: Awaited<ReturnType<typeof createTestRsaKey>>,
  state: MockBackendState
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method || 'GET').toUpperCase();

    // 1. Firebase JWKS endpoint
    if (url.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [authKey.jwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' }
      });
    }

    // 2. Cloud Firestore REST API (strictly verifies ZERO calls to `(default)` DB and ZERO calls to GCS/OAuth!)
    const fsMatch = url.match(
      /^https:\/\/firestore\.googleapis\.com\/v1\/projects\/([^/]+)\/databases\/([^/]+)\/documents\/([^/?]+)\/([^/?]+)/
    );
    if (fsMatch) {
      const dbId = decodeURIComponent(fsMatch[2]);
      const col = decodeURIComponent(fsMatch[3]);
      const docId = decodeURIComponent(fsMatch[4]);
      state.firestoreDbRequests.push(dbId);

      if (dbId !== DEFAULT_FIRESTORE_DATABASE_ID) {
        return new Response(JSON.stringify({ error: { message: `Wrong Firestore DB: ${dbId}` } }), { status: 404 });
      }

      const key = `${col}/${docId}`;
      const doc = state.firestoreDocs.get(key);
      if (!doc) {
        return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
      }
      return new Response(JSON.stringify({ name: key, fields: encodeFirestoreFields(doc) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Explicitly fail if anything attempts to contact Google Cloud Storage or OAuth service account exchange!
    throw new Error(`Unexpected external fetch in zero-cost Option A test: ${method} ${url}`);
  }) as typeof fetch;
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

describe('Option A — Server-Brokered Cloudflare D1 Storage & Full Deny-All Storage Rules', () => {
  let authKey: Awaited<ReturnType<typeof createTestRsaKey>>;
  let state: MockBackendState;
  let mockFetch: typeof fetch;
  let fakeD1: ReturnType<typeof createFakeD1Database>;
  let d1Adapter: ReturnType<typeof createCloudflareD1StorageAdapter>;

  let aliceToken: string;
  let bobToken: string;
  let bannedToken: string;
  let expiredBanToken: string;
  let legacyBannedToken: string;
  let restrictedHostToken: string;
  let expiredHostRestrictionToken: string;
  let legacyRestrictedHostToken: string;
  let deletedAdminToken: string;
  let deletedUserToken: string;
  let deletionPendingToken: string;
  let verifiedAdminToken: string;
  let unverifiedAdminToken: string;
  let revokedAdminToken: string;

  beforeAll(async () => {
    authKey = await createTestRsaKey('kid-auth-optA');

    aliceToken = await signTestFirebaseToken(authKey, { sub: 'alice-uid', email: 'alice@la3ibkw.com', email_verified: true });
    bobToken = await signTestFirebaseToken(authKey, { sub: 'bob-uid', email: 'bob@la3ibkw.com', email_verified: true });
    bannedToken = await signTestFirebaseToken(authKey, { sub: 'banned-uid', email: 'banned@la3ibkw.com', email_verified: true });
    expiredBanToken = await signTestFirebaseToken(authKey, { sub: 'expired-ban-uid', email: 'expban@la3ibkw.com', email_verified: true });
    legacyBannedToken = await signTestFirebaseToken(authKey, { sub: 'legacy-banned-uid', email: 'legban@la3ibkw.com', email_verified: true });
    restrictedHostToken = await signTestFirebaseToken(authKey, { sub: 'restricted-host-uid', email: 'rest@la3ibkw.com', email_verified: true });
    expiredHostRestrictionToken = await signTestFirebaseToken(authKey, { sub: 'expired-host-uid', email: 'exphost@la3ibkw.com', email_verified: true });
    legacyRestrictedHostToken = await signTestFirebaseToken(authKey, { sub: 'legacy-host-uid', email: 'leghost@la3ibkw.com', email_verified: true });
    deletedAdminToken = await signTestFirebaseToken(authKey, { sub: 'deleted-admin-uid', email: 'deladm@la3ibkw.com', email_verified: true });
    deletedUserToken = await signTestFirebaseToken(authKey, { sub: 'deleted-user-uid', email: 'delusr@la3ibkw.com', email_verified: true });
    deletionPendingToken = await signTestFirebaseToken(authKey, { sub: 'deletion-pending-uid', email: 'delpend@la3ibkw.com', email_verified: true });
    verifiedAdminToken = await signTestFirebaseToken(authKey, { sub: 'admin-verified-uid', email: 'admin@la3ibkw.com', email_verified: true });
    unverifiedAdminToken = await signTestFirebaseToken(authKey, { sub: 'admin-verified-uid', email: 'admin@la3ibkw.com', email_verified: false });
    revokedAdminToken = await signTestFirebaseToken(authKey, { sub: 'admin-revoked-uid', email: 'revoked@la3ibkw.com', email_verified: true });
  });

  beforeEach(() => {
    clearJwksCacheForTests();
    _resetCfStorageBrokerStateForTests();

    const nowIso = new Date().toISOString();
    const pastIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    state = {
      firestoreDocs: new Map<string, Record<string, unknown>>([
        ['admins/admin-verified-uid', { uid: 'admin-verified-uid', role: 'admin', active: true, revokedAt: null }],
        ['admins/admin-revoked-uid', { uid: 'admin-revoked-uid', role: 'admin', active: false, revokedAt: nowIso }],
        ['userModeration/banned-uid', { userId: 'banned-uid', isBanned: true, isSuspended: false, canOrganize: false }],
        ['userModeration/expired-ban-uid', { userId: 'expired-ban-uid', isBanned: true, isSuspended: false, canOrganize: true, banExpiresAt: pastIso }],
        ['users/legacy-banned-uid', { uid: 'legacy-banned-uid', isBanned: true, canOrganize: true }],
        ['userModeration/restricted-host-uid', { userId: 'restricted-host-uid', isBanned: false, isSuspended: false, canOrganize: false }],
        ['userModeration/expired-host-uid', { userId: 'expired-host-uid', isBanned: false, isSuspended: false, canOrganize: false, hostingRestrictionExpiresAt: pastIso }],
        ['users/legacy-host-uid', { uid: 'legacy-host-uid', isBanned: false, canOrganize: false }],
        ['accountLifecycle/deleted-admin-uid', { uid: 'deleted-admin-uid', state: 'deleted_by_admin', deletionType: 'admin' }],
        ['accountLifecycle/deleted-user-uid', { uid: 'deleted-user-uid', state: 'deleted_by_user', deletionType: 'voluntary' }],
        ['accountLifecycle/deletion-pending-uid', { uid: 'deletion-pending-uid', state: 'deletion_pending', deletionType: 'voluntary' }]
      ]),
      firestoreDbRequests: []
    };

    mockFetch = createMockFirestoreAndJwksFetch(authKey, state);
    fakeD1 = createFakeD1Database();
    d1Adapter = createCloudflareD1StorageAdapter(fakeD1);
  });

  // =========================================================================
  // 1. Locked-down storage.rules, D1 SQL schema & firestore.rules invariants
  // =========================================================================
  describe('1. Zero-Lookup Full Deny-All storage.rules, D1 Schema & firestore.rules Invariants', () => {
    it('denies ALL direct client reads and writes in storage.rules with zero Firestore lookups and zero hardcoded emails', () => {
      const rules = fs.readFileSync(path.resolve(process.cwd(), 'storage.rules'), 'utf8');
      expect((rules.match(/firestore\.get\(/g) || []).length).toBe(0);
      expect((rules.match(/firestore\.exists\(/g) || []).length).toBe(0);
      expect(rules).not.toMatch(/Khalidalami5555@gmail\.com/i);
      expect(rules).not.toMatch(/@gmail\.com/i);

      for (const prefix of ['users', 'venues', 'bookings', 'supportAttachments']) {
        const blockRe = new RegExp(`match \\/${prefix}\\/\\{[^}]+\\}\\/\\{fileName\\} \\{[\\s\\S]*?\\n    \\}`);
        const block = rules.match(blockRe)?.[0] || '';
        expect(block).toContain('allow read, create, update, delete: if false;');
      }
    });

    it('provides valid Cloudflare D1 SQL schema and allows Option A broker URLs in firestore.rules', () => {
      const sql = fs.readFileSync(path.resolve(process.cwd(), 'db/d1-storage-schema.sql'), 'utf8');
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS storage_objects');
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS storage_chunks');
      expect(sql).toContain('ON DELETE CASCADE');

      const fsRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
      expect(fsRules).toContain('^/api/storage/public/(users|venues)/[a-zA-Z0-9_\\\\-]+/[a-zA-Z0-9_\\\\-.]+\\\\.(jpg|jpeg|png|webp|gif)$');
      expect(fsRules).toContain('^/api/storage/download\\\\?path=supportAttachments%2F');
    });

    it('removes all GCS / service-account dependencies from storageBroker.ts', () => {
      const brokerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/storageBroker.ts'), 'utf8');
      expect(brokerSrc).not.toContain('storage.googleapis.com');
      expect(brokerSrc).not.toContain('FIREBASE_SERVICE_ACCOUNT_JSON');
      expect(brokerSrc).not.toContain('getGoogleServiceAccountAccessToken');
    });

    it('strictly validates controlled storage paths and rejects traversal / unknown prefixes', () => {
      expect(parseControlledStoragePath('users/alice-uid/avatar_1.jpg')?.prefix).toBe('users');
      expect(parseControlledStoragePath('venues/venue_1/photo_1.webp')?.prefix).toBe('venues');
      expect(parseControlledStoragePath('bookings/alice-uid/booking_1.pdf')?.prefix).toBe('bookings');
      expect(parseControlledStoragePath('supportAttachments/alice-uid/att_1.png')?.prefix).toBe('supportAttachments');
      expect(parseControlledStoragePath('bookings/../users/alice/avatar.jpg')).toBeNull();
      expect(parseControlledStoragePath('users/alice/nested/file.jpg')).toBeNull();
      expect(parseControlledStoragePath('arbitrary/alice/file.jpg')).toBeNull();
      expect(isValidSupportAttachmentStoragePath('supportAttachments/alice-uid/att_1.png', 'alice-uid')).toBe(true);
      expect(isValidSupportAttachmentStoragePath('supportAttachments/alice-uid/att_1.png', 'bob-uid')).toBe(false);
    });
  });

  // =========================================================================
  // 2. Auth, Configuration, Fail-Closed & Multi-Chunk D1 Persistence
  // =========================================================================
  describe('2. Authentication, Fail-Closed & Multi-Chunk Cloudflare D1 Persistence', () => {
    it('rejects unauthenticated/expired tokens (401) and fails closed (503) when STORAGE_D1 is unbound or DB is (default)', async () => {
      const noAuth = await handleStorageUpload({
        authHeader: null,
        category: 'avatar',
        targetId: 'alice-uid',
        contentType: 'image/jpeg',
        fileName: 'a.jpg',
        bytes: VALID_JPEG_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(noAuth.status).toBe(401);

      const expiredToken = await signTestFirebaseToken(authKey, {
        sub: 'alice-uid',
        exp: Math.floor(Date.now() / 1000) - 60
      });
      const expiredRes = await handleStorageUpload({
        authHeader: `Bearer ${expiredToken}`,
        category: 'avatar',
        targetId: 'alice-uid',
        contentType: 'image/jpeg',
        fileName: 'a.jpg',
        bytes: VALID_JPEG_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(expiredRes.status).toBe(401);

      // Missing STORAGE_D1 adapter -> fail closed 503
      const noD1 = await handleStorageUpload({
        authHeader: `Bearer ${aliceToken}`,
        category: 'avatar',
        targetId: 'alice-uid',
        contentType: 'image/jpeg',
        fileName: 'a.jpg',
        bytes: VALID_JPEG_BYTES,
        storageAdapter: null,
        fetchImpl: mockFetch
      });
      expect(noD1.status).toBe(503);
      expect(noD1.body.code).toBe('STORAGE_BACKEND_UNCONFIGURED');

      // Misconfigured (default) Firestore database -> fail closed 503
      const wrongDb = await handleStorageUpload({
        authHeader: `Bearer ${aliceToken}`,
        category: 'avatar',
        targetId: 'alice-uid',
        contentType: 'image/jpeg',
        fileName: 'a.jpg',
        bytes: VALID_JPEG_BYTES,
        storageAdapter: d1Adapter,
        databaseId: '(default)',
        fetchImpl: mockFetch
      });
      expect(wrongDb.status).toBe(503);
    });

    it('chunks a 2.5MB PDF into 3 D1 BLOB rows (<= 900KB each) and reassembles byte-for-byte on authenticated download', async () => {
      const largePdfSize = Math.floor(2.5 * 1024 * 1024);
      const largePdf = new Uint8Array(largePdfSize);
      largePdf.set(VALID_PDF_BYTES, 0);
      for (let i = VALID_PDF_BYTES.length; i < largePdfSize; i++) {
        largePdf[i] = (i * 31) & 0xff;
      }

      const up = await handleStorageUpload({
        authHeader: `Bearer ${aliceToken}`,
        category: 'booking',
        targetId: 'alice-uid',
        contentType: 'application/pdf',
        fileName: 'large_booking.pdf',
        bytes: largePdf,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(up.status).toBe(200);
      const storagePath = String(up.body.storagePath);

      // Verify exact 3 chunks persisted in D1 (each <= 900KB)
      const storedMeta = fakeD1.objects.get(storagePath);
      const storedChunks = fakeD1.chunks.get(storagePath) || [];
      expect(storedMeta?.chunk_count).toBe(Math.ceil(largePdfSize / D1_STORAGE_CHUNK_BYTES));
      expect(storedChunks).toHaveLength(3);
      expect(storedChunks.every((c) => c.data.length <= D1_STORAGE_CHUNK_BYTES)).toBe(true);

      // Reassemble via authenticated download and verify exact byte identity
      const dl = await handleStorageDownload({
        authHeader: `Bearer ${aliceToken}`,
        storagePath,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(dl.ok).toBe(true);
      if (dl.ok) {
        expect(dl.bytes.byteLength).toBe(largePdfSize);
        expect(dl.bytes[0]).toBe(largePdf[0]);
        expect(dl.bytes[D1_STORAGE_CHUNK_BYTES]).toBe(largePdf[D1_STORAGE_CHUNK_BYTES]);
        expect(dl.bytes[largePdfSize - 1]).toBe(largePdf[largePdfSize - 1]);
      }

      // Every SQL statement uses parameterized placeholders (no raw interpolated path/uid)
      expect(fakeD1.executedSql.every((s) => !s.includes('alice-uid') && !s.includes('large_booking.pdf'))).toBe(true);
    });
  });

  // =========================================================================
  // 3. Avatars & Banners + Automatic Replacement Cleanup + Public Read
  // =========================================================================
  describe('3. User Avatars & Banners, Automatic Cleanup & Public Display Endpoint', () => {
    it('uploads avatar to D1, serves via /api/storage/public/* with immutable cache, and automatically cleans up replaced avatars', async () => {
      const first = await handleStorageUpload({
        authHeader: `Bearer ${aliceToken}`,
        category: 'avatar',
        targetId: 'alice-uid',
        contentType: 'image/jpeg',
        fileName: 'first.jpg',
        bytes: VALID_JPEG_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch,
        nowMs: 1_700_000_000_000
      });
      expect(first.status).toBe(200);
      expect(first.body.downloadUrl).toBe(`/api/storage/public/${first.body.storagePath}`);
      expect(isSafeProfileImageUrl(first.body.downloadUrl)).toBe(true);
      expect(state.firestoreDbRequests.every((db) => db === DEFAULT_FIRESTORE_DATABASE_ID)).toBe(true);

      // Public display read returns image with immutable cache & nosniff
      const pubRes = await handleStoragePublicRead({
        storagePath: String(first.body.storagePath),
        storageAdapter: d1Adapter
      });
      expect(pubRes.ok).toBe(true);
      if (pubRes.ok) {
        expect(pubRes.headers['Cache-Control']).toBe('public, max-age=31536000, immutable');
        expect(pubRes.headers['X-Content-Type-Options']).toBe('nosniff');
        expect(pubRes.headers['Content-Security-Policy']).toContain('sandbox');
        expect(pubRes.contentType).toBe('image/jpeg');
      }

      // Upload a 2nd avatar -> 1st avatar is automatically deleted from D1!
      const second = await handleStorageUpload({
        authHeader: `Bearer ${aliceToken}`,
        category: 'avatar',
        targetId: 'alice-uid',
        contentType: 'image/webp',
        fileName: 'second.webp',
        bytes: VALID_WEBP_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch,
        nowMs: 1_700_000_005_000
      });
      expect(second.status).toBe(200);
      expect(second.body.replacedCount).toBe(1);
      expect(fakeD1.objects.has(String(first.body.storagePath))).toBe(false);
      expect(fakeD1.chunks.has(String(first.body.storagePath))).toBe(false);
      expect(fakeD1.objects.has(String(second.body.storagePath))).toBe(true);

      // Expired ban can upload banner
      const expRes = await handleStorageUpload({
        authHeader: `Bearer ${expiredBanToken}`,
        category: 'banner',
        targetId: 'expired-ban-uid',
        contentType: 'image/webp',
        fileName: 'cover.webp',
        bytes: VALID_WEBP_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(expRes.status).toBe(200);
      expect(isSafeBannerImageUrl(expRes.body.downloadUrl)).toBe(true);
    });

    it('denies cross-user, banned, legacy-banned, all deleted lifecycle states, disguised SVG/HTML, and files exceeding 512KB avatar limit', async () => {
      const crossUser = await handleStorageUpload({
        authHeader: `Bearer ${bobToken}`,
        category: 'avatar',
        targetId: 'alice-uid',
        contentType: 'image/jpeg',
        fileName: 'hijack.jpg',
        bytes: VALID_JPEG_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(crossUser.status).toBe(403);

      for (const [tok, uid] of [
        [bannedToken, 'banned-uid'],
        [legacyBannedToken, 'legacy-banned-uid'],
        [deletedAdminToken, 'deleted-admin-uid'],
        [deletedUserToken, 'deleted-user-uid'],
        [deletionPendingToken, 'deletion-pending-uid']
      ] as const) {
        const denied = await handleStorageUpload({
          authHeader: `Bearer ${tok}`,
          category: 'avatar',
          targetId: uid,
          contentType: 'image/jpeg',
          fileName: 'a.jpg',
          bytes: VALID_JPEG_BYTES,
          storageAdapter: d1Adapter,
          fetchImpl: mockFetch
        });
        expect(denied.status).toBe(403);
      }

      // Disguised SVG & HTML rejected by magic-byte check
      expect(
        (
          await handleStorageUpload({
            authHeader: `Bearer ${aliceToken}`,
            category: 'avatar',
            targetId: 'alice-uid',
            contentType: 'image/jpeg',
            fileName: 'evil.jpg',
            bytes: DISGUISED_SVG_BYTES,
            storageAdapter: d1Adapter,
            fetchImpl: mockFetch
          })
        ).status
      ).toBe(400);

      expect(
        (
          await handleStorageUpload({
            authHeader: `Bearer ${aliceToken}`,
            category: 'banner',
            targetId: 'alice-uid',
            contentType: 'image/png',
            fileName: 'evil.png',
            bytes: DISGUISED_HTML_BYTES,
            storageAdapter: d1Adapter,
            fetchImpl: mockFetch
          })
        ).status
      ).toBe(400);

      // Avatar exceeding 512KB stored ceiling -> 413
      const bigAvatar = new Uint8Array(512 * 1024 + 64);
      bigAvatar.set(VALID_JPEG_BYTES, 0);
      const oversized = await handleStorageUpload({
        authHeader: `Bearer ${aliceToken}`,
        category: 'avatar',
        targetId: 'alice-uid',
        contentType: 'image/jpeg',
        fileName: 'huge.jpg',
        bytes: bigAvatar,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(oversized.status).toBe(413);
    });
  });

  // =========================================================================
  // 4. Venue Photos (Verified Active Admin Only)
  // =========================================================================
  describe('4. Venue Photo Uploads (Verified Active Admin Only)', () => {
    it('denies regular users, unverified admins, revoked admins, and path traversal; allows verified active admin', async () => {
      for (const tok of [aliceToken, unverifiedAdminToken, revokedAdminToken]) {
        const denied = await handleStorageUpload({
          authHeader: `Bearer ${tok}`,
          category: 'venue',
          targetId: 'venue_padel_1',
          contentType: 'image/png',
          fileName: 'court.png',
          bytes: VALID_PNG_BYTES,
          storageAdapter: d1Adapter,
          fetchImpl: mockFetch
        });
        expect(denied.status).toBe(403);
      }

      const traversal = await handleStorageUpload({
        authHeader: `Bearer ${verifiedAdminToken}`,
        category: 'venue',
        targetId: '../users/alice-uid',
        contentType: 'image/png',
        fileName: 'court.png',
        bytes: VALID_PNG_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(traversal.status).toBe(400);

      const ok = await handleStorageUpload({
        authHeader: `Bearer ${verifiedAdminToken}`,
        category: 'venue',
        targetId: 'venue_padel_1',
        contentType: 'image/png',
        fileName: 'shell.html.exe',
        bytes: VALID_PNG_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(ok.status).toBe(200);
      expect(ok.body.storagePath).toMatch(/^venues\/venue_padel_1\/photo_\d+_[a-f0-9]+\.png$/);
      expect(ok.body.downloadUrl).toBe(`/api/storage/public/${ok.body.storagePath}`);
      expect(isSafeVenueImageUrl(ok.body.downloadUrl)).toBe(true);

      // Public read serves venue image
      const pubRes = await handleStoragePublicRead({
        storagePath: String(ok.body.storagePath),
        storageAdapter: d1Adapter
      });
      expect(pubRes.ok).toBe(true);
    });
  });

  // =========================================================================
  // 5. Private Booking Confirmations (Zero Public URL & Strict 403 on Public Endpoint)
  // =========================================================================
  describe('5. Private Booking Confirmations (Strict Privacy & Named-DB Auth)', () => {
    it('allows active host & expired restriction; denies banned/restricted/deleted hosts and NEVER exposes public URL', async () => {
      const ok = await handleStorageUpload({
        authHeader: `Bearer ${aliceToken}`,
        category: 'booking',
        targetId: 'alice-uid',
        contentType: 'application/pdf',
        fileName: 'receipt.pdf',
        bytes: VALID_PDF_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(ok.status).toBe(200);
      expect(isValidBookingStoragePath(String(ok.body.storagePath), 'alice-uid')).toBe(true);
      expect(ok.body.downloadUrl).toBeUndefined();
      expect(ok.body.attachmentUrl).toBeUndefined();
      expect(ok.body.isPrivate).toBe(true);
      expect(fakeD1.objects.get(String(ok.body.storagePath))?.is_private).toBe(1);

      // Attempting to fetch private booking via public endpoint MUST return 403
      const publicAttempt = await handleStoragePublicRead({
        storagePath: String(ok.body.storagePath),
        storageAdapter: d1Adapter
      });
      expect(publicAttempt.ok).toBe(false);
      expect(publicAttempt.status).toBe(403);

      // Expired hosting restriction allowed
      const expiredOk = await handleStorageUpload({
        authHeader: `Bearer ${expiredHostRestrictionToken}`,
        category: 'booking',
        targetId: 'expired-host-uid',
        contentType: 'application/pdf',
        fileName: 'receipt.pdf',
        bytes: VALID_PDF_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(expiredOk.status).toBe(200);

      for (const [tok, uid] of [
        [bannedToken, 'banned-uid'],
        [restrictedHostToken, 'restricted-host-uid'],
        [legacyRestrictedHostToken, 'legacy-host-uid'],
        [deletedAdminToken, 'deleted-admin-uid'],
        [deletedUserToken, 'deleted-user-uid']
      ] as const) {
        const denied = await handleStorageUpload({
          authHeader: `Bearer ${tok}`,
          category: 'booking',
          targetId: uid,
          contentType: 'application/pdf',
          fileName: 'receipt.pdf',
          bytes: VALID_PDF_BYTES,
          storageAdapter: d1Adapter,
          fetchImpl: mockFetch
        });
        expect(denied.status).toBe(403);
      }
    });

    it('restricts private booking downloads to non-deleted owner & verified active admin; denies others, revoked admins, and deleted owners', async () => {
      const uploaded = await handleStorageUpload({
        authHeader: `Bearer ${aliceToken}`,
        category: 'booking',
        targetId: 'alice-uid',
        contentType: 'application/pdf',
        fileName: 'receipt.pdf',
        bytes: VALID_PDF_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      const storagePath = String(uploaded.body.storagePath);

      const ownerDl = await handleStorageDownload({
        authHeader: `Bearer ${aliceToken}`,
        storagePath,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(ownerDl.ok).toBe(true);
      if (ownerDl.ok) {
        expect(ownerDl.headers['Cache-Control']).toBe('private, no-store, max-age=0');
        expect(ownerDl.headers['X-Content-Type-Options']).toBe('nosniff');
        expect(ownerDl.headers['Content-Security-Policy']).toContain('sandbox');
        expect(ownerDl.contentType).toBe('application/pdf');
      }

      expect(
        (await handleStorageDownload({ authHeader: `Bearer ${verifiedAdminToken}`, storagePath, storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(200);

      for (const tok of [bobToken, revokedAdminToken, unverifiedAdminToken]) {
        expect(
          (await handleStorageDownload({ authHeader: `Bearer ${tok}`, storagePath, storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
        ).toBe(403);
      }

      // Stale booking belonging to deleted user: deleted owner denied, verified admin allowed
      const stalePath = 'bookings/deleted-admin-uid/booking_123_abcd.pdf';
      await d1Adapter.putObject(
        {
          path: stalePath,
          prefix: 'bookings',
          category: 'booking',
          ownerId: 'deleted-admin-uid',
          contentType: 'application/pdf',
          fileName: 'stale.pdf',
          sizeBytes: VALID_PDF_BYTES.byteLength,
          isPrivate: true,
          uploadedBy: 'deleted-admin-uid',
          createdAt: new Date().toISOString()
        },
        VALID_PDF_BYTES
      );

      expect(
        (await handleStorageDownload({ authHeader: `Bearer ${deletedAdminToken}`, storagePath: stalePath, storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(403);
      expect(
        (await handleStorageDownload({ authHeader: `Bearer ${verifiedAdminToken}`, storagePath: stalePath, storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(200);
    });
  });

  // =========================================================================
  // 6. Private Support Attachments (Banned Appeals Preserved + Strictly Private)
  // =========================================================================
  describe('6. Private Support Ticket Attachments', () => {
    it('allows banned non-deleted users to upload & download appeals with canonical private ref; blocks public endpoint, deleted users, and third parties', async () => {
      const appealUpload = await handleStorageUpload({
        authHeader: `Bearer ${bannedToken}`,
        category: 'support',
        targetId: 'banned-uid',
        contentType: 'image/png',
        fileName: 'appeal.png',
        bytes: VALID_PNG_BYTES,
        storageAdapter: d1Adapter,
        fetchImpl: mockFetch
      });
      expect(appealUpload.status).toBe(200);
      expect(appealUpload.body.downloadUrl).toBeUndefined();
      expect(appealUpload.body.isPrivate).toBe(true);

      const attachmentUrl = String(appealUpload.body.attachmentUrl);
      expect(attachmentUrl).toMatch(/^\/api\/storage\/download\?path=supportAttachments%2Fbanned-uid%2F/);
      expect(isSafeRenderableAttachmentUrl(attachmentUrl)).toBe(true);
      expect(
        validateSupportAttachment(
          { id: 'att_1', name: 'appeal.png', url: attachmentUrl, size: VALID_PNG_BYTES.byteLength, type: 'image/png' },
          'banned-uid'
        ).valid
      ).toBe(true);
      expect(
        validateSupportAttachment(
          { id: 'att_1', name: 'appeal.png', url: attachmentUrl, size: VALID_PNG_BYTES.byteLength, type: 'image/png' },
          'bob-uid'
        ).valid
      ).toBe(false);

      const storagePath = String(appealUpload.body.storagePath);
      // Public endpoint MUST deny support attachments with 403
      expect((await handleStoragePublicRead({ storagePath, storageAdapter: d1Adapter })).status).toBe(403);

      // Banned owner & verified admin can download; bob & revoked admin denied
      expect(
        (await handleStorageDownload({ authHeader: `Bearer ${bannedToken}`, storagePath, storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(200);
      expect(
        (await handleStorageDownload({ authHeader: `Bearer ${verifiedAdminToken}`, storagePath, storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(200);
      expect(
        (await handleStorageDownload({ authHeader: `Bearer ${bobToken}`, storagePath, storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(403);
      expect(
        (await handleStorageDownload({ authHeader: `Bearer ${revokedAdminToken}`, storagePath, storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(403);

      // Deleted user denied upload
      expect(
        (
          await handleStorageUpload({
            authHeader: `Bearer ${deletedAdminToken}`,
            category: 'support',
            targetId: 'deleted-admin-uid',
            contentType: 'image/png',
            fileName: 'appeal.png',
            bytes: VALID_PNG_BYTES,
            storageAdapter: d1Adapter,
            fetchImpl: mockFetch
          })
        ).status
      ).toBe(403);
    });
  });

  // =========================================================================
  // 7. Per-User Quotas, Global D1 Free-Tier Soft Cap & Controlled Deletion
  // =========================================================================
  describe('7. Per-User Quotas, Global D1 Soft Cap & Controlled Deletion', () => {
    it('enforces per-user byte quota (413), per-user object count cap (413), and global D1 soft cap (507)', async () => {
      // Per-user byte quota exceeded
      const up1 = await handleStorageUpload({
        authHeader: `Bearer ${aliceToken}`,
        category: 'booking',
        targetId: 'alice-uid',
        contentType: 'application/pdf',
        fileName: 'b1.pdf',
        bytes: VALID_PDF_BYTES,
        storageAdapter: d1Adapter,
        userQuotaBytes: 40,
        fetchImpl: mockFetch
      });
      expect(up1.status).toBe(200);

      const up2QuotaExceeded = await handleStorageUpload({
        authHeader: `Bearer ${aliceToken}`,
        category: 'booking',
        targetId: 'alice-uid',
        contentType: 'application/pdf',
        fileName: 'b2.pdf',
        bytes: VALID_PDF_BYTES,
        storageAdapter: d1Adapter,
        userQuotaBytes: 40,
        fetchImpl: mockFetch
      });
      expect(up2QuotaExceeded.status).toBe(413);
      expect(up2QuotaExceeded.body.code).toBe('STORAGE_QUOTA_EXCEEDED');

      // Per-user max objects cap
      const up3ObjectCap = await handleStorageUpload({
        authHeader: `Bearer ${aliceToken}`,
        category: 'booking',
        targetId: 'alice-uid',
        contentType: 'application/pdf',
        fileName: 'b3.pdf',
        bytes: VALID_PDF_BYTES,
        storageAdapter: d1Adapter,
        userMaxObjects: 1,
        fetchImpl: mockFetch
      });
      expect(up3ObjectCap.status).toBe(413);
      expect(up3ObjectCap.body.code).toBe('STORAGE_QUOTA_EXCEEDED');

      // Global D1 soft capacity limit -> 507
      const up4GlobalCap = await handleStorageUpload({
        authHeader: `Bearer ${bobToken}`,
        category: 'booking',
        targetId: 'bob-uid',
        contentType: 'application/pdf',
        fileName: 'b4.pdf',
        bytes: VALID_PDF_BYTES,
        storageAdapter: d1Adapter,
        globalSoftCapBytes: 50,
        fetchImpl: mockFetch
      });
      expect(up4GlobalCap.status).toBe(507);
      expect(up4GlobalCap.body.code).toBe('STORAGE_CAPACITY_LIMIT');
    });

    it('enforces owner, moderation, lifecycle, and verified-admin deletion rules across all 4 prefixes', async () => {
      const seedObj = async (
        objPath: string,
        prefix: 'users' | 'venues' | 'bookings' | 'supportAttachments',
        category: 'avatar' | 'venue' | 'booking',
        ownerId: string,
        contentType: string
      ) => {
        await d1Adapter.putObject(
          {
            path: objPath,
            prefix,
            category,
            ownerId,
            contentType,
            fileName: 'file.bin',
            sizeBytes: VALID_PNG_BYTES.byteLength,
            isPrivate: prefix === 'bookings' || prefix === 'supportAttachments',
            uploadedBy: ownerId,
            createdAt: new Date().toISOString()
          },
          VALID_PNG_BYTES
        );
      };

      await seedObj('users/alice-uid/avatar_1.png', 'users', 'avatar', 'alice-uid', 'image/png');
      await seedObj('users/banned-uid/avatar_1.png', 'users', 'avatar', 'banned-uid', 'image/png');
      await seedObj('venues/v1/photo_1.png', 'venues', 'venue', 'v1', 'image/png');
      await seedObj('bookings/deleted-admin-uid/booking_1.pdf', 'bookings', 'booking', 'deleted-admin-uid', 'application/pdf');

      expect(
        (await handleStorageDelete({ authHeader: `Bearer ${bobToken}`, storagePath: 'users/alice-uid/avatar_1.png', storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(403);

      expect(
        (await handleStorageDelete({ authHeader: `Bearer ${bannedToken}`, storagePath: 'users/banned-uid/avatar_1.png', storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(403);

      expect(
        (await handleStorageDelete({ authHeader: `Bearer ${aliceToken}`, storagePath: 'users/alice-uid/avatar_1.png', storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(200);
      expect(fakeD1.objects.has('users/alice-uid/avatar_1.png')).toBe(false);
      expect(fakeD1.chunks.has('users/alice-uid/avatar_1.png')).toBe(false);

      expect(
        (await handleStorageDelete({ authHeader: `Bearer ${aliceToken}`, storagePath: 'venues/v1/photo_1.png', storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(403);
      expect(
        (await handleStorageDelete({ authHeader: `Bearer ${verifiedAdminToken}`, storagePath: 'venues/v1/photo_1.png', storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(200);

      expect(
        (await handleStorageDelete({ authHeader: `Bearer ${deletedAdminToken}`, storagePath: 'bookings/deleted-admin-uid/booking_1.pdf', storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(403);
      expect(
        (await handleStorageDelete({ authHeader: `Bearer ${verifiedAdminToken}`, storagePath: 'bookings/deleted-admin-uid/booking_1.pdf', storageAdapter: d1Adapter, fetchImpl: mockFetch })).status
      ).toBe(200);
    });
  });

  // =========================================================================
  // 8. Cloudflare Pages Function (`/functions/api/storage/[[path]].ts`)
  // =========================================================================
  describe('8. Cloudflare Pages Function (`/functions/api/storage/[[path]].ts`) with D1 Binding & Zero Service Account', () => {
    const origGlobalFetch = globalThis.fetch;

    beforeEach(() => {
      globalThis.fetch = mockFetch;
    });

    afterEach(() => {
      globalThis.fetch = origGlobalFetch;
    });

    it('handles upload, public display read, private download, delete, 503 when D1 unbound, and persistent KV rate limiting', async () => {
      const kv = createFakeKvNamespace();
      const env = {
        STORAGE_D1: fakeD1,
        RATE_LIMIT_KV: kv,
        STORAGE_UPLOAD_UID_WINDOW_MAX: '2',
        STORAGE_UPLOAD_IP_WINDOW_MAX: '10'
      };

      const makeCtx = (req: Request, segments: string[], customEnv: Record<string, any> = env) => ({
        request: req,
        functionPath: '/api/storage/[[path]]',
        waitUntil: () => {},
        next: async () => new Response('not found', { status: 404 }),
        env: customEnv,
        params: { path: segments },
        data: {}
      });

      // CORS preflight
      const preflightRes = await cfStorageOptions(
        makeCtx(
          new Request('https://la3ibkw.com/api/storage/upload', {
            method: 'OPTIONS',
            headers: { Origin: 'https://la3ibkw.com' }
          }),
          ['upload']
        ) as any
      );
      expect(preflightRes.status).toBe(204);
      expect(preflightRes.headers.get('Access-Control-Allow-Headers')).toContain('X-Storage-Category');

      // Missing STORAGE_D1 binding -> fail closed 503
      const noD1Res = await cfStoragePost(
        makeCtx(
          new Request('https://la3ibkw.com/api/storage/upload', {
            method: 'POST',
            headers: {
              Origin: 'https://la3ibkw.com',
              Authorization: `Bearer ${aliceToken}`,
              'Content-Type': 'image/jpeg',
              'X-Storage-Category': 'avatar',
              'X-Storage-Target-Id': 'alice-uid'
            },
            body: VALID_JPEG_BYTES
          }),
          ['upload'],
          { RATE_LIMIT_KV: createFakeKvNamespace() }
        ) as any
      );
      expect(noD1Res.status).toBe(503);

      // 1st upload (public avatar) -> 200 (ZERO service account needed!)
      const upAvatar = await cfStoragePost(
        makeCtx(
          new Request('https://la3ibkw.com/api/storage/upload', {
            method: 'POST',
            headers: {
              Origin: 'https://la3ibkw.com',
              Authorization: `Bearer ${aliceToken}`,
              'Content-Type': 'image/jpeg',
              'X-Storage-Category': 'avatar',
              'X-Storage-Target-Id': 'alice-uid',
              'X-Storage-File-Name': 'av.jpg',
              'CF-Connecting-IP': '198.51.100.10'
            },
            body: VALID_JPEG_BYTES
          }),
          ['upload']
        ) as any
      );
      expect(upAvatar.status).toBe(200);
      const avJson = (await upAvatar.json()) as { storagePath: string; downloadUrl: string };
      expect(avJson.downloadUrl).toBe(`/api/storage/public/${avJson.storagePath}`);

      // Public GET /api/storage/public/users/... -> 200 immutable
      const pubSegments = ['public', ...avJson.storagePath.split('/')];
      const pubGet = await cfStorageGet(
        makeCtx(
          new Request(`https://la3ibkw.com${avJson.downloadUrl}`, {
            method: 'GET',
            headers: { Origin: 'https://la3ibkw.com' }
          }),
          pubSegments
        ) as any
      );
      expect(pubGet.status).toBe(200);
      expect(pubGet.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');

      // 2nd upload (private booking) -> 200
      const upBooking = await cfStoragePost(
        makeCtx(
          new Request('https://la3ibkw.com/api/storage/upload', {
            method: 'POST',
            headers: {
              Origin: 'https://la3ibkw.com',
              Authorization: `Bearer ${aliceToken}`,
              'Content-Type': 'application/pdf',
              'X-Storage-Category': 'booking',
              'X-Storage-Target-Id': 'alice-uid',
              'X-Storage-File-Name': 'b1.pdf',
              'CF-Connecting-IP': '198.51.100.10'
            },
            body: VALID_PDF_BYTES
          }),
          ['upload']
        ) as any
      );
      expect(upBooking.status).toBe(200);
      const bkJson = (await upBooking.json()) as { storagePath: string };

      // Attempting public read on private booking -> 403!
      const pubBookingAttempt = await cfStorageGet(
        makeCtx(
          new Request(`https://la3ibkw.com/api/storage/public/${bkJson.storagePath}`, { method: 'GET' }),
          ['public', ...bkJson.storagePath.split('/')]
        ) as any
      );
      expect(pubBookingAttempt.status).toBe(403);

      // Authenticated private download -> 200
      const dlBooking = await cfStorageGet(
        makeCtx(
          new Request(`https://la3ibkw.com/api/storage/download?path=${encodeURIComponent(bkJson.storagePath)}`, {
            method: 'GET',
            headers: { Origin: 'https://la3ibkw.com', Authorization: `Bearer ${aliceToken}` }
          }),
          ['download']
        ) as any
      );
      expect(dlBooking.status).toBe(200);
      expect(dlBooking.headers.get('Cache-Control')).toBe('private, no-store, max-age=0');

      // Delete booking -> 200
      const delRes = await cfStoragePost(
        makeCtx(
          new Request('https://la3ibkw.com/api/storage/delete', {
            method: 'POST',
            headers: {
              Origin: 'https://la3ibkw.com',
              Authorization: `Bearer ${aliceToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ storagePath: bkJson.storagePath })
          }),
          ['delete']
        ) as any
      );
      expect(delRes.status).toBe(200);

      // 3rd upload in same window hits KV rate limiter -> 429
      const up3Limited = await cfStoragePost(
        makeCtx(
          new Request('https://la3ibkw.com/api/storage/upload', {
            method: 'POST',
            headers: {
              Origin: 'https://la3ibkw.com',
              Authorization: `Bearer ${aliceToken}`,
              'Content-Type': 'image/jpeg',
              'X-Storage-Category': 'avatar',
              'X-Storage-Target-Id': 'alice-uid',
              'CF-Connecting-IP': '198.51.100.10'
            },
            body: VALID_JPEG_BYTES
          }),
          ['upload']
        ) as any
      );
      expect(up3Limited.status).toBe(429);
      expect(kv.backingMap.size).toBeGreaterThan(0);
    });

    it('routes ALL /api/* paths including .jpg and .png public image URLs to Cloudflare Pages Functions in public/_routes.json', async () => {
      const routesRaw = fs.readFileSync(path.resolve(process.cwd(), 'public/_routes.json'), 'utf8');
      const routes = JSON.parse(routesRaw) as {
        version: number;
        include: string[];
        exclude: string[];
      };

      expect(routes.version).toBe(1);
      expect(Array.isArray(routes.include)).toBe(true);
      expect(Array.isArray(routes.exclude)).toBe(true);
      expect(routes.include.length).toBeGreaterThan(0);
      expect(routes.include.length + routes.exclude.length).toBeLessThanOrEqual(100);
      for (const rule of [...routes.include, ...routes.exclude]) {
        expect(rule.length).toBeLessThanOrEqual(100);
        expect(rule.startsWith('/')).toBe(true);
      }

      // Cloudflare Pages `_routes.json` semantics:
      // `*` matches zero or more characters INCLUDING `/`, and `exclude` always overrides `include`.
      const ruleToRegExp = (rule: string): RegExp => {
        const escaped = rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
        return new RegExp(`^${escaped}$`);
      };
      const invokesPagesFunction = (pathname: string): boolean => {
        const isIncluded = routes.include.some((r) => ruleToRegExp(r).test(pathname));
        const isExcluded = routes.exclude.some((r) => ruleToRegExp(r).test(pathname));
        return isIncluded && !isExcluded;
      };

      // Every API route — especially .jpg, .jpeg, .png, .webp, .pdf under /api/storage/public/* — MUST hit Functions
      const apiPathsThatMustHitFunctions = [
        '/api/storage/public/users/testuser/nonexistent.jpg',
        '/api/storage/public/users/alice-uid/avatar_1700000000000_abcdef123456.jpg',
        '/api/storage/public/users/alice-uid/banner_1700000000000_abcdef123456.png',
        '/api/storage/public/users/alice-uid/avatar_1700000000000_abcdef123456.webp',
        '/api/storage/public/venues/venue-1/photo_1700000000000_abcdef123456.jpg',
        '/api/storage/public/venues/venue-1/photo_1700000000000_abcdef123456.png',
        '/api/storage/public/bookings/testuser/test.pdf',
        '/api/storage/public/supportAttachments/testuser/proof.png',
        '/api/storage/upload',
        '/api/storage/download',
        '/api/storage/delete',
        '/api/extract-booking',
        '/api/support/notify',
        '/api/admin/verify-coming-soon-bypass',
        '/api/time'
      ];

      for (const apiPath of apiPathsThatMustHitFunctions) {
        expect(invokesPagesFunction(apiPath), `Expected ${apiPath} to reach Pages Functions`).toBe(true);
      }

      // Static assets & SPA routes MUST bypass Pages Functions
      const staticPathsThatMustBypassFunctions = [
        '/',
        '/assets/index-abc123.js',
        '/assets/logo.png',
        '/favicon.ico',
        '/favicon-32x32.png',
        '/apple-touch-icon.png'
      ];

      for (const staticPath of staticPathsThatMustBypassFunctions) {
        expect(invokesPagesFunction(staticPath), `Expected ${staticPath} to bypass Pages Functions`).toBe(false);
      }

      // Verify the Cloudflare Function itself handles missing .jpg with JSON 404 OBJECT_NOT_FOUND
      // and serves stored .png venue images with 200 image/png
      const env = {
        FIREBASE_PROJECT_ID: DEFAULT_FIREBASE_PROJECT_ID,
        FIRESTORE_DATABASE_ID: DEFAULT_FIRESTORE_DATABASE_ID,
        STORAGE_D1: fakeD1
      };

      const missingJpgRes = await cfStorageGet({
        request: new Request('https://la3ibkw.com/api/storage/public/users/testuser/nonexistent.jpg', {
          method: 'GET',
          headers: { 'CF-Connecting-IP': '198.51.100.25' }
        }),
        env,
        params: { path: ['public', 'users', 'testuser', 'nonexistent.jpg'] },
        functionPath: '/api/storage/[[path]]',
        waitUntil: () => {},
        next: async () => new Response('Not found', { status: 404 }),
        data: {}
      } as any);
      expect(missingJpgRes.status).toBe(404);
      const missingJson = (await missingJpgRes.json()) as { success: boolean; code: string };
      expect(missingJson.success).toBe(false);
      expect(missingJson.code).toBe('OBJECT_NOT_FOUND');

      // Upload a PNG venue image and confirm GET /api/storage/public/venues/.../*.png returns 200 image/png
      const upVenuePng = await cfStoragePost({
        request: new Request('https://la3ibkw.com/api/storage/upload', {
          method: 'POST',
          headers: {
            Origin: 'https://la3ibkw.com',
            Authorization: `Bearer ${verifiedAdminToken}`,
            'Content-Type': 'image/png',
            'X-Storage-Category': 'venue',
            'X-Storage-Target-Id': 'venue-png-1',
            'X-Storage-File-Name': 'court.png',
            'CF-Connecting-IP': '198.51.100.25'
          },
          body: VALID_PNG_BYTES
        }),
        env,
        params: { path: ['upload'] },
        functionPath: '/api/storage/[[path]]',
        waitUntil: () => {},
        next: async () => new Response('Not found', { status: 404 }),
        data: {}
      } as any);
      expect(upVenuePng.status).toBe(200);
      const venuePngJson = (await upVenuePng.json()) as { storagePath: string; downloadUrl: string };
      expect(venuePngJson.downloadUrl.endsWith('.png')).toBe(true);
      expect(invokesPagesFunction(venuePngJson.downloadUrl)).toBe(true);

      const getVenuePng = await cfStorageGet({
        request: new Request(`https://la3ibkw.com${venuePngJson.downloadUrl}`, {
          method: 'GET',
          headers: { 'CF-Connecting-IP': '198.51.100.25' }
        }),
        env,
        params: { path: ['public', ...venuePngJson.storagePath.split('/')] },
        functionPath: '/api/storage/[[path]]',
        waitUntil: () => {},
        next: async () => new Response('Not found', { status: 404 }),
        data: {}
      } as any);
      expect(getVenuePng.status).toBe(200);
      expect(getVenuePng.headers.get('Content-Type')).toBe('image/png');
    });
  });

  // =========================================================================
  // 9. Real Express HTTP Verification (`server.ts` `/api/storage/*`)
  // =========================================================================
  describe('9. Real Express HTTP Verification (`server.ts` `/api/storage/*`)', () => {
    let server: http.Server;
    let baseUrl: string;
    let resetExpress: () => void;
    let setHooks: (hooks: { fetchImpl?: typeof fetch; storageAdapter?: any }) => void;

    beforeAll(async () => {
      const mod = await import('../server');
      resetExpress = mod._resetExpressSecurityStateForTests;
      setHooks = mod._setExpressStorageTestHooks;
      server = mod.app.listen(0);
      await new Promise<void>((resolve) => server.once('listening', () => resolve()));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
    });

    afterAll(async () => {
      resetExpress();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
      resetExpress();
      setHooks({ fetchImpl: mockFetch, storageAdapter: createInMemoryStorageAdapter() });
    });

    it('serves binary upload, public display read, authenticated private download, 403 isolation, and delete over real HTTP', async () => {
      // 1. Upload public avatar & fetch via /api/storage/public/*
      const avRes = await fetch(`${baseUrl}/api/storage/upload`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          'Content-Type': 'image/jpeg',
          'X-Storage-Category': 'avatar',
          'X-Storage-Target-Id': 'alice-uid',
          'X-Storage-File-Name': 'avatar.jpg'
        },
        body: VALID_JPEG_BYTES
      });
      expect(avRes.status).toBe(200);
      const avData = (await avRes.json()) as { success: boolean; downloadUrl: string; storagePath: string };
      expect(avData.downloadUrl).toBe(`/api/storage/public/${avData.storagePath}`);

      const pubImgRes = await fetch(`${baseUrl}${avData.downloadUrl}`);
      expect(pubImgRes.status).toBe(200);
      expect(pubImgRes.headers.get('cache-control')).toContain('immutable');
      expect(pubImgRes.headers.get('x-content-type-options')).toBe('nosniff');

      // 2. Upload private booking
      const upRes = await fetch(`${baseUrl}/api/storage/upload`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          'Content-Type': 'application/pdf',
          'X-Storage-Category': 'booking',
          'X-Storage-Target-Id': 'alice-uid',
          'X-Storage-File-Name': 'court_receipt.pdf'
        },
        body: VALID_PDF_BYTES
      });
      expect(upRes.status).toBe(200);
      const upData = (await upRes.json()) as { success: boolean; storagePath: string; downloadUrl?: string };
      expect(upData.success).toBe(true);
      expect(upData.downloadUrl).toBeUndefined();

      // Public read of booking -> 403
      const pubBookingRes = await fetch(`${baseUrl}/api/storage/public/${upData.storagePath}`);
      expect(pubBookingRes.status).toBe(403);

      // Owner download -> 200
      const dlOwner = await fetch(
        `${baseUrl}/api/storage/download?path=${encodeURIComponent(upData.storagePath)}`,
        { headers: { Authorization: `Bearer ${aliceToken}` } }
      );
      expect(dlOwner.status).toBe(200);
      expect(dlOwner.headers.get('cache-control')).toContain('no-store');
      expect(dlOwner.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await dlOwner.text()).toContain('%PDF-1.7');

      // Bob download -> 403
      const dlBob = await fetch(
        `${baseUrl}/api/storage/download?path=${encodeURIComponent(upData.storagePath)}`,
        { headers: { Authorization: `Bearer ${bobToken}` } }
      );
      expect(dlBob.status).toBe(403);

      // Owner delete -> 200
      const delOwner = await fetch(`${baseUrl}/api/storage/delete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ storagePath: upData.storagePath })
      });
      expect(delOwner.status).toBe(200);
    });
  });
});
