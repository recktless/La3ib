/**
 * Regression & Verification Suite:
 * 1. Profile Picture (PFP) Upload Pipeline (Client -> Broker -> Cloudflare D1 -> Profile Sync & Rollback)
 * 2. Authoritative Administrator Access Restoration (`BFq94lRunNfqAJHgbbBqAVU3WmJ2` / `khalidalami5555@gmail.com`)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const {
  mockStore,
  mockAuthState,
  mockSetDoc,
  mockUpdateDoc,
  mockGetDoc,
  mockDeleteDoc,
  mockUpdateProfile
} = vi.hoisted(() => {
  const mockStore = new Map<string, Record<string, any>>();
  const mockAuthState: { currentUser: any } = { currentUser: null };

  const applyFieldUpdates = (existing: Record<string, any>, updates: Record<string, any>) => {
    const next = { ...existing };
    for (const [k, v] of Object.entries(updates)) {
      if (v && typeof v === 'object' && v.__deleteField === true) {
        delete next[k];
      } else {
        next[k] = v;
      }
    }
    return next;
  };

  const mockSetDoc = vi.fn(async (refObj: any, data: any, opts?: any) => {
    const existing = opts?.merge ? mockStore.get(refObj.path) || {} : {};
    mockStore.set(refObj.path, applyFieldUpdates(existing, data));
  });

  const mockUpdateDoc = vi.fn(async (refObj: any, data: any) => {
    const existing = mockStore.get(refObj.path) || {};
    mockStore.set(refObj.path, applyFieldUpdates(existing, data));
  });

  const mockGetDoc = vi.fn(async (refObj: any) => {
    const val = mockStore.get(refObj.path);
    return {
      exists: () => val !== undefined,
      id: refObj.id,
      data: () => (val ? { ...val } : undefined)
    };
  });

  const mockDeleteDoc = vi.fn(async (refObj: any) => {
    mockStore.delete(refObj.path);
  });

  const mockUpdateProfile = vi.fn(async () => undefined);

  return {
    mockStore,
    mockAuthState,
    mockSetDoc,
    mockUpdateDoc,
    mockGetDoc,
    mockDeleteDoc,
    mockUpdateProfile
  };
});

vi.mock('firebase/app', () => ({
  initializeApp: vi.fn(() => ({ name: '[DEFAULT]' })),
  getApps: vi.fn(() => []),
  getApp: vi.fn(() => ({ name: '[DEFAULT]' }))
}));

vi.mock('firebase/auth', () => ({
  getAuth: vi.fn(() => mockAuthState),
  GoogleAuthProvider: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  signInWithEmailAndPassword: vi.fn(),
  signInWithPopup: vi.fn(),
  signOut: vi.fn(),
  onAuthStateChanged: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  updateProfile: mockUpdateProfile,
  deleteUser: vi.fn(),
  EmailAuthProvider: { credential: vi.fn() },
  reauthenticateWithCredential: vi.fn(),
  reauthenticateWithPopup: vi.fn()
}));

vi.mock('firebase/firestore', () => ({
  getFirestore: vi.fn(() => ({ _mockDb: true })),
  initializeFirestore: vi.fn(() => ({ _mockDb: true })),
  collection: vi.fn((_db: any, ...segments: string[]) => ({
    path: segments.join('/')
  })),
  doc: vi.fn((dbOrCol: any, ...segments: string[]) => {
    if (dbOrCol && typeof dbOrCol.path === 'string') {
      const id = segments[segments.length - 1] || `auto_${Math.random().toString(36).slice(2, 8)}`;
      const fullSegments = segments.length > 0 ? [dbOrCol.path, ...segments] : [dbOrCol.path, id];
      return {
        path: fullSegments.join('/'),
        id
      };
    }
    return {
      path: segments.join('/'),
      id: segments[segments.length - 1]
    };
  }),
  getDoc: mockGetDoc,
  getDocs: vi.fn(async () => ({ docs: [], empty: true })),
  setDoc: mockSetDoc,
  updateDoc: mockUpdateDoc,
  deleteDoc: mockDeleteDoc,
  addDoc: vi.fn(),
  onSnapshot: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  serverTimestamp: vi.fn(() => ({ __serverTimestamp: true })),
  Timestamp: {
    fromDate: (d: Date) => d,
    now: () => new Date()
  },
  arrayUnion: vi.fn((...args: any[]) => ({ __arrayUnion: args })),
  arrayRemove: vi.fn((...args: any[]) => ({ __arrayRemove: args })),
  increment: vi.fn((n: number) => ({ __increment: n })),
  deleteField: vi.fn(() => ({ __deleteField: true })),
  runTransaction: vi.fn(async (_db: any, fn: any) =>
    fn({
      get: (ref: any) => mockGetDoc(ref),
      set: (ref: any, data: any, opts?: any) => mockSetDoc(ref, data, opts),
      update: (ref: any, data: any) => mockUpdateDoc(ref, data),
      delete: (ref: any) => mockDeleteDoc(ref)
    })
  ),
  writeBatch: vi.fn(() => ({
    set: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    commit: vi.fn(async () => undefined)
  }))
}));

vi.mock('firebase/storage', () => ({
  getStorage: vi.fn(() => ({ _mockStorage: true })),
  ref: vi.fn(),
  uploadBytes: vi.fn(),
  getDownloadURL: vi.fn(),
  getBlob: vi.fn(),
  deleteObject: vi.fn()
}));

import {
  uploadUserProfilePicture,
  uploadUserBanner,
  removeUserBanner,
  uploadVenuePhoto,
  uploadSupportAttachment,
  uploadBookingConfirmation,
  deleteUserStorageObject,
  updateUserProfileInFirestore,
  createOrFetchUserProfile,
  checkIsAdminInFirestore,
  compressImageClient,
  createGameInFirestore,
  _setTestAuthInstance,
  _setTestDbInstance
} from '../src/lib/firebase';
import {
  handleStorageUpload,
  handleStoragePublicRead,
  handleStorageDownload,
  handleStorageDelete
} from '../src/lib/storageBroker';
import {
  createCloudflareD1StorageAdapter,
  type D1DatabaseLike,
  type D1ExecResultLike,
  type D1PreparedStatementLike
} from '../src/lib/d1StorageAdapter';
import {
  clearJwksCacheForTests,
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  encodeFirestoreFields
} from '../src/lib/serverAuth';
import { executeAdminAction } from '../src/lib/adminOperations';
import { buildBootstrapAdminAuditLog, parseArgs } from '../scripts/bootstrap-admin';
import { isSafeProfileImageUrl } from '../src/lib/storageSecurity';
import { DEFAULT_GUEST_AVATAR } from '../src/types';

const TARGET_ADMIN_UID = 'BFq94lRunNfqAJHgbbBqAVU3WmJ2';
const TARGET_ADMIN_EMAIL = 'khalidalami5555@gmail.com';

const VALID_JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);
const DISGUISED_SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');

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

function createFakeD1(options: { missingTables?: boolean } = {}) {
  const objects = new Map<string, Record<string, any>>();
  const chunks = new Map<string, Array<{ chunk_index: number; data: number[] }>>();

  const exec = (sql: string, bindings: unknown[]): D1ExecResultLike<any> => {
    if (options.missingTables) {
      throw new Error('D1_ERROR: no such table: storage_objects');
    }
    const normalized = sql.replace(/\s+/g, ' ').trim();
    if (normalized.startsWith('INSERT INTO storage_objects')) {
      const [path, prefix, category, owner_id, content_type, file_name, size_bytes, chunk_count, is_private, uploaded_by, created_at] = bindings;
      objects.set(String(path), {
        path: String(path),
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
      const [path, idx, data] = bindings;
      const list = chunks.get(String(path)) || [];
      list.push({
        chunk_index: Number(idx),
        data: data instanceof Uint8Array ? Array.from(data) : Array.from(data as number[])
      });
      chunks.set(String(path), list);
      return { success: true, meta: { changes: 1 } };
    }
    if (normalized.includes('SUM(size_bytes)') && normalized.includes('WHERE owner_id = ?')) {
      const ownerId = String(bindings[0]);
      let total_bytes = 0;
      let object_count = 0;
      for (const r of objects.values()) {
        if (r.owner_id === ownerId) {
          total_bytes += r.size_bytes;
          object_count++;
        }
      }
      return { success: true, results: [{ total_bytes, object_count }] };
    }
    if (normalized.includes('SUM(size_bytes)') && !normalized.includes('WHERE')) {
      let total_bytes = 0;
      for (const r of objects.values()) total_bytes += r.size_bytes;
      return { success: true, results: [{ total_bytes }] };
    }
    if (normalized.startsWith('SELECT path, prefix, category')) {
      const found = objects.get(String(bindings[0]));
      return { success: true, results: found ? [{ ...found }] : [] };
    }
    if (normalized.startsWith('SELECT chunk_index, data FROM storage_chunks')) {
      const list = (chunks.get(String(bindings[0])) || []).slice().sort((a, b) => a.chunk_index - b.chunk_index);
      return { success: true, results: list };
    }
    if (normalized.startsWith('SELECT path FROM storage_objects WHERE owner_id = ? AND category = ?')) {
      const ownerId = String(bindings[0]);
      const category = String(bindings[1]);
      const exclude = bindings[2] ? String(bindings[2]) : undefined;
      const matched = Array.from(objects.values())
        .filter((r) => r.owner_id === ownerId && r.category === category && (!exclude || r.path !== exclude))
        .map((r) => ({ path: r.path }));
      return { success: true, results: matched };
    }
    if (normalized.startsWith('DELETE FROM storage_chunks WHERE path = ?')) {
      const existed = chunks.delete(String(bindings[0]));
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }
    if (normalized.startsWith('DELETE FROM storage_objects WHERE path = ?')) {
      const existed = objects.delete(String(bindings[0]));
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }
    return { success: true, results: [] };
  };

  const makeStmt = (sql: string, bindings: unknown[] = []): D1PreparedStatementLike => ({
    bind: (...vals: unknown[]) => makeStmt(sql, vals),
    first: async <T>() => (exec(sql, bindings).results?.[0] as T) ?? null,
    all: async <T>() => ({ success: true, results: (exec(sql, bindings).results || []) as T[] }),
    run: async () => exec(sql, bindings)
  });

  const db: D1DatabaseLike = {
    prepare: (sql: string) => makeStmt(sql),
    batch: async <T>(stmts: D1PreparedStatementLike[]) => {
      const out: Array<D1ExecResultLike<T>> = [];
      for (const s of stmts) out.push((await s.run()) as D1ExecResultLike<T>);
      return out;
    }
  };

  return { db, objects, chunks };
}

describe('PFP Upload Diagnostics, D1 Broker Integration & Admin Access Verification', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    clearJwksCacheForTests();
    mockStore.clear();
    _setTestDbInstance({ _mockDb: true } as any);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    _setTestAuthInstance(null);
  });

  describe('1. Profile Picture (PFP) Upload End-to-End & Failure Modes', () => {
    it('completes first PFP upload through handleStorageUpload + D1 adapter, persists across re-fetch, and serves bytes publicly', async () => {
      const key = await createTestRsaKey('kid-pfp-1');
      const uid = 'user_pfp_1';
      const token = await signTestFirebaseToken(key, {
        sub: uid,
        user_id: uid,
        email: 'player@la3ibkw.com',
        email_verified: true
      });
      const fakeD1 = createFakeD1();
      const adapter = createCloudflareD1StorageAdapter(fakeD1.db);

      const firestoreRestFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes(`/admins/${uid}`)) {
          return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
        }
        if (url.includes(`/accountLifecycle/${uid}`)) {
          return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
        }
        if (url.includes(`/userModeration/${uid}`)) {
          return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
        }
        return new Response('{}', { status: 404 });
      }) as any;

      _setTestAuthInstance({
        currentUser: {
          uid,
          email: 'player@la3ibkw.com',
          emailVerified: true,
          getIdToken: vi.fn(async () => token)
        }
      } as any);

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers || {});
        if (url === '/api/storage/upload') {
          const bodyBlob = init?.body as Blob;
          const bytes = new Uint8Array(await bodyBlob.arrayBuffer());
          const result = await handleStorageUpload({
            authHeader: headers.get('Authorization'),
            category: headers.get('X-Storage-Category'),
            targetId: headers.get('X-Storage-Target-Id'),
            fileName: headers.get('X-Storage-File-Name'),
            contentType: headers.get('Content-Type'),
            bytes,
            deferReplace: headers.get('X-Storage-Defer-Replace') === 'true',
            storageAdapter: adapter,
            jwksOverride: [key.jwk],
            fetchImpl: firestoreRestFetch
          });
          return new Response(JSON.stringify(result.body), {
            status: result.status,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ success: false }), { status: 404 });
      }) as any;

      // Also test Unicode/Arabic filename to verify X-Storage-File-Name is ISO-8859-1 header safe
      const avatarFile = new File([VALID_JPEG_BYTES], 'صورة_شخصية.jpg', { type: 'image/jpeg' });
      const avatarUrl = await uploadUserProfilePicture(avatarFile, uid);

      expect(isSafeProfileImageUrl(avatarUrl)).toBe(true);
      expect(avatarUrl.startsWith(`/api/storage/public/users/${uid}/avatar_`)).toBe(true);
      expect(fakeD1.objects.size).toBe(1);

      // Verify public media read returns the stored JPEG bytes with security headers
      const storagePath = avatarUrl.replace('/api/storage/public/', '');
      const readRes = await handleStoragePublicRead({ storagePath, storageAdapter: adapter });
      expect(readRes.ok).toBe(true);
      if (readRes.ok) {
        expect(readRes.contentType).toBe('image/jpeg');
        expect(Array.from(readRes.bytes)).toEqual(Array.from(VALID_JPEG_BYTES));
        expect(readRes.headers['X-Content-Type-Options']).toBe('nosniff');
      }

      // Persist onto user doc and verify sign-in/refresh preserves the D1 URL instead of DEFAULT_GUEST_AVATAR
      mockStore.set(`users/${uid}`, {
        id: uid,
        uid,
        name: 'Player One',
        username: 'player_one',
        avatar: ''
      });
      await updateUserProfileInFirestore(uid, { avatar: avatarUrl });

      const restoredProfile = await createOrFetchUserProfile({
        uid,
        email: 'player@la3ibkw.com',
        emailVerified: true,
        displayName: 'Player One',
        photoURL: null
      } as any);
      expect(restoredProfile.avatar).toBe(avatarUrl);
      expect(restoredProfile.avatar).not.toBe(DEFAULT_GUEST_AVATAR);
    });

    it('supports replacing an existing PFP and deletes old D1 object only after Firestore update succeeds', async () => {
      const key = await createTestRsaKey('kid-pfp-replace');
      const uid = 'user_pfp_replace';
      const token = await signTestFirebaseToken(key, {
        sub: uid,
        user_id: uid,
        email: 'replace@la3ibkw.com',
        email_verified: true
      });
      const fakeD1 = createFakeD1();
      const adapter = createCloudflareD1StorageAdapter(fakeD1.db);

      const firestoreRestFetch: typeof fetch = vi.fn(async () => new Response('{}', { status: 404 })) as any;

      _setTestAuthInstance({
        currentUser: {
          uid,
          email: 'replace@la3ibkw.com',
          emailVerified: true,
          getIdToken: vi.fn(async () => token)
        }
      } as any);

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers || {});
        if (url === '/api/storage/upload') {
          const bytes = new Uint8Array(await (init?.body as Blob).arrayBuffer());
          const result = await handleStorageUpload({
            authHeader: headers.get('Authorization'),
            category: headers.get('X-Storage-Category'),
            targetId: headers.get('X-Storage-Target-Id'),
            fileName: headers.get('X-Storage-File-Name'),
            contentType: headers.get('Content-Type'),
            bytes,
            deferReplace: headers.get('X-Storage-Defer-Replace') === 'true',
            storageAdapter: adapter,
            jwksOverride: [key.jwk],
            fetchImpl: firestoreRestFetch
          });
          return new Response(JSON.stringify(result.body), {
            status: result.status,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url === '/api/storage/delete') {
          const body = JSON.parse(String(init?.body || '{}'));
          const result = await handleStorageDelete({
            authHeader: headers.get('Authorization'),
            storagePath: body.storagePath,
            storageAdapter: adapter,
            jwksOverride: [key.jwk],
            fetchImpl: firestoreRestFetch
          });
          return new Response(JSON.stringify(result.body), {
            status: result.status,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response('{}', { status: 404 });
      }) as any;

      const firstUrl = await uploadUserProfilePicture(new File([VALID_JPEG_BYTES], 'first.jpg', { type: 'image/jpeg' }), uid);
      expect(fakeD1.objects.size).toBe(1);

      const secondUrl = await uploadUserProfilePicture(
        new File([VALID_PNG_BYTES], 'second.png', { type: 'image/png' }),
        uid,
        { deferReplace: true }
      );
      expect(secondUrl).not.toBe(firstUrl);
      expect(fakeD1.objects.size).toBe(2);

      // Simulate Firestore update success, then delete old avatar
      await updateUserProfileInFirestore(uid, { avatar: secondUrl });
      await deleteUserStorageObject(firstUrl);
      expect(fakeD1.objects.size).toBe(1);
      expect(fakeD1.objects.has(secondUrl.replace('/api/storage/public/', ''))).toBe(true);
    });

    it('rolls back orphaned uploaded PFP when Firestore profile update fails', async () => {
      const uid = 'user_pfp_rollback';
      const deletedPaths: string[] = [];
      _setTestAuthInstance({
        currentUser: {
          uid,
          email: 'rollback@la3ibkw.com',
          emailVerified: true,
          getIdToken: vi.fn(async () => 'tok-123')
        }
      } as any);

      const uploadedStoragePath = `users/${uid}/avatar_1760000001_ab12.jpg`;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/storage/upload') {
          return new Response(
            JSON.stringify({
              success: true,
              storagePath: uploadedStoragePath,
              downloadUrl: `/api/storage/public/${uploadedStoragePath}`
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === '/api/storage/delete') {
          const parsed = JSON.parse(String(init?.body || '{}'));
          deletedPaths.push(parsed.storagePath);
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response('{}', { status: 404 });
      }) as any;

      const uploadedUrl = await uploadUserProfilePicture(
        new File([VALID_JPEG_BYTES], 'pic.jpg', { type: 'image/jpeg' }),
        uid,
        { deferReplace: true }
      );

      mockSetDoc.mockRejectedValueOnce(new Error('Missing or insufficient permissions.'));
      await expect(updateUserProfileInFirestore(uid, { avatar: uploadedUrl })).rejects.toThrow(
        /permissions/i
      );

      // ProfileTab/caller orphan cleanup removes the uncommitted storage file
      await deleteUserStorageObject(uploadedUrl);
      expect(deletedPaths).toEqual([uploadedStoragePath]);
    });

    it('rejects unauthenticated uploads, invalid/disguised formats, oversized images, HTTP 200 HTML fallback, 503 unconfigured D1, and missing D1 tables with explicit diagnostics', async () => {
      // 1. Unauthenticated upload
      _setTestAuthInstance(null);
      await expect(
        uploadUserProfilePicture(new File([VALID_JPEG_BYTES], 'pic.jpg', { type: 'image/jpeg' }), 'u1')
      ).rejects.toThrow(/unauthorized|sign in/i);

      // Authenticated user for subsequent error tests
      _setTestAuthInstance({
        currentUser: {
          uid: 'u1',
          email: 'u1@la3ibkw.com',
          emailVerified: true,
          getIdToken: vi.fn(async () => 'tok-u1')
        }
      } as any);

      // 2. Invalid SVG & oversized image
      await expect(
        uploadUserProfilePicture(new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' }), 'u1')
      ).rejects.toThrow(/unsupported file format|invalid file/i);

      const bigFile = new File([new Uint8Array(1024)], 'big.jpg', { type: 'image/jpeg' });
      Object.defineProperty(bigFile, 'size', { value: 11 * 1024 * 1024 });
      await expect(uploadUserProfilePicture(bigFile, 'u1')).rejects.toThrow(/10MB/i);

      // 3. Disguised SVG bytes claimed as image/jpeg rejected by storage broker
      const key = await createTestRsaKey('kid-err-1');
      const token = await signTestFirebaseToken(key, { sub: 'u1', user_id: 'u1', email_verified: true });
      const fakeD1 = createFakeD1();
      const adapter = createCloudflareD1StorageAdapter(fakeD1.db);
      const brokerSpoof = await handleStorageUpload({
        authHeader: `Bearer ${token}`,
        category: 'avatar',
        targetId: 'u1',
        fileName: 'evil.jpg',
        contentType: 'image/jpeg',
        bytes: DISGUISED_SVG_BYTES,
        storageAdapter: adapter,
        jwksOverride: [key.jwk],
        fetchImpl: (async () => new Response('{}', { status: 404 })) as any
      });
      expect(brokerSpoof.status).toBe(400);
      expect(brokerSpoof.body.code).toBe('INVALID_FILE_SIGNATURE');

      // 4. HTTP 200 HTML SPA fallback MUST fail explicitly instead of masking as "Could not upload profile picture cleanly."
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        globalThis.fetch = vi.fn(async () =>
          new Response('<!doctype html><html><body>SPA</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          })
        ) as any;

        await expect(
          uploadUserProfilePicture(new File([VALID_JPEG_BYTES], 'pic.jpg', { type: 'image/jpeg' }), 'u1')
        ).rejects.toThrow(/returned HTML instead of JSON/i);

        // 5. Missing D1 tables surfaces STORAGE_SCHEMA_MISSING diagnostic
        const missingSchemaD1 = createFakeD1({ missingTables: true });
        const missingSchemaAdapter = createCloudflareD1StorageAdapter(missingSchemaD1.db);
        const schemaErr = await handleStorageUpload({
          authHeader: `Bearer ${token}`,
          category: 'avatar',
          targetId: 'u1',
          fileName: 'pic.jpg',
          contentType: 'image/jpeg',
          bytes: VALID_JPEG_BYTES,
          storageAdapter: missingSchemaAdapter,
          jwksOverride: [key.jwk],
          fetchImpl: (async () => new Response('{}', { status: 404 })) as any
        });
        expect(schemaErr.status).toBe(502);
        expect(schemaErr.body.code).toBe('STORAGE_SCHEMA_MISSING');

        // 6. Unconfigured D1 returns 503 and propagates clear error to uploadUserProfilePicture
        const unconfigured = await handleStorageUpload({
          authHeader: `Bearer ${token}`,
          category: 'avatar',
          targetId: 'u1',
          fileName: 'pic.jpg',
          contentType: 'image/jpeg',
          bytes: VALID_JPEG_BYTES,
          storageAdapter: null,
          jwksOverride: [key.jwk],
          fetchImpl: (async () => new Response('{}', { status: 404 })) as any
        });
        expect(unconfigured.status).toBe(503);

        globalThis.fetch = vi.fn(async () =>
          new Response(JSON.stringify(unconfigured.body), {
            status: unconfigured.status,
            headers: { 'Content-Type': 'application/json' }
          })
        ) as any;

        await expect(
          uploadUserProfilePicture(new File([VALID_JPEG_BYTES], 'pic.jpg', { type: 'image/jpeg' }), 'u1')
        ).rejects.toThrow(/storage backend|not configured/i);
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    it('compressImageClient records explicit image/jpeg MIME when WebView omits Blob.type', async () => {
      const file = new File([VALID_JPEG_BYTES], 'photo.png', { type: 'image/png' });
      const origWindow = globalThis.window;
      const origDoc = globalThis.document;
      const origFileReader = globalThis.FileReader;
      const origImage = globalThis.Image;

      try {
        (globalThis as any).window = globalThis;
        (globalThis as any).document = {
          createElement: () => ({
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: vi.fn() }),
            toDataURL: () => 'data:image/jpeg;base64,AA==',
            toBlob: (cb: (b: Blob | null) => void) => {
              // Simulate WebView returning a JPEG blob with empty type string
              cb(new Blob([VALID_JPEG_BYTES], { type: '' }));
            }
          })
        };
        (globalThis as any).FileReader = class {
          onload: ((e: any) => void) | null = null;
          onerror: (() => void) | null = null;
          readAsDataURL() {
            this.onload?.({ target: { result: 'data:image/png;base64,AA==' } });
          }
        };
        (globalThis as any).Image = class {
          width = 800;
          height = 600;
          onload: (() => void) | null = null;
          onerror: (() => void) | null = null;
          set src(_v: string) {
            this.onload?.();
          }
        };

        const res = await compressImageClient(file, 400, 0.82);
        expect(res.mimeType).toBe('image/jpeg');
      } finally {
        (globalThis as any).window = origWindow;
        (globalThis as any).document = origDoc;
        (globalThis as any).FileReader = origFileReader;
        (globalThis as any).Image = origImage;
      }
    });
  });

  describe('2. Authoritative Admin Restoration & Privilege Enforcement (`BFq94lRunNfqAJHgbbBqAVU3WmJ2`)', () => {
    it('recognizes khalidalami5555@gmail.com (BFq94lRunNfqAJHgbbBqAVU3WmJ2) only with verified email + active /admins/{uid} record', async () => {
      const authUser = {
        uid: TARGET_ADMIN_UID,
        email: TARGET_ADMIN_EMAIL,
        emailVerified: true,
        displayName: 'Khalid Alami'
      };
      _setTestAuthInstance({ currentUser: authUser } as any);

      // Case A: Missing /admins/{uid} -> strictly denied (never relies on hardcoded email!)
      mockStore.set(`users/${TARGET_ADMIN_UID}`, {
        id: TARGET_ADMIN_UID,
        uid: TARGET_ADMIN_UID,
        name: 'Khalid Alami',
        username: 'khalid_admin',
        isAdmin: true // Spoofed public field must NOT grant admin!
      });
      expect(await checkIsAdminInFirestore(authUser)).toBe(false);

      // Case B: Active /admins/{uid} present, emailVerified === true -> granted
      mockStore.set(`admins/${TARGET_ADMIN_UID}`, {
        uid: TARGET_ADMIN_UID,
        role: 'admin',
        active: true,
        revokedAt: null,
        email: TARGET_ADMIN_EMAIL
      });
      expect(await checkIsAdminInFirestore(authUser)).toBe(true);

      const profile = await createOrFetchUserProfile(authUser as any);
      expect(profile.isAdmin).toBe(true);

      // Case C: Unverified email with active /admins/{uid} -> denied
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(await checkIsAdminInFirestore({ uid: TARGET_ADMIN_UID, emailVerified: false })).toBe(false);
      } finally {
        consoleWarnSpy.mockRestore();
      }
    });

    it('authorizes /api/admin verify-admin & moderation actions for BFq94lRunNfqAJHgbbBqAVU3WmJ2 and denies non-admins', async () => {
      const key = await createTestRsaKey('kid-admin-verify');
      const adminToken = await signTestFirebaseToken(key, {
        sub: TARGET_ADMIN_UID,
        user_id: TARGET_ADMIN_UID,
        email: TARGET_ADMIN_EMAIL,
        email_verified: true
      });
      const unverifiedAdminToken = await signTestFirebaseToken(key, {
        sub: TARGET_ADMIN_UID,
        user_id: TARGET_ADMIN_UID,
        email: TARGET_ADMIN_EMAIL,
        email_verified: false
      });
      const ordinaryUserToken = await signTestFirebaseToken(key, {
        sub: 'ordinary_user_999',
        user_id: 'ordinary_user_999',
        email: 'user@la3ibkw.com',
        email_verified: true
      });

      const restFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        expect(url).toContain(`/projects/${DEFAULT_FIREBASE_PROJECT_ID}/databases/${DEFAULT_FIRESTORE_DATABASE_ID}/documents/`);

        if (url.includes(`/accountLifecycle/`)) {
          return new Response('{}', { status: 404 });
        }
        if (url.includes(`/admins/${TARGET_ADMIN_UID}`)) {
          return new Response(
            JSON.stringify({
              fields: encodeFirestoreFields({
                uid: TARGET_ADMIN_UID,
                role: 'admin',
                active: true,
                revokedAt: null,
                email: TARGET_ADMIN_EMAIL
              })
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes(`/admins/ordinary_user_999`)) {
          return new Response('{}', { status: 404 });
        }
        return new Response('{}', { status: 404 });
      }) as any;

      // 1. Target admin succeeds
      const okRes = await executeAdminAction({
        action: 'verify-admin',
        authHeader: `Bearer ${adminToken}`,
        body: {},
        jwksOverride: [key.jwk],
        fetchImpl: restFetch
      });
      expect(okRes.status).toBe(200);
      expect(okRes.body.success).toBe(true);
      expect(okRes.body.authorized).toBe(true);
      expect(okRes.body.role).toBe('admin');
      expect(okRes.body.uid).toBe(TARGET_ADMIN_UID);

      // 2. Same UID with email_verified: false -> 403
      const unverifiedRes = await executeAdminAction({
        action: 'verify-admin',
        authHeader: `Bearer ${unverifiedAdminToken}`,
        body: {},
        jwksOverride: [key.jwk],
        fetchImpl: restFetch
      });
      expect(unverifiedRes.status).toBe(403);
      expect(unverifiedRes.body.code).toBe('EMAIL_NOT_VERIFIED');

      // 3. Ordinary user -> 403
      const userRes = await executeAdminAction({
        action: 'verify-admin',
        authHeader: `Bearer ${ordinaryUserToken}`,
        body: {},
        jwksOverride: [key.jwk],
        fetchImpl: restFetch
      });
      expect(userRes.status).toBe(403);
      expect(userRes.body.code).toBe('NOT_ADMIN');
    });

    it('bootstrap-admin CLI defaults target the La3ib project + named DB and generates compliant audit logs for BFq94lRunNfqAJHgbbBqAVU3WmJ2', () => {
      const opts = parseArgs([
        '--action',
        'grant',
        '--uid',
        TARGET_ADMIN_UID,
        '--email',
        TARGET_ADMIN_EMAIL
      ]);
      expect(opts.execute).toBe(false); // Safe dry-run by default
      expect(opts.projectId).toBe(DEFAULT_FIREBASE_PROJECT_ID);
      expect(opts.databaseId).toBe(DEFAULT_FIRESTORE_DATABASE_ID);
      expect(opts.uid).toBe(TARGET_ADMIN_UID);
      expect(opts.email).toBe(TARGET_ADMIN_EMAIL);

      const log = buildBootstrapAdminAuditLog({
        logId: `admin-grant-${TARGET_ADMIN_UID}-1`,
        action: 'grant_admin',
        actorUid: 'owner-bootstrap-cli',
        targetUid: TARGET_ADMIN_UID,
        targetEmail: TARGET_ADMIN_EMAIL,
        wasActive: false,
        nowIso: '2026-12-04T00:00:00.000Z'
      });
      expect(log.action).toBe('grant_admin');
      expect(log.targetType).toBe('admin');
      expect(log.targetId).toBe(TARGET_ADMIN_UID);
    });

    it('accepts manually provisioned /admins/{uid} without redundant uid field while strictly rejecting mismatched uid', async () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const authUser = {
          uid: TARGET_ADMIN_UID,
          email: TARGET_ADMIN_EMAIL,
          emailVerified: true,
          displayName: 'Khalid Alami',
          photoURL: null
        };

        // 1. Manually created /admins/{uid} doc in Firebase Console (omits redundant `uid` field)
        mockStore.set(`admins/${TARGET_ADMIN_UID}`, {
          role: 'admin',
          active: true,
          revokedAt: null
        });
        expect(await checkIsAdminInFirestore(authUser)).toBe(true);

        // 2. Mismatched `uid` field MUST still be rejected
        mockStore.set(`admins/${TARGET_ADMIN_UID}`, {
          uid: 'different_user_uid',
          role: 'admin',
          active: true,
          revokedAt: null
        });
        expect(await checkIsAdminInFirestore(authUser)).toBe(false);

        // 3. Server REST verification mirrors the exact same behavior
        const key = await createTestRsaKey('kid-admin-omit-uid');
        const adminToken = await signTestFirebaseToken(key, {
          sub: TARGET_ADMIN_UID,
          user_id: TARGET_ADMIN_UID,
          email: TARGET_ADMIN_EMAIL,
          email_verified: true
        });
        const restFetchOmitUid: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('/accountLifecycle/')) return new Response('{}', { status: 404 });
          if (url.includes(`/admins/${TARGET_ADMIN_UID}`)) {
            return new Response(
              JSON.stringify({
                fields: encodeFirestoreFields({
                  role: 'admin',
                  active: true,
                  revokedAt: ''
                })
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response('{}', { status: 404 });
        }) as any;

        const okRes = await executeAdminAction({
          action: 'verify-admin',
          authHeader: `Bearer ${adminToken}`,
          body: {},
          jwksOverride: [key.jwk],
          fetchImpl: restFetchOmitUid
        });
        expect(okRes.status).toBe(200);
        expect(okRes.body.authorized).toBe(true);
      } finally {
        consoleWarnSpy.mockRestore();
      }
    });
  });

  describe('All 5 Upload Workflows & 403 Lifecycle/Moderation Rules-Drift Resilience', () => {
    const VALID_PDF_BYTES = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');

    it('succeeds across avatar, banner, support, booking, and venue uploads even if /accountLifecycle and /userModeration return 403 (with active /users/{uid} fallback)', async () => {
      const key = await createTestRsaKey('kid-all-5-uploads');
      const { db: d1 } = createFakeD1();
      const adapter = createCloudflareD1StorageAdapter(d1);

      const playerUid = 'player_all_uploads_1';
      const playerToken = await signTestFirebaseToken(key, {
        sub: playerUid,
        user_id: playerUid,
        email: 'player@la3ibkw.com',
        email_verified: true
      });
      const adminToken = await signTestFirebaseToken(key, {
        sub: TARGET_ADMIN_UID,
        user_id: TARGET_ADMIN_UID,
        email: TARGET_ADMIN_EMAIL,
        email_verified: true
      });

      // Simulate live Firestore rules where /accountLifecycle and /userModeration are not yet deployed (403)
      // while /users/{uid} and /admins/{uid} are readable.
      const driftFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/accountLifecycle/') || url.includes('/userModeration/')) {
          return new Response(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED' } }), { status: 403 });
        }
        if (url.includes(`/users/${playerUid}`)) {
          return new Response(
            JSON.stringify({
              fields: encodeFirestoreFields({
                uid: playerUid,
                isBanned: false,
                canOrganize: true
              })
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes(`/users/${TARGET_ADMIN_UID}`)) {
          return new Response(
            JSON.stringify({
              fields: encodeFirestoreFields({
                uid: TARGET_ADMIN_UID,
                isBanned: false,
                canOrganize: true
              })
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes(`/admins/${TARGET_ADMIN_UID}`)) {
          return new Response(
            JSON.stringify({
              fields: encodeFirestoreFields({
                role: 'admin',
                active: true
              })
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 404 });
      }) as any;

      // 1. Avatar upload
      const avatarRes = await handleStorageUpload({
        authHeader: `Bearer ${playerToken}`,
        category: 'avatar',
        targetId: playerUid,
        fileName: 'pfp.jpg',
        contentType: 'image/jpeg',
        bytes: VALID_JPEG_BYTES,
        storageAdapter: adapter,
        jwksOverride: [key.jwk],
        fetchImpl: driftFetch
      });
      expect(avatarRes.status).toBe(200);
      expect(avatarRes.body.downloadUrl).toMatch(new RegExp(`^/api/storage/public/users/${playerUid}/`));

      // 2. Banner upload
      const bannerRes = await handleStorageUpload({
        authHeader: `Bearer ${playerToken}`,
        category: 'banner',
        targetId: playerUid,
        fileName: 'banner.png',
        contentType: 'image/png',
        bytes: VALID_PNG_BYTES,
        storageAdapter: adapter,
        jwksOverride: [key.jwk],
        fetchImpl: driftFetch
      });
      expect(bannerRes.status).toBe(200);
      expect(bannerRes.body.downloadUrl).toMatch(new RegExp(`^/api/storage/public/users/${playerUid}/`));

      // 3. Support attachment upload + authenticated private download
      const supportRes = await handleStorageUpload({
        authHeader: `Bearer ${playerToken}`,
        category: 'support',
        targetId: playerUid,
        fileName: 'bug.png',
        contentType: 'image/png',
        bytes: VALID_PNG_BYTES,
        storageAdapter: adapter,
        jwksOverride: [key.jwk],
        fetchImpl: driftFetch
      });
      expect(supportRes.status).toBe(200);
      expect(supportRes.body.downloadUrl).toBeUndefined();
      const supportDl = await handleStorageDownload({
        authHeader: `Bearer ${playerToken}`,
        storagePath: supportRes.body.storagePath,
        storageAdapter: adapter,
        jwksOverride: [key.jwk],
        fetchImpl: driftFetch
      });
      expect(supportDl.status).toBe(200);

      // 4. Booking confirmation upload (PDF) + authenticated private download
      const bookingRes = await handleStorageUpload({
        authHeader: `Bearer ${playerToken}`,
        category: 'booking',
        targetId: playerUid,
        fileName: 'receipt.pdf',
        contentType: 'application/pdf',
        bytes: VALID_PDF_BYTES,
        storageAdapter: adapter,
        jwksOverride: [key.jwk],
        fetchImpl: driftFetch
      });
      expect(bookingRes.status).toBe(200);
      expect(bookingRes.body.storagePath).toMatch(new RegExp(`^bookings/${playerUid}/booking_`));
      const bookingDl = await handleStorageDownload({
        authHeader: `Bearer ${playerToken}`,
        storagePath: bookingRes.body.storagePath,
        storageAdapter: adapter,
        jwksOverride: [key.jwk],
        fetchImpl: driftFetch
      });
      expect(bookingDl.status).toBe(200);

      // 5. Venue photo upload (admin only)
      const venueDeniedRes = await handleStorageUpload({
        authHeader: `Bearer ${playerToken}`,
        category: 'venue',
        targetId: 'venue-kuwait-1',
        fileName: 'court.jpg',
        contentType: 'image/jpeg',
        bytes: VALID_JPEG_BYTES,
        storageAdapter: adapter,
        jwksOverride: [key.jwk],
        fetchImpl: driftFetch
      });
      expect(venueDeniedRes.status).toBe(403);

      const venueAdminRes = await handleStorageUpload({
        authHeader: `Bearer ${adminToken}`,
        category: 'venue',
        targetId: 'venue-kuwait-1',
        fileName: 'court.jpg',
        contentType: 'image/jpeg',
        bytes: VALID_JPEG_BYTES,
        storageAdapter: adapter,
        jwksOverride: [key.jwk],
        fetchImpl: driftFetch
      });
      expect(venueAdminRes.status).toBe(200);
      expect(venueAdminRes.body.downloadUrl).toMatch(/^\/api\/storage\/public\/venues\/venue-kuwait-1\//);
    });

    it('still blocks banned users and fails closed when /users/{uid} cannot be verified during 403 fallback', async () => {
      const key = await createTestRsaKey('kid-fallback-security');
      const { db: d1 } = createFakeD1();
      const adapter = createCloudflareD1StorageAdapter(d1);

      const bannedUid = 'banned_legacy_user';
      const bannedToken = await signTestFirebaseToken(key, {
        sub: bannedUid,
        user_id: bannedUid,
        email: 'banned@la3ibkw.com',
        email_verified: true
      });
      const missingUserToken = await signTestFirebaseToken(key, {
        sub: 'deleted_or_missing_user',
        user_id: 'deleted_or_missing_user',
        email: 'missing@la3ibkw.com',
        email_verified: true
      });

      const restFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/accountLifecycle/') || url.includes('/userModeration/')) {
          return new Response('{}', { status: 403 });
        }
        if (url.includes(`/users/${bannedUid}`)) {
          return new Response(
            JSON.stringify({
              fields: encodeFirestoreFields({
                uid: bannedUid,
                isBanned: true,
                canOrganize: false
              })
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 404 });
      }) as any;

      const bannedRes = await handleStorageUpload({
        authHeader: `Bearer ${bannedToken}`,
        category: 'avatar',
        targetId: bannedUid,
        fileName: 'pfp.jpg',
        contentType: 'image/jpeg',
        bytes: VALID_JPEG_BYTES,
        storageAdapter: adapter,
        jwksOverride: [key.jwk],
        fetchImpl: restFetch
      });
      expect(bannedRes.status).toBe(403);
      expect(bannedRes.body.code).toBe('USER_BANNED');

      const missingRes = await handleStorageUpload({
        authHeader: `Bearer ${missingUserToken}`,
        category: 'avatar',
        targetId: 'deleted_or_missing_user',
        fileName: 'pfp.jpg',
        contentType: 'image/jpeg',
        bytes: VALID_JPEG_BYTES,
        storageAdapter: adapter,
        jwksOverride: [key.jwk],
        fetchImpl: restFetch
      });
      expect(missingRes.status).toBe(503);
      expect(missingRes.body.code).toBe('LIFECYCLE_CHECK_UNAVAILABLE');
    });

    it('creates Firestore-rules-compliant new user profiles (no data: avatar, no public showPhone) and omits bookingConfirmationUrl from new games', async () => {
      const uid = 'brand_new_player_1';
      mockAuthState.currentUser = {
        uid,
        email: 'newplayer@la3ibkw.com',
        emailVerified: true,
        displayName: 'New Player',
        photoURL: null,
        getIdToken: vi.fn(async () => 'mock-token')
      };

      await createOrFetchUserProfile(mockAuthState.currentUser as any);
      const savedUser = mockStore.get(`users/${uid}`);
      expect(savedUser).toBeDefined();
      expect(savedUser?.avatar).toBe('');
      expect(savedUser?.privacy).toEqual({
        showAge: true,
        allowDirectInvites: true
      });
      expect(savedUser?.privacy?.showPhone).toBeUndefined();

      // Verify createGameInFirestore persists bookingStoragePath without bookingConfirmationUrl
      _setTestAuthInstance(mockAuthState as any);
      const futureDate = '2099-12-20';
      const testGameId = 'game-booking-path-check-1';
      await createGameInFirestore(
        {
          id: testGameId,
          title: 'Evening Padel',
          sport: 'Padel',
          skillLevel: 'Intermediate',
          date: futureDate,
          startTime: '19:00',
          endTime: '20:30',
          courtName: 'Padel In Salmiya',
          area: 'Salmiya',
          address: 'Salmiya Block 4',
          latitude: 29.334,
          longitude: 48.076,
          coordinates: { lat: 29.334, lng: 48.076 },
          locationLabel: 'Salmiya, Kuwait',
          isIndoor: true,
          maxPlayers: 4,
          totalCourtCostKWD: 16,
          pricePerPlayerKWD: 4,
          bookingStoragePath: `bookings/${uid}/booking_123456_abcd.pdf`,
          bookingConfirmationUrl: 'blob:http://localhost:3000/fake'
        } as any,
        mockAuthState.currentUser as any,
        savedUser as any
      );
      const gameKey = Array.from(mockStore.keys()).find((k) => k.startsWith('games/'));
      const savedGame = gameKey ? mockStore.get(gameKey) : undefined;
      expect(savedGame).toBeDefined();
      expect(savedGame?.bookingStoragePath).toBe(`bookings/${uid}/booking_123456_abcd.pdf`);
      expect('bookingConfirmationUrl' in (savedGame || {})).toBe(false);
    });

    it('uploadUserBanner, removeUserBanner, uploadSupportAttachment, uploadBookingConfirmation, and uploadVenuePhoto all route through D1 broker cleanly', async () => {
      const uid = TARGET_ADMIN_UID;
      mockAuthState.currentUser = {
        uid,
        email: TARGET_ADMIN_EMAIL,
        emailVerified: true,
        displayName: 'Khalid Alami',
        photoURL: null,
        getIdToken: vi.fn(async () => 'mock-admin-token')
      };
      _setTestAuthInstance(mockAuthState as any);
      mockStore.set(`admins/${uid}`, { role: 'admin', active: true });
      mockStore.set(`users/${uid}`, { uid, name: 'Khalid Alami', bannerUrl: '' });

      const uploadedCategories: string[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers || {});
        if (url === '/api/storage/upload') {
          const cat = headers.get('X-Storage-Category') || '';
          const targetId = headers.get('X-Storage-Target-Id') || '';
          uploadedCategories.push(cat);
          const pathByCat: Record<string, { storagePath: string; downloadUrl?: string }> = {
            banner: {
              storagePath: `users/${targetId}/banner_1_aa.jpg`,
              downloadUrl: `/api/storage/public/users/${targetId}/banner_1_aa.jpg`
            },
            venue: {
              storagePath: `venues/${targetId}/venue_1_bb.jpg`,
              downloadUrl: `/api/storage/public/venues/${targetId}/venue_1_bb.jpg`
            },
            support: {
              storagePath: `supportAttachments/${targetId}/support_1_cc.png`
            },
            booking: {
              storagePath: `bookings/${targetId}/booking_1_dd.pdf`
            }
          };
          const out = pathByCat[cat];
          return new Response(JSON.stringify({ success: true, ...out }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url === '/api/storage/delete') {
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response('{}', { status: 404 });
      });

      const imgFile = new File([VALID_JPEG_BYTES], 'photo.jpg', { type: 'image/jpeg' });
      const pdfFile = new File([new TextEncoder().encode('%PDF-1.4\n')], 'booking.pdf', {
        type: 'application/pdf'
      });

      const bannerUrl = await uploadUserBanner(imgFile, uid);
      expect(bannerUrl).toBe(`/api/storage/public/users/${uid}/banner_1_aa.jpg`);
      expect(mockStore.get(`users/${uid}`)?.bannerUrl).toBe(bannerUrl);

      await removeUserBanner(uid);
      expect(mockStore.get(`users/${uid}`)?.bannerUrl).toBe('');

      const venueUrl = await uploadVenuePhoto(imgFile, 'venue-1');
      expect(venueUrl).toBe('/api/storage/public/venues/venue-1/venue_1_bb.jpg');

      const supportAtt = await uploadSupportAttachment(uid, imgFile);
      expect(supportAtt.url).toBe(
        `/api/storage/download?path=${encodeURIComponent(`supportAttachments/${uid}/support_1_cc.png`)}`
      );

      const bookingRes = await uploadBookingConfirmation(pdfFile, uid);
      expect(bookingRes.storagePath).toBe(`bookings/${uid}/booking_1_dd.pdf`);
      expect(bookingRes.downloadUrl).toBeUndefined();

      expect(uploadedCategories).toEqual(['banner', 'venue', 'support', 'booking']);
    });
  });
});
