/**
 * Comprehensive Account Deletion Persistence & Resurrection Prevention Test Suite
 *
 * Covers all 12 critical verification scenarios:
 *  1. Admin deletes a user successfully via backend `/api/admin/delete-player`
 *  2. Firebase Auth user is disabled/revoked & deleted via Identity Toolkit when
 *     FIREBASE_SERVICE_ACCOUNT_JSON is configured (and transparently reports
 *     `manual_required` without faking deletion when unconfigured)
 *  3. Firestore `/users/{uid}` and `/users/{uid}/private/account` are deleted
 *  4. User subcollections (`badges`, `profileDetails`, `following`, `followers`,
 *     `friends`, `friendRequests`, `blocked`) and reciprocal social edges are cleaned up
 *  5. Owned `/usernames/*` records are released (direct + `:runQuery` fallback) without touching others
 *  6. Cloudflare D1 storage objects & chunks for the deleted user are deleted while
 *     shared `venues/*` and other users' uploads remain intact
 *  7. Related games are handled safely (upcoming hosted cancelled + anonymized,
 *     historical hosted preserved + anonymized, active participation removed safely)
 *  8. Refreshing La3ib (`createOrFetchUserProfile`) NEVER recreates `/users/{uid}`,
 *     `/users/{uid}/private/account`, or `/usernames/*` for deleted users (both with
 *     tombstone and legacy deleted accounts without tombstone)
 *  9. Stale sessions / repeat sign-ins / real-time `accountLifecycle` updates reject access
 * 10. Other users and their data remain completely unaffected
 * 11. Ordinary non-admin users are rejected (403) from deleting other users
 * 12. Retrying `delete-player` is completely idempotent
 */

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { executeAdminAction } from '../src/lib/adminOperations';
import { clearJwksCacheForTests, type JwkKey } from '../src/lib/serverAuth';
import { onRequestPost as adminFunctionPost } from '../functions/api/admin/[[path]]';
import {
  createCloudflareD1StorageAdapter,
  createInMemoryStorageAdapter,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type StorageObjectWriteRecord
} from '../src/lib/d1StorageAdapter';
import { evaluateAccountLifecycle } from '../src/lib/accountLifecycle';

const PROJECT_ID = 'influential-odyssey-hggh3';
const DATABASE_ID = 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d';
const API_KEY = 'AIzaSyTestKeyAccountDeletionSuite';

const ADMIN_UID = 'uid-admin-del-1';
const ADMIN_2_UID = 'uid-admin-del-2';
const TARGET_UID = 'uid-target-del-1';
const OTHER_UID = 'uid-other-safe-1';
const REGULAR_UID = 'uid-regular-nonadmin-1';

interface TestKeyMaterial {
  kid: string;
  privateKey: CryptoKey;
  privatePem: string;
  publicJwk: JwkKey;
}

let primaryKey: TestKeyMaterial;

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlEncodeJson(obj: unknown): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(obj)));
}

function arrayBufferToPem(buf: ArrayBuffer, label: string): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  const b64 = btoa(bin).match(/.{1,64}/g)?.join('\n') || '';
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----`;
}

async function generateRsaKeyMaterial(kid: string): Promise<TestKeyMaterial> {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  );
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  return {
    kid,
    privateKey: pair.privateKey,
    privatePem: arrayBufferToPem(pkcs8, 'PRIVATE KEY'),
    publicJwk: {
      kty: 'RSA',
      kid,
      alg: 'RS256',
      use: 'sig',
      n: String(publicJwk.n || ''),
      e: String(publicJwk.e || '')
    }
  };
}

async function mintFirebaseIdToken(uid: string, overrides: Record<string, any> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid };
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    auth_time: now - 30,
    user_id: uid,
    sub: uid,
    iat: now - 10,
    exp: now + 3600,
    email: `${uid}@example.com`,
    email_verified: true,
    ...overrides
  };
  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}`;
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    primaryKey.privateKey,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sig))}`;
}

function encodeFsValue(value: any): any {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(encodeFsValue) } };
  }
  if (typeof value === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) fields[k] = encodeFsValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

function decodeFsValue(val: any): any {
  if (!val || typeof val !== 'object') return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return String(val.stringValue);
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('arrayValue' in val) {
    return Array.isArray(val.arrayValue?.values) ? val.arrayValue.values.map(decodeFsValue) : [];
  }
  if ('mapValue' in val) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val.mapValue?.fields || {})) {
      out[k] = decodeFsValue(v);
    }
    return out;
  }
  return undefined;
}

function decodeFsDoc(docObj: any): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(docObj?.fields || {})) {
    out[k] = decodeFsValue(v);
  }
  return out;
}

interface MockFirestoreHarness {
  docs: Map<string, Record<string, any>>;
  authUsers: Map<string, { uid: string; disabled: boolean }>;
  identityCalls: Array<{ endpoint: string; body: any }>;
  fetchFn: typeof fetch;
}

function createMockBackendHarness(initialDocs: Record<string, Record<string, any>>): MockFirestoreHarness {
  const docs = new Map<string, Record<string, any>>();
  for (const [p, v] of Object.entries(initialDocs)) {
    docs.set(p, structuredClone(v));
  }

  const authUsers = new Map<string, { uid: string; disabled: boolean }>([
    [TARGET_UID, { uid: TARGET_UID, disabled: false }],
    [OTHER_UID, { uid: OTHER_UID, disabled: false }]
  ]);

  const identityCalls: Array<{ endpoint: string; body: any }> = [];
  const docPrefix = `/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents`;

  const fetchFn: typeof fetch = async (input: any, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();

    // JWKS
    if (url.hostname === 'www.googleapis.com' && url.pathname.includes('securetoken')) {
      return new Response(JSON.stringify({ keys: [primaryKey.publicJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' }
      });
    }

    // OAuth2 token exchange for service account
    if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
      return new Response(JSON.stringify({ access_token: 'mock-sa-access-token', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Identity Toolkit Admin REST API
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const endpoint = url.pathname.split('/').pop() || url.pathname;
      identityCalls.push({ endpoint, body });

      if (url.pathname.includes('accounts:update')) {
        const target = authUsers.get(body.localId);
        if (!target) {
          return new Response(JSON.stringify({ error: { message: 'USER_NOT_FOUND' } }), { status: 400 });
        }
        target.disabled = Boolean(body.disableUser);
        return new Response(JSON.stringify({ localId: target.uid, disabled: target.disabled }), { status: 200 });
      }

      if (url.pathname.includes('accounts:delete')) {
        if (!authUsers.has(body.localId)) {
          return new Response(JSON.stringify({ error: { message: 'USER_NOT_FOUND' } }), { status: 400 });
        }
        authUsers.delete(body.localId);
        return new Response(JSON.stringify({ kind: 'identitytoolkit#DeleteAccountResponse' }), { status: 200 });
      }

      if (url.pathname.includes('accounts:lookup')) {
        return new Response(JSON.stringify({ users: [{ localId: ADMIN_UID, emailVerified: true }] }), { status: 200 });
      }
    }

    // Firestore REST API
    if (url.hostname === 'firestore.googleapis.com') {
      // Structured query (`:runQuery`)
      if (url.pathname === `${docPrefix}:runQuery` && method === 'POST') {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const sq = body.structuredQuery || {};
        const collectionId = sq.from?.[0]?.collectionId;
        const filter = sq.where?.fieldFilter;
        const results: any[] = [];

        for (const [docPath, data] of docs.entries()) {
          const segments = docPath.split('/');
          if (segments.length !== 2 || segments[0] !== collectionId) continue;

          let matches = true;
          if (filter) {
            const fieldPath = filter.field?.fieldPath;
            const op = filter.op;
            const expected = decodeFsValue(filter.value);
            const actual = data[fieldPath];
            if (op === 'EQUAL') {
              matches = actual === expected;
            } else if (op === 'ARRAY_CONTAINS') {
              matches = Array.isArray(actual) && actual.includes(expected);
            }
          }

          if (matches) {
            results.push({
              document: {
                name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${docPath}`,
                fields: encodeFsValue(data).mapValue.fields
              }
            });
          }
        }
        return new Response(JSON.stringify(results), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      // Document or collection path
      if (url.pathname.startsWith(`${docPrefix}/`)) {
        const relPath = decodeURIComponent(url.pathname.slice(docPrefix.length + 1));
        const segments = relPath.split('/').filter(Boolean);

        // Odd number of segments = Collection (GET list or POST create)
        if (segments.length % 2 === 1) {
          if (method === 'GET') {
            const matching: any[] = [];
            const prefix = `${relPath}/`;
            for (const [docPath, data] of docs.entries()) {
              if (!docPath.startsWith(prefix)) continue;
              const remainder = docPath.slice(prefix.length);
              if (remainder.includes('/')) continue;
              matching.push({
                name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${docPath}`,
                fields: encodeFsValue(data).mapValue.fields
              });
            }
            return new Response(JSON.stringify({ documents: matching }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            });
          }

          if (method === 'POST') {
            const body = init?.body ? JSON.parse(String(init.body)) : {};
            const decoded = decodeFsDoc(body);
            const docIdParam = url.searchParams.get('documentId');
            const autoId = docIdParam || `auto-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            const fullPath = `${relPath}/${autoId}`;
            docs.set(fullPath, decoded);
            return new Response(
              JSON.stringify({
                name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${fullPath}`,
                fields: encodeFsValue(decoded).mapValue.fields
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
        }

        // Even number of segments = Document (GET, PATCH, DELETE)
        if (method === 'GET') {
          const data = docs.get(relPath);
          if (!data) {
            return new Response(JSON.stringify({ error: { code: 404, message: 'NOT_FOUND' } }), { status: 404 });
          }
          return new Response(
            JSON.stringify({
              name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${relPath}`,
              fields: encodeFsValue(data).mapValue.fields
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (method === 'PATCH') {
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          const decoded = decodeFsDoc(body);
          const maskPaths = url.searchParams.getAll('updateMask.fieldPaths');
          if (maskPaths.length > 0 && docs.has(relPath)) {
            const merged = { ...(docs.get(relPath) || {}) };
            for (const field of maskPaths) {
              if (field in decoded) {
                merged[field] = decoded[field];
              }
            }
            docs.set(relPath, merged);
          } else {
            docs.set(relPath, decoded);
          }
          return new Response(
            JSON.stringify({
              name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${relPath}`,
              fields: encodeFsValue(docs.get(relPath)).mapValue.fields
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (method === 'DELETE') {
          docs.delete(relPath);
          return new Response(JSON.stringify({}), { status: 200 });
        }
      }
    }

    return new Response(JSON.stringify({ error: `Unhandled mock URL: ${method} ${urlStr}` }), { status: 500 });
  };

  return { docs, authUsers, identityCalls, fetchFn };
}

function seedFullDeletionScenario(): Record<string, Record<string, any>> {
  const now = new Date().toISOString();
  return {
    [`admins/${ADMIN_UID}`]: { uid: ADMIN_UID, active: true, role: 'admin', email: `${ADMIN_UID}@example.com` },
    [`admins/${ADMIN_2_UID}`]: { uid: ADMIN_2_UID, active: true, role: 'admin', email: `${ADMIN_2_UID}@example.com` },

    [`users/${TARGET_UID}`]: {
      id: TARGET_UID,
      uid: TARGET_UID,
      name: 'Target Player',
      username: 'target_player',
      role: 'player',
      isAdmin: false,
      canOrganize: true,
      createdAt: now
    },
    [`users/${TARGET_UID}/private/account`]: {
      uid: TARGET_UID,
      email: 'target@example.com',
      phone: '+96550001111'
    },
    [`users/${TARGET_UID}/profileDetails/details`]: {
      bio: 'Target bio'
    },
    [`users/${TARGET_UID}/badges/bug_tester`]: {
      badgeId: 'bug_tester',
      awardedBy: ADMIN_UID,
      awardedAt: now
    },
    [`users/${TARGET_UID}/following/${OTHER_UID}`]: { uid: OTHER_UID, createdAt: now },
    [`users/${OTHER_UID}/followers/${TARGET_UID}`]: { uid: TARGET_UID, createdAt: now },
    [`users/${TARGET_UID}/friends/${OTHER_UID}`]: { uid: OTHER_UID, createdAt: now },
    [`users/${OTHER_UID}/friends/${TARGET_UID}`]: { uid: TARGET_UID, createdAt: now },
    [`users/${TARGET_UID}/blocked/some-blocked-uid`]: { uid: 'some-blocked-uid', createdAt: now },
    ['usernames/target_player']: { uid: TARGET_UID, username: 'target_player' },
    ['usernames/target_old_handle']: { uid: TARGET_UID, username: 'target_old_handle' },

    [`users/${OTHER_UID}`]: {
      id: OTHER_UID,
      uid: OTHER_UID,
      name: 'Safe Other Player',
      username: 'safe_other',
      role: 'player',
      isAdmin: false,
      canOrganize: true,
      createdAt: now
    },
    [`users/${OTHER_UID}/private/account`]: {
      uid: OTHER_UID,
      email: 'safe@example.com'
    },
    [`users/${OTHER_UID}/badges/bug_tester`]: {
      badgeId: 'bug_tester',
      awardedBy: ADMIN_UID,
      awardedAt: now
    },
    ['usernames/safe_other']: { uid: OTHER_UID, username: 'safe_other' },

    [`users/${REGULAR_UID}`]: {
      id: REGULAR_UID,
      uid: REGULAR_UID,
      name: 'Regular Player',
      username: 'regular_player',
      role: 'player',
      isAdmin: false
    },

    ['games/game-upcoming-hosted']: {
      id: 'game-upcoming-hosted',
      title: 'Salmiya Padel Night',
      status: 'Open',
      organizerId: TARGET_UID,
      organizer: { id: TARGET_UID, name: 'Target Player', username: 'target_player', avatar: 'https://example.com/a.jpg' },
      participantIds: [TARGET_UID, OTHER_UID],
      participants: [
        { id: TARGET_UID, name: 'Target Player', username: 'target_player', avatar: 'https://example.com/a.jpg' },
        { id: OTHER_UID, name: 'Safe Other Player', username: 'safe_other', avatar: '' }
      ],
      currentPlayers: 2,
      maxPlayers: 4
    },
    ['games/game-completed-hosted']: {
      id: 'game-completed-hosted',
      title: 'Past Football Match',
      status: 'Completed',
      organizerId: TARGET_UID,
      organizer: { id: TARGET_UID, name: 'Target Player', username: 'target_player', avatar: 'https://example.com/a.jpg' },
      participantIds: [TARGET_UID, OTHER_UID],
      participants: [
        { id: TARGET_UID, name: 'Target Player', username: 'target_player', avatar: 'https://example.com/a.jpg' },
        { id: OTHER_UID, name: 'Safe Other Player', username: 'safe_other', avatar: '' }
      ],
      currentPlayers: 2,
      maxPlayers: 10
    },
    ['games/game-other-host-upcoming']: {
      id: 'game-other-host-upcoming',
      title: 'Mishref Basketball Run',
      status: 'Full',
      organizerId: OTHER_UID,
      organizer: { id: OTHER_UID, name: 'Safe Other Player', username: 'safe_other', avatar: '' },
      participantIds: [OTHER_UID, TARGET_UID],
      participants: [
        { id: OTHER_UID, name: 'Safe Other Player', username: 'safe_other', avatar: '' },
        { id: TARGET_UID, name: 'Target Player', username: 'target_player', avatar: '' }
      ],
      currentPlayers: 2,
      maxPlayers: 2
    },
    [`games/game-other-host-upcoming/participants/${TARGET_UID}`]: {
      uid: TARGET_UID,
      joinedAt: now
    },
    [`games/game-other-host-upcoming/participants/${OTHER_UID}`]: {
      uid: OTHER_UID,
      joinedAt: now
    },
    ['reports/rep-1']: {
      id: 'rep-1',
      reportedUserId: TARGET_UID,
      reporterId: OTHER_UID,
      status: 'open'
    },
    ['supportTickets/ticket-1']: {
      id: 'ticket-1',
      userId: TARGET_UID,
      subject: 'Account inquiry'
    }
  };
}

function makeStorageRecord(
  partial: Pick<StorageObjectWriteRecord, 'path' | 'prefix' | 'category' | 'ownerId' | 'fileName'>,
  sizeBytes: number
): StorageObjectWriteRecord {
  return {
    ...partial,
    contentType: 'image/jpeg',
    sizeBytes,
    isPrivate: partial.prefix === 'bookings' || partial.prefix === 'supportAttachments',
    uploadedBy: partial.ownerId,
    createdAt: new Date().toISOString()
  };
}

/**
 * Minimal in-memory SQL mock verifying parameterized D1 queries for `createCloudflareD1StorageAdapter`.
 */
function createMockD1Database() {
  const objects = new Map<string, Record<string, unknown>>();
  const chunks = new Map<string, Array<{ path: string; chunk_index: number; data: unknown }>>();
  const executedSql: Array<{ sql: string; args: unknown[] }> = [];

  const makeStatement = (sql: string, boundArgs: unknown[] = []): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      return makeStatement(sql, values);
    },
    async first<T = Record<string, unknown>>() {
      executedSql.push({ sql, args: boundArgs });
      if (sql.includes('FROM storage_objects WHERE path = ?')) {
        return (objects.get(String(boundArgs[0])) as unknown as T) ?? null;
      }
      return null;
    },
    async all<T = Record<string, unknown>>() {
      executedSql.push({ sql, args: boundArgs });
      if (sql.includes('SELECT path, prefix FROM storage_objects WHERE owner_id = ?')) {
        const owner = String(boundArgs[0]);
        const rows = Array.from(objects.values())
          .filter((o) => o.owner_id === owner)
          .map((o) => ({ path: o.path, prefix: o.prefix }));
        return { results: rows as unknown as T[] };
      }
      if (sql.includes('FROM storage_chunks WHERE path = ?')) {
        const rows = chunks.get(String(boundArgs[0])) || [];
        return { results: rows as unknown as T[] };
      }
      return { results: [] };
    },
    async run() {
      executedSql.push({ sql, args: boundArgs });
      if (sql.startsWith('DELETE FROM storage_chunks WHERE path = ?')) {
        chunks.delete(String(boundArgs[0]));
      } else if (sql.startsWith('DELETE FROM storage_objects WHERE path = ?')) {
        objects.delete(String(boundArgs[0]));
      } else if (sql.includes('INTO storage_objects')) {
        const [p, prefix, category, owner_id, content_type, file_name, size_bytes, chunk_count, is_private, uploaded_by, created_at] = boundArgs;
        objects.set(String(p), {
          path: String(p),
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
      } else if (sql.includes('INTO storage_chunks')) {
        const [p, idx, data] = boundArgs;
        const list = chunks.get(String(p)) || [];
        list.push({ path: String(p), chunk_index: Number(idx), data });
        chunks.set(String(p), list);
      }
      return { success: true };
    }
  });

  const db: D1DatabaseLike = {
    prepare(query: string) {
      return makeStatement(query, []);
    },
    async batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]) {
      const out = [];
      for (const stmt of statements) {
        out.push(await stmt.run());
      }
      return out as Array<{ results?: T[]; success?: boolean }>;
    }
  };

  return { db, objects, chunks, executedSql };
}

describe('Account Deletion Persistence & Resurrection Prevention', () => {
  beforeAll(async () => {
    primaryKey = await generateRsaKeyMaterial('kid-del-test-1');
  });

  afterEach(() => {
    clearJwksCacheForTests();
    vi.restoreAllMocks();
  });

  it('Scenarios 1–7 & 10: Admin deletes user with full Auth, Firestore, subcollections, usernames, games, and D1 cleanup while preserving other users', async () => {
    const harness = createMockBackendHarness(seedFullDeletionScenario());
    const storageAdapter = createInMemoryStorageAdapter();

    const sampleBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    await storageAdapter.putObject(
      makeStorageRecord({ path: `users/${TARGET_UID}/avatar_1.jpg`, prefix: 'users', category: 'avatar', ownerId: TARGET_UID, fileName: 'avatar_1.jpg' }, sampleBytes.byteLength),
      sampleBytes
    );
    await storageAdapter.putObject(
      makeStorageRecord({ path: `users/${TARGET_UID}/banner_1.jpg`, prefix: 'users', category: 'banner', ownerId: TARGET_UID, fileName: 'banner_1.jpg' }, sampleBytes.byteLength),
      sampleBytes
    );
    await storageAdapter.putObject(
      makeStorageRecord({ path: `bookings/${TARGET_UID}/receipt_1.jpg`, prefix: 'bookings', category: 'booking', ownerId: TARGET_UID, fileName: 'receipt_1.jpg' }, sampleBytes.byteLength),
      sampleBytes
    );
    await storageAdapter.putObject(
      makeStorageRecord({ path: `venues/${TARGET_UID}/shared_court.jpg`, prefix: 'venues', category: 'venue', ownerId: TARGET_UID, fileName: 'shared_court.jpg' }, sampleBytes.byteLength),
      sampleBytes
    );
    await storageAdapter.putObject(
      makeStorageRecord({ path: `users/${OTHER_UID}/other_avatar.jpg`, prefix: 'users', category: 'avatar', ownerId: OTHER_UID, fileName: 'other_avatar.jpg' }, sampleBytes.byteLength),
      sampleBytes
    );

    const serviceAccountJson = JSON.stringify({
      project_id: PROJECT_ID,
      client_email: 'firebase-adminsdk-test@influential-odyssey-hggh3.iam.gserviceaccount.com',
      private_key: primaryKey.privatePem
    });

    const result = await executeAdminAction({
      action: 'delete-player',
      authHeader: `Bearer ${await mintFirebaseIdToken(ADMIN_UID)}`,
      body: {
        targetUserId: TARGET_UID,
        confirmation: 'DELETE',
        reason: 'User violated fair play policy'
      },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      serviceAccountJson,
      storageAdapter,
      fetchImpl: harness.fetchFn,
      checkLiveAccountStatus: false
    });

    // 1. Authoritative response contract
    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(result.body.applied).toBe(true);
    expect(result.body.lifecycleState).toBe('deleted_by_admin');
    expect(result.body.auditLogged).toBe(true);
    expect(result.body.authCleanupStatus).toBe('deleted');

    // 2. Firebase Auth disabled + deleted via Identity Toolkit REST API
    expect(harness.identityCalls.map((c) => c.endpoint)).toEqual(['accounts:update', 'accounts:delete']);
    expect(harness.identityCalls[0].body).toMatchObject({ localId: TARGET_UID, disableUser: true });
    expect(typeof harness.identityCalls[0].body.validSince).toBe('string');
    expect(harness.identityCalls[1].body).toEqual({ localId: TARGET_UID });
    expect(harness.authUsers.has(TARGET_UID)).toBe(false);
    expect(harness.authUsers.has(OTHER_UID)).toBe(true);

    // 3. Immutable tombstone written + `/users/{uid}` and `/users/{uid}/private/account` deleted
    const tombstone = harness.docs.get(`accountLifecycle/${TARGET_UID}`);
    expect(tombstone).toBeDefined();
    expect(tombstone?.state).toBe('deleted_by_admin');
    expect(tombstone?.initiatedBy).toBe(ADMIN_UID);
    expect(tombstone?.cleanupSteps?.profileDeleted).toBe(true);
    expect(tombstone?.cleanupSteps?.subcollectionsDeleted).toBe(true);
    expect(tombstone?.cleanupSteps?.usernameReleased).toBe(true);
    expect(tombstone?.cleanupSteps?.privateDeleted).toBe(true);
    expect(tombstone?.cleanupSteps?.gamesHandled).toBe(true);
    expect(tombstone?.cleanupSteps?.storageCleaned).toBe(true);
    expect(tombstone?.cleanupSteps?.authHandled).toBe(true);
    expect(harness.docs.has(`users/${TARGET_UID}`)).toBe(false);
    expect(harness.docs.has(`users/${TARGET_UID}/private/account`)).toBe(false);

    // 4. All target subcollections + reciprocal social edges deleted
    expect(harness.docs.has(`users/${TARGET_UID}/profileDetails/details`)).toBe(false);
    expect(harness.docs.has(`users/${TARGET_UID}/badges/bug_tester`)).toBe(false);
    expect(harness.docs.has(`users/${TARGET_UID}/following/${OTHER_UID}`)).toBe(false);
    expect(harness.docs.has(`users/${OTHER_UID}/followers/${TARGET_UID}`)).toBe(false);
    expect(harness.docs.has(`users/${TARGET_UID}/friends/${OTHER_UID}`)).toBe(false);
    expect(harness.docs.has(`users/${OTHER_UID}/friends/${TARGET_UID}`)).toBe(false);
    expect(harness.docs.has(`users/${TARGET_UID}/blocked/some-blocked-uid`)).toBe(false);

    // 5. Both direct and orphaned owned usernames released; other user's username untouched
    expect(harness.docs.has('usernames/target_player')).toBe(false);
    expect(harness.docs.has('usernames/target_old_handle')).toBe(false);
    expect(harness.docs.has('usernames/safe_other')).toBe(true);

    // 6. D1 storage: target's private/profile files deleted; shared venue & other user's avatar preserved
    expect(result.body.storageDeletedCount).toBe(3);
    expect(await storageAdapter.getObject(`users/${TARGET_UID}/avatar_1.jpg`)).toBeNull();
    expect(await storageAdapter.getObject(`users/${TARGET_UID}/banner_1.jpg`)).toBeNull();
    expect(await storageAdapter.getObject(`bookings/${TARGET_UID}/receipt_1.jpg`)).toBeNull();
    expect(await storageAdapter.getObject(`venues/${TARGET_UID}/shared_court.jpg`)).not.toBeNull();
    expect(await storageAdapter.getObject(`users/${OTHER_UID}/other_avatar.jpg`)).not.toBeNull();

    // 7. Related games handled safely + historical audit/reports/support preserved
    const upcomingHosted = harness.docs.get('games/game-upcoming-hosted');
    expect(upcomingHosted?.status).toBe('Cancelled');
    expect(upcomingHosted?.organizerName).toBe('Deleted User');
    expect(upcomingHosted?.organizer?.name).toBe('Deleted User');
    expect(upcomingHosted?.organizer?.avatar).toBe('');

    const completedHosted = harness.docs.get('games/game-completed-hosted');
    expect(completedHosted).toBeDefined();
    expect(completedHosted?.status).toBe('Completed');
    expect(completedHosted?.organizerName).toBe('Deleted User');
    expect(completedHosted?.organizer?.name).toBe('Deleted User');
    expect(completedHosted?.organizer?.avatar).toBe('');

    const otherHostUpcoming = harness.docs.get('games/game-other-host-upcoming');
    expect(otherHostUpcoming).toBeDefined();
    expect(otherHostUpcoming?.organizerId).toBe(OTHER_UID);
    expect(otherHostUpcoming?.participantIds).toEqual([OTHER_UID]);
    expect(otherHostUpcoming?.currentPlayers).toBe(1);
    expect(otherHostUpcoming?.status).toBe('Almost Full');
    expect(harness.docs.has(`games/game-other-host-upcoming/participants/${TARGET_UID}`)).toBe(false);
    expect(harness.docs.has(`games/game-other-host-upcoming/participants/${OTHER_UID}`)).toBe(true);

    expect(harness.docs.has('reports/rep-1')).toBe(true);
    expect(harness.docs.has('supportTickets/ticket-1')).toBe(true);

    // Audit log written
    const modLogs = Array.from(harness.docs.entries()).filter(([k]) => k.startsWith('moderationLogs/'));
    expect(modLogs.length).toBeGreaterThanOrEqual(1);
    expect(modLogs.some(([, v]) => v.action === 'delete_player' && v.targetId === TARGET_UID)).toBe(true);

    // 10. Other user completely intact
    expect(harness.docs.get(`users/${OTHER_UID}`)?.username).toBe('safe_other');
    expect(harness.docs.has(`users/${OTHER_UID}/private/account`)).toBe(true);
    expect(harness.docs.has(`users/${OTHER_UID}/badges/bug_tester`)).toBe(true);
  });

  it('Scenario 2b & 6b: Cloudflare D1 SQL adapter deletes owned objects/chunks using parameterized SQL and excludes shared venues; reports manual_required cleanly when service account is unset', async () => {
    const d1Mock = createMockD1Database();
    const d1Adapter = createCloudflareD1StorageAdapter(d1Mock.db);
    const sampleBytes = new Uint8Array([1, 2, 3, 4]);

    await d1Adapter.putObject(
      makeStorageRecord({ path: `users/${TARGET_UID}/pic.jpg`, prefix: 'users', category: 'avatar', ownerId: TARGET_UID, fileName: 'pic.jpg' }, sampleBytes.byteLength),
      sampleBytes
    );
    await d1Adapter.putObject(
      makeStorageRecord({ path: `venues/${TARGET_UID}/court.jpg`, prefix: 'venues', category: 'venue', ownerId: TARGET_UID, fileName: 'court.jpg' }, sampleBytes.byteLength),
      sampleBytes
    );
    await d1Adapter.putObject(
      makeStorageRecord({ path: `users/${OTHER_UID}/safe.jpg`, prefix: 'users', category: 'avatar', ownerId: OTHER_UID, fileName: 'safe.jpg' }, sampleBytes.byteLength),
      sampleBytes
    );

    const harness = createMockBackendHarness(seedFullDeletionScenario());
    const result = await executeAdminAction({
      action: 'delete-player',
      authHeader: `Bearer ${await mintFirebaseIdToken(ADMIN_UID)}`,
      body: { targetUserId: TARGET_UID, confirmation: 'DELETE', reason: 'Cleanup' },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      serviceAccountJson: undefined,
      storageAdapter: d1Adapter,
      fetchImpl: harness.fetchFn,
      checkLiveAccountStatus: false
    });

    expect(result.status).toBe(200);
    expect(result.body.applied).toBe(true);
    expect(result.body.authCleanupStatus).toBe('manual_required');
    expect(result.body.storageDeletedCount).toBe(1);
    expect(d1Mock.objects.has(`users/${TARGET_UID}/pic.jpg`)).toBe(false);
    expect(d1Mock.chunks.has(`users/${TARGET_UID}/pic.jpg`)).toBe(false);
    expect(d1Mock.objects.has(`venues/${TARGET_UID}/court.jpg`)).toBe(true);
    expect(d1Mock.objects.has(`users/${OTHER_UID}/safe.jpg`)).toBe(true);
    expect(
      d1Mock.executedSql.some((q) => q.sql.includes('WHERE owner_id = ?') && q.args[0] === TARGET_UID)
    ).toBe(true);
  });

  it('Scenario 11: Cloudflare Pages `/api/admin/delete-player` rejects non-admin users with 403 and prevents deleting fellow active admins', async () => {
    const harness = createMockBackendHarness(seedFullDeletionScenario());
    vi.stubGlobal('fetch', harness.fetchFn);

    const regularToken = await mintFirebaseIdToken(REGULAR_UID);
    const nonAdminRes = await adminFunctionPost({
      request: new Request('https://la3ibkw.com/api/admin/delete-player', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://la3ibkw.com',
          Authorization: `Bearer ${regularToken}`
        },
        body: JSON.stringify({ targetUserId: TARGET_UID, confirmation: 'DELETE' })
      }),
      env: {
        FIREBASE_PROJECT_ID: PROJECT_ID,
        FIREBASE_DATABASE_ID: DATABASE_ID,
        FIREBASE_WEB_API_KEY: API_KEY
      },
      params: { path: ['delete-player'] }
    } as any);

    expect(nonAdminRes.status).toBe(403);
    expect(harness.docs.has(`users/${TARGET_UID}`)).toBe(true);
    expect(harness.docs.has(`accountLifecycle/${TARGET_UID}`)).toBe(false);

    const adminToken = await mintFirebaseIdToken(ADMIN_UID);
    const deleteAdminRes = await adminFunctionPost({
      request: new Request('https://la3ibkw.com/api/admin/delete-player', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://la3ibkw.com',
          Authorization: `Bearer ${adminToken}`
        },
        body: JSON.stringify({ targetUserId: ADMIN_2_UID, confirmation: 'DELETE' })
      }),
      env: {
        FIREBASE_PROJECT_ID: PROJECT_ID,
        FIREBASE_DATABASE_ID: DATABASE_ID,
        FIREBASE_WEB_API_KEY: API_KEY
      },
      params: { path: ['delete-player'] }
    } as any);

    expect(deleteAdminRes.status).toBe(403);
    expect(harness.docs.has(`accountLifecycle/${ADMIN_2_UID}`)).toBe(false);
  });

  it('Scenario 12: Retrying delete-player is completely idempotent (even when profile & Auth user are already gone)', async () => {
    const harness = createMockBackendHarness(seedFullDeletionScenario());
    const storageAdapter = createInMemoryStorageAdapter();
    const serviceAccountJson = JSON.stringify({
      project_id: PROJECT_ID,
      client_email: 'firebase-adminsdk-test@influential-odyssey-hggh3.iam.gserviceaccount.com',
      private_key: primaryKey.privatePem
    });
    const adminToken = await mintFirebaseIdToken(ADMIN_UID);

    const first = await executeAdminAction({
      action: 'delete-player',
      authHeader: `Bearer ${adminToken}`,
      body: { targetUserId: TARGET_UID, confirmation: 'DELETE', reason: 'First run' },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      serviceAccountJson,
      storageAdapter,
      fetchImpl: harness.fetchFn,
      checkLiveAccountStatus: false
    });
    expect(first.status).toBe(200);
    expect(first.body.applied).toBe(true);
    const firstInitiatedAt = harness.docs.get(`accountLifecycle/${TARGET_UID}`)?.initiatedAt;

    // Simulate a stray username left behind before retry
    harness.docs.set('usernames/stray_handle', { uid: TARGET_UID, username: 'stray_handle' });

    const retry = await executeAdminAction({
      action: 'delete-player',
      authHeader: `Bearer ${adminToken}`,
      body: { targetUserId: TARGET_UID, confirmation: 'DELETE', reason: 'Idempotent retry' },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      serviceAccountJson,
      storageAdapter,
      fetchImpl: harness.fetchFn,
      checkLiveAccountStatus: false
    });

    expect(retry.status).toBe(200);
    expect(retry.body.applied).toBe(true);
    expect(retry.body.authCleanupStatus).toBe('deleted');
    expect(harness.docs.has('usernames/stray_handle')).toBe(false);
    expect(harness.docs.get(`accountLifecycle/${TARGET_UID}`)?.initiatedAt).toBe(firstInitiatedAt);
    expect(harness.docs.get(`accountLifecycle/${TARGET_UID}`)?.version).toBeGreaterThanOrEqual(2);
  });

  it('Scenarios 8 & 9: createOrFetchUserProfile NEVER recreates deleted accounts on refresh/re-login (tombstone, allowCreate:false, and legacy missing-profile)', async () => {
    const store = new Map<string, Record<string, any>>();
    const setDocCalls: string[] = [];

    vi.resetModules();
    vi.doMock('firebase/firestore', async () => {
      const actual = await vi.importActual<any>('firebase/firestore');
      return {
        ...actual,
        doc: (_db: any, ...segments: string[]) => ({
          path: segments.join('/'),
          id: segments[segments.length - 1]
        }),
        getDoc: async (ref: { path: string }) => {
          const data = store.get(ref.path);
          return {
            exists: () => data !== undefined,
            data: () => (data ? structuredClone(data) : undefined)
          };
        },
        setDoc: async (ref: { path: string }, data: any) => {
          setDocCalls.push(ref.path);
          store.set(ref.path, structuredClone(data));
        },
        runTransaction: async (_db: any, fn: any) => {
          const tx = {
            get: async (ref: { path: string }) => {
              const data = store.get(ref.path);
              return {
                exists: () => data !== undefined,
                data: () => (data ? structuredClone(data) : undefined)
              };
            },
            set: (ref: { path: string }, data: any) => {
              setDocCalls.push(ref.path);
              store.set(ref.path, structuredClone(data));
            }
          };
          return fn(tx);
        }
      };
    });

    const firebaseMod = await import('../src/lib/firebase');
    const { createOrFetchUserProfile, isAccountDeletedError } = firebaseMod;

    // Case A: Account has `/accountLifecycle/{uid}` tombstone (`deleted_by_admin`)
    store.set(`accountLifecycle/${TARGET_UID}`, {
      uid: TARGET_UID,
      state: 'deleted_by_admin',
      deletedBy: ADMIN_UID,
      reason: 'Deleted by admin'
    });

    await expect(
      createOrFetchUserProfile(
        { uid: TARGET_UID, email: 'deleted@example.com', emailVerified: true } as any,
        { name: 'Ghost User' },
        { allowCreate: true }
      )
    ).rejects.toSatisfy((err: unknown) => isAccountDeletedError(err) && err.lifecycleState === 'deleted_by_admin');

    expect(setDocCalls.length).toBe(0);
    expect(store.has(`users/${TARGET_UID}`)).toBe(false);
    expect(store.has(`users/${TARGET_UID}/private/account`)).toBe(false);

    // Case B: Returning session refresh with `allowCreate: false` when `/users/{uid}` is missing
    const legacyUid = 'uid-legacy-deleted-before-fix';
    await expect(
      createOrFetchUserProfile(
        {
          uid: legacyUid,
          email: 'legacy@example.com',
          emailVerified: true,
          metadata: { creationTime: new Date(Date.now() - 24 * 60 * 60 * 1000).toUTCString() }
        } as any,
        undefined,
        { allowCreate: false }
      )
    ).rejects.toSatisfy((err: unknown) => isAccountDeletedError(err));

    expect(setDocCalls.length).toBe(0);
    expect(store.has(`users/${legacyUid}`)).toBe(false);

    // Case C: Legacy deleted account without explicit `allowCreate` option whose creationTime is old
    await expect(
      createOrFetchUserProfile(
        {
          uid: legacyUid,
          email: 'legacy@example.com',
          emailVerified: true,
          metadata: { creationTime: new Date(Date.now() - 10 * 60 * 1000).toUTCString() }
        } as any
      )
    ).rejects.toSatisfy((err: unknown) => isAccountDeletedError(err));

    expect(setDocCalls.length).toBe(0);
    expect(store.has(`users/${legacyUid}`)).toBe(false);

    // Case D: Real-time lifecycle evaluation blocks active sessions immediately
    expect(evaluateAccountLifecycle({ state: 'deleted_by_admin' }).blocked).toBe(true);
    expect(evaluateAccountLifecycle({ state: 'deleted_by_user' }).blocked).toBe(true);
    expect(evaluateAccountLifecycle({ state: 'deletion_pending' }).blocked).toBe(true);
    expect(evaluateAccountLifecycle(null).blocked).toBe(false);

    vi.doUnmock('firebase/firestore');
  });
});
