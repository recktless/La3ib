/**
 * Task 3 (SEC-06, SEC-07, SEC-11, SEC-19) — Backend Authentication, Authorization,
 * Admin Operations & CORS Security Test Suite
 *
 * Uses REAL Web Crypto RSA-2048 ephemeral keypairs to mint and cryptographically verify
 * RS256 Firebase ID JWTs against `src/lib/serverAuth.ts`, `src/lib/serverCors.ts`,
 * `src/lib/adminOperations.ts`, and Cloudflare Pages Function handlers.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import {
  verifyFirebaseIdToken,
  clearJwksCacheForTests,
  requireAuthorizedAdmin,
  requireActiveUser,
  verifyLiveAccountStatus,
  type JwkKey
} from '../src/lib/serverAuth';
import {
  buildCorsHeaders,
  handleCorsPreflight,
  evaluateOrigin,
  readBoundedJsonBody
} from '../src/lib/serverCors';
import { executeAdminAction } from '../src/lib/adminOperations';
import { onRequestPost as adminFunctionPost } from '../functions/api/admin/[[path]]';
import { onRequestPost as supportNotifyPost } from '../functions/api/support/notify';
import { onRequestPost as extractBookingPost } from '../functions/api/extract-booking';

const PROJECT_ID = 'influential-odyssey-hggh3';
const DATABASE_ID = 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d';
const API_KEY = 'AIzaSyTestKeyForUnitVerificationOnly';

const ADMIN_UID = 'uid-admin-verified-1';
const ADMIN_2_UID = 'uid-admin-verified-2';
const REGULAR_UID = 'uid-player-regular-1';
const TARGET_UID = 'uid-player-target-1';
const BANNED_UID = 'uid-player-banned-1';
const DELETED_UID = 'uid-player-deleted-1';
const RESTRICTED_HOST_UID = 'uid-player-nohost-1';

interface TestKeyMaterial {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JwkKey;
}

let primaryKey: TestKeyMaterial;
let rotatedKey: TestKeyMaterial;
let attackerKey: TestKeyMaterial;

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
  return {
    kid,
    privateKey: pair.privateKey,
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

async function mintJwt(
  key: TestKeyMaterial,
  payloadOverrides: Record<string, any> = {},
  headerOverrides: Record<string, any> = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const uid = payloadOverrides.sub ?? payloadOverrides.user_id ?? REGULAR_UID;
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    kid: key.kid,
    ...headerOverrides
  };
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
    ...payloadOverrides
  };
  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}`;
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key.privateKey,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sig))}`;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

function fsStr(v: string) {
  return { stringValue: v };
}
function fsBool(v: boolean) {
  return { booleanValue: v };
}

interface MockWorldState {
  jwks: JwkKey[];
  jwksOnSecondFetch?: JwkKey[];
  jwksFetchCount: number;
  authAccounts: Record<string, { disabled?: boolean; validSince?: string; emailVerified?: boolean }>;
  admins: Record<string, Record<string, any>>;
  users: Record<string, Record<string, any>>;
  usernames: Record<string, Record<string, any>>;
  moderation: Record<string, Record<string, any>>;
  lifecycle: Record<string, Record<string, any>>;
  supportTickets: Record<string, Record<string, any>>;
  writes: Array<{ method: string; path: string; body?: any }>;
}

function createMockWorld(): MockWorldState {
  return {
    jwks: [primaryKey.publicJwk],
    jwksFetchCount: 0,
    authAccounts: {
      [ADMIN_UID]: { disabled: false, validSince: '1000', emailVerified: true },
      [ADMIN_2_UID]: { disabled: false, validSince: '1000', emailVerified: true },
      [REGULAR_UID]: { disabled: false, validSince: '1000', emailVerified: true },
      [TARGET_UID]: { disabled: false, validSince: '1000', emailVerified: true },
      [BANNED_UID]: { disabled: false, validSince: '1000', emailVerified: true },
      [DELETED_UID]: { disabled: false, validSince: '1000', emailVerified: true },
      [RESTRICTED_HOST_UID]: { disabled: false, validSince: '1000', emailVerified: true }
    },
    admins: {
      [ADMIN_UID]: {
        uid: fsStr(ADMIN_UID),
        role: fsStr('admin'),
        active: fsBool(true),
        revokedAt: { nullValue: null }
      },
      [ADMIN_2_UID]: {
        uid: fsStr(ADMIN_2_UID),
        role: fsStr('admin'),
        active: fsBool(true),
        revokedAt: { nullValue: null }
      }
    },
    users: {
      [TARGET_UID]: {
        uid: fsStr(TARGET_UID),
        username: fsStr('target_athlete'),
        name: fsStr('Target Athlete')
      }
    },
    usernames: {
      target_athlete: {
        uid: fsStr(TARGET_UID),
        username: fsStr('target_athlete')
      }
    },
    moderation: {
      [BANNED_UID]: {
        userId: fsStr(BANNED_UID),
        isBanned: fsBool(true),
        isSuspended: fsBool(true),
        canOrganize: fsBool(false)
      },
      [RESTRICTED_HOST_UID]: {
        userId: fsStr(RESTRICTED_HOST_UID),
        isBanned: fsBool(false),
        isSuspended: fsBool(false),
        canOrganize: fsBool(false)
      }
    },
    lifecycle: {
      [DELETED_UID]: {
        uid: fsStr(DELETED_UID),
        state: fsStr('deleted_by_admin')
      }
    },
    supportTickets: {
      'ticket-owned-by-regular': {
        userId: fsStr(REGULAR_UID),
        subject: fsStr('Booking question')
      }
    },
    writes: []
  };
}

function installWorldFetchMock(world: MockWorldState) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();

    // 1. Firebase JWKS endpoint
    if (url.includes('securetoken@system.gserviceaccount.com') && url.includes('/jwk/')) {
      world.jwksFetchCount++;
      const keys =
        world.jwksFetchCount >= 2 && world.jwksOnSecondFetch ? world.jwksOnSecondFetch : world.jwks;
      return jsonResponse({ keys }, 200, { 'cache-control': 'public, max-age=3600' });
    }

    // 2. Identity Toolkit accounts:lookup
    if (url.includes('identitytoolkit.googleapis.com/v1/accounts:lookup')) {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const token = String(body.idToken || '');
      const parts = token.split('.');
      let sub = '';
      try {
        const decoded = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
        sub = decoded.sub;
      } catch {}
      const acct = world.authAccounts[sub];
      if (!acct) {
        return jsonResponse({ error: { message: 'USER_NOT_FOUND' } }, 400);
      }
      return jsonResponse({
        users: [
          {
            localId: sub,
            disabled: Boolean(acct.disabled),
            validSince: acct.validSince || '1000',
            emailVerified: acct.emailVerified !== false
          }
        ]
      });
    }

    // 3. Firestore REST API on named database
    const dbPrefix = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/`;
    if (url.startsWith(dbPrefix)) {
      const relPath = url.slice(dbPrefix.length).split('?')[0];
      const segments = relPath.split('/').map(decodeURIComponent);
      const collection = segments[0];
      const docId = segments[1];

      if (method === 'GET') {
        const mapByCollection: Record<string, Record<string, Record<string, any>>> = {
          admins: world.admins,
          users: world.users,
          usernames: world.usernames,
          userModeration: world.moderation,
          accountLifecycle: world.lifecycle,
          supportTickets: world.supportTickets
        };
        const record = mapByCollection[collection]?.[docId];
        if (!record) return jsonResponse({ error: { code: 404, message: 'NOT_FOUND' } }, 404);
        return jsonResponse({ name: `${dbPrefix}${relPath}`, fields: record }, 200);
      }

      if (method === 'PATCH' || method === 'POST') {
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        world.writes.push({ method, path: relPath, body: parsedBody });
        if (collection === 'accountLifecycle' && docId && parsedBody?.fields) {
          world.lifecycle[docId] = parsedBody.fields;
        }
        return jsonResponse({ name: `${dbPrefix}${relPath}`, fields: parsedBody?.fields || {} }, 200);
      }

      if (method === 'DELETE') {
        world.writes.push({ method, path: relPath });
        if (collection === 'users' && segments.length === 2) delete world.users[docId];
        if (collection === 'usernames' && segments.length === 2) delete world.usernames[docId];
        return jsonResponse({}, 200);
      }
    }

    return jsonResponse({ error: `Unexpected fetch URL in test: ${url}` }, 500);
  });
}

describe('SEC-06 & SEC-07: RS256 Firebase ID Token Verification & Live Session Checks', () => {
  let world: MockWorldState;

  beforeAll(async () => {
    primaryKey = await generateRsaKeyMaterial('kid-primary-1');
    rotatedKey = await generateRsaKeyMaterial('kid-rotated-2');
    attackerKey = await generateRsaKeyMaterial('kid-primary-1'); // same kid, DIFFERENT private key!
  });

  beforeEach(() => {
    clearJwksCacheForTests();
    world = createMockWorld();
    installWorldFetchMock(world);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('verifies a genuinely signed RS256 Firebase ID token', async () => {
    const token = await mintJwt(primaryKey, { sub: REGULAR_UID, user_id: REGULAR_UID });
    const res = await verifyFirebaseIdToken(token, { projectId: PROJECT_ID });
    expect(res.valid).toBe(true);
    expect(res.user?.uid).toBe(REGULAR_UID);
    expect(res.user?.emailVerified).toBe(true);
  });

  it('strictly fails closed on forged RSA signature with matching kid (ZERO fallback)', async () => {
    const forgedToken = await mintJwt(attackerKey, { sub: ADMIN_UID, user_id: ADMIN_UID });
    const res = await verifyFirebaseIdToken(forgedToken, { projectId: PROJECT_ID });
    expect(res.valid).toBe(false);
    expect(res.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects tampered payload even when original signature is attached', async () => {
    const valid = await mintJwt(primaryKey, { sub: REGULAR_UID, user_id: REGULAR_UID });
    const [h, , s] = valid.split('.');
    const now = Math.floor(Date.now() / 1000);
    const tamperedPayload = base64UrlEncodeJson({
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      aud: PROJECT_ID,
      auth_time: now - 10,
      user_id: ADMIN_UID,
      sub: ADMIN_UID,
      iat: now - 5,
      exp: now + 3600,
      email_verified: true
    });
    const res = await verifyFirebaseIdToken(`${h}.${tamperedPayload}.${s}`, { projectId: PROJECT_ID });
    expect(res.valid).toBe(false);
    expect(res.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects alg=none and alg=HS256 tokens', async () => {
    const noneToken = await mintJwt(primaryKey, {}, { alg: 'none' });
    const hsToken = await mintJwt(primaryKey, {}, { alg: 'HS256' });
    expect((await verifyFirebaseIdToken(noneToken, { projectId: PROJECT_ID })).valid).toBe(false);
    expect((await verifyFirebaseIdToken(hsToken, { projectId: PROJECT_ID })).valid).toBe(false);
  });

  it('rejects expired exp, future iat, future auth_time, wrong aud, wrong iss, and mismatched sub/user_id', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      await mintJwt(primaryKey, { exp: now - 120 }),
      await mintJwt(primaryKey, { iat: now + 600 }),
      await mintJwt(primaryKey, { auth_time: now + 600 }),
      await mintJwt(primaryKey, { aud: 'other-project-id' }),
      await mintJwt(primaryKey, { iss: 'https://securetoken.google.com/other-project-id' }),
      await mintJwt(primaryKey, { sub: REGULAR_UID, user_id: ADMIN_UID })
    ];
    for (const bad of cases) {
      const res = await verifyFirebaseIdToken(bad, { projectId: PROJECT_ID });
      expect(res.valid).toBe(false);
    }
  });

  it('refreshes JWKS once on unknown kid to support key rotation, and rejects permanently unknown kids', async () => {
    world.jwksOnSecondFetch = [primaryKey.publicJwk, rotatedKey.publicJwk];
    const t1 = await mintJwt(primaryKey);
    expect((await verifyFirebaseIdToken(t1, { projectId: PROJECT_ID })).valid).toBe(true);
    expect(world.jwksFetchCount).toBe(1);

    const t2 = await mintJwt(rotatedKey, { sub: REGULAR_UID, user_id: REGULAR_UID });
    const rotatedRes = await verifyFirebaseIdToken(t2, { projectId: PROJECT_ID });
    expect(rotatedRes.valid).toBe(true);
    expect(rotatedRes.user?.uid).toBe(REGULAR_UID);
    expect(world.jwksFetchCount).toBe(2);

    const unknownKey = await generateRsaKeyMaterial('kid-never-published');
    const t3 = await mintJwt(unknownKey);
    const unknownRes = await verifyFirebaseIdToken(t3, { projectId: PROJECT_ID });
    expect(unknownRes.valid).toBe(false);
    expect(unknownRes.code).toBe('UNKNOWN_KEY_ID');
  });

  it('rejects disabled Firebase Auth accounts and revoked sessions (iat < validSince)', async () => {
    const now = Math.floor(Date.now() / 1000);
    world.authAccounts[REGULAR_UID] = { disabled: true, validSince: '1000' };
    const tokenDisabled = await mintJwt(primaryKey, { sub: REGULAR_UID, user_id: REGULAR_UID, iat: now });
    const disabledCheck = await verifyLiveAccountStatus(tokenDisabled, REGULAR_UID, now, {
      firebaseApiKey: API_KEY
    });
    expect(disabledCheck.ok).toBe(false);
    if (!disabledCheck.ok) expect(disabledCheck.code).toBe('ACCOUNT_DISABLED');

    world.authAccounts[REGULAR_UID] = { disabled: false, validSince: String(now + 120) };
    const revokedCheck = await verifyLiveAccountStatus(tokenDisabled, REGULAR_UID, now, {
      firebaseApiKey: API_KEY
    });
    expect(revokedCheck.ok).toBe(false);
    if (!revokedCheck.ok) expect(revokedCheck.code).toBe('SESSION_REVOKED');
  });
});

describe('SEC-06 & SEC-07: Authoritative /admins/{uid} RBAC, Coming Soon Isolation & Admin Actions', () => {
  let world: MockWorldState;
  const authOptions = {
    projectId: PROJECT_ID,
    databaseId: DATABASE_ID,
    firebaseApiKey: API_KEY,
    checkLiveAccountStatus: true
  };
  const edgeEnv = {
    FIREBASE_PROJECT_ID: PROJECT_ID,
    FIRESTORE_DATABASE_ID: DATABASE_ID,
    FIREBASE_API_KEY: API_KEY,
    NODE_ENV: 'production'
  };

  beforeEach(() => {
    clearJwksCacheForTests();
    world = createMockWorld();
    installWorldFetchMock(world);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects Coming Soon bypass cookie/header with 401 on /api/admin/* (zero admin privilege from bypass)', async () => {
    const req = new Request('https://la3ibkw.com/api/admin/delete-player', {
      method: 'POST',
      headers: {
        Origin: 'https://la3ibkw.com',
        'Content-Type': 'application/json',
        Cookie: 'la3ib_admin_session=forged-or-real-coming-soon-bypass-token',
        'x-bypass-token': '4709'
      },
      body: JSON.stringify({ targetUid: TARGET_UID })
    });

    const res = await adminFunctionPost({
      request: req,
      env: edgeEnv,
      params: { path: ['delete-player'] },
      functionPath: '/api/admin/delete-player',
      waitUntil: () => {},
      next: async () => new Response(),
      data: {}
    });
    expect(res.status).toBe(401);
  });

  it('rejects hardcoded owner email if no active /admins/{uid} document exists', async () => {
    const token = await mintJwt(primaryKey, {
      sub: 'uid-owner-without-registry-doc',
      user_id: 'uid-owner-without-registry-doc',
      email: 'Khalidalami5555@gmail.com',
      email_verified: true
    });
    world.authAccounts['uid-owner-without-registry-doc'] = { disabled: false, validSince: '1000' };

    const authResult = await requireAuthorizedAdmin(`Bearer ${token}`, authOptions);
    expect(authResult.ok).toBe(false);
    if (!authResult.ok) expect(authResult.statusCode).toBe(403);
  });

  it('rejects admin whose email_verified is false or whose /admins/{uid} record is inactive/revoked', async () => {
    world.authAccounts[ADMIN_UID].emailVerified = false;
    const unverifiedToken = await mintJwt(primaryKey, {
      sub: ADMIN_UID,
      user_id: ADMIN_UID,
      email_verified: false
    });
    const resUnverified = await requireAuthorizedAdmin(`Bearer ${unverifiedToken}`, authOptions);
    expect(resUnverified.ok).toBe(false);
    if (!resUnverified.ok) expect(resUnverified.statusCode).toBe(403);

    world.authAccounts[ADMIN_UID].emailVerified = true;
    world.admins[ADMIN_UID] = {
      uid: fsStr(ADMIN_UID),
      role: fsStr('admin'),
      active: fsBool(false),
      revokedAt: fsStr(new Date().toISOString())
    };
    const verifiedToken = await mintJwt(primaryKey, {
      sub: ADMIN_UID,
      user_id: ADMIN_UID,
      email_verified: true
    });
    const resRevoked = await requireAuthorizedAdmin(`Bearer ${verifiedToken}`, authOptions);
    expect(resRevoked.ok).toBe(false);
    if (!resRevoked.ok) expect(resRevoked.statusCode).toBe(403);
  });

  it('rejects spoofed privileged payload fields (adminUid, moderatorId, isAdmin, role, bypassToken)', async () => {
    const adminToken = await mintJwt(primaryKey, { sub: ADMIN_UID, user_id: ADMIN_UID });
    const result = await executeAdminAction({
      action: 'delete-player',
      authHeader: `Bearer ${adminToken}`,
      body: { targetUserId: TARGET_UID, confirmation: 'DELETE', adminUid: 'spoofed-uid', isAdmin: true },
      ...authOptions
    });
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/forbidden|spoofed|privileged|invalid/i);
  });

  it('prevents an admin from deleting self or deleting another active administrator', async () => {
    const adminToken = await mintJwt(primaryKey, { sub: ADMIN_UID, user_id: ADMIN_UID });

    const selfDel = await executeAdminAction({
      action: 'delete-player',
      authHeader: `Bearer ${adminToken}`,
      body: { targetUserId: ADMIN_UID, confirmation: 'DELETE' },
      ...authOptions
    });
    expect(selfDel.status).toBe(400);

    const peerDel = await executeAdminAction({
      action: 'delete-player',
      authHeader: `Bearer ${adminToken}`,
      body: { targetUserId: ADMIN_2_UID, confirmation: 'DELETE' },
      ...authOptions
    });
    expect(peerDel.status).toBe(403);
  });

  it('executes delete-player with tombstone, Firestore cleanup, verified-ownership username release, and audit log', async () => {
    const adminToken = await mintJwt(primaryKey, { sub: ADMIN_UID, user_id: ADMIN_UID });
    const result = await executeAdminAction({
      action: 'delete-player',
      authHeader: `Bearer ${adminToken}`,
      body: { targetUserId: TARGET_UID, confirmation: 'DELETE', reason: 'Confirmed abuse' },
      ...authOptions
    });
    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(result.body.lifecycleState).toBe('deleted_by_admin');
    expect(result.body.authCleanupStatus).toBe('manual_required');

    expect(world.writes.some(w => w.method === 'PATCH' && w.path === `accountLifecycle/${TARGET_UID}`)).toBe(true);
    expect(world.writes.some(w => w.method === 'DELETE' && w.path === `users/${TARGET_UID}`)).toBe(true);
    expect(
      world.writes.some(w => w.method === 'DELETE' && w.path === `users/${TARGET_UID}/private/account`)
    ).toBe(true);
    expect(world.writes.some(w => w.method === 'DELETE' && w.path === 'usernames/target_athlete')).toBe(true);
    expect(
      world.writes.some(
        w => (w.method === 'POST' || w.method === 'PATCH') && w.path.startsWith('moderationLogs')
      )
    ).toBe(true);
  });

  it('does NOT release /usernames/{norm} during delete-player if owned by another user', async () => {
    world.usernames.target_athlete = {
      uid: fsStr(REGULAR_UID),
      username: fsStr('target_athlete')
    };
    const adminToken = await mintJwt(primaryKey, { sub: ADMIN_UID, user_id: ADMIN_UID });
    const result = await executeAdminAction({
      action: 'delete-player',
      authHeader: `Bearer ${adminToken}`,
      body: { targetUserId: TARGET_UID, confirmation: 'DELETE', reason: 'Cleanup' },
      ...authOptions
    });
    expect(result.status).toBe(200);
    expect(world.writes.some(w => w.method === 'DELETE' && w.path === 'usernames/target_athlete')).toBe(false);
  });

  it('executes ban-player and unban-player via authoritative /userModeration/{uid}, timestampValue expiry, conditional /users scrub, and /moderationLogs', async () => {
    const adminToken = await mintJwt(primaryKey, { sub: ADMIN_UID, user_id: ADMIN_UID });
    const futureIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const banRes = await executeAdminAction({
      action: 'ban-player',
      authHeader: `Bearer ${adminToken}`,
      body: {
        targetUserId: TARGET_UID,
        isPermanent: false,
        expiresAt: futureIso,
        reason: 'Confirmed unsportsmanlike conduct'
      },
      ...authOptions
    });

    expect(banRes.status).toBe(200);
    expect(banRes.body.success).toBe(true);
    expect(banRes.body.applied).toBe(true);

    const modWrite = world.writes.find(
      w => w.method === 'PATCH' && w.path === `userModeration/${TARGET_UID}`
    );
    expect(modWrite).toBeDefined();
    expect(modWrite?.body?.fields?.isBanned).toEqual({ booleanValue: true });
    expect(modWrite?.body?.fields?.canOrganize).toEqual({ booleanValue: false });
    expect(modWrite?.body?.fields?.banExpiresAtTs).toEqual({ timestampValue: futureIso });

    // Scrubs existing /users/{TARGET_UID}
    expect(world.writes.some(w => w.method === 'PATCH' && w.path === `users/${TARGET_UID}`)).toBe(true);
    // Appends audit log
    expect(world.writes.some(w => w.method === 'POST' && w.path === 'moderationLogs')).toBe(true);

    // Banning a UID whose /users/{uid} does NOT exist writes /userModeration without patching /users
    const missingRes = await executeAdminAction({
      action: 'ban-player',
      authHeader: `Bearer ${adminToken}`,
      body: {
        targetUserId: 'user-salem',
        isPermanent: true,
        reason: 'Pre-emptive moderation'
      },
      ...authOptions
    });
    expect(missingRes.status).toBe(200);
    expect(world.writes.some(w => w.method === 'PATCH' && w.path === 'userModeration/user-salem')).toBe(true);
    expect(world.writes.some(w => w.method === 'PATCH' && w.path === 'users/user-salem')).toBe(false);

    // Unban preserves independent hosting restriction
    world.moderation[TARGET_UID] = {
      isBanned: fsBool(true),
      canOrganize: fsBool(false),
      hostingRestrictedAt: fsStr('2026-11-01T00:00:00.000Z'),
      hostingRestrictionReason: fsStr('Host no-show')
    };
    const unbanRes = await executeAdminAction({
      action: 'unban-player',
      authHeader: `Bearer ${adminToken}`,
      body: { targetUserId: TARGET_UID, reason: 'Appeal accepted' },
      ...authOptions
    });
    expect(unbanRes.status).toBe(200);
    expect(unbanRes.body.applied).toBe(true);
    expect(unbanRes.body.canOrganize).toBe(false);
  });

  it('returns 404 for unknown admin actions', async () => {
    const adminToken = await mintJwt(primaryKey, { sub: ADMIN_UID, user_id: ADMIN_UID });
    const result = await executeAdminAction({
      action: 'bootstrap-everyone',
      authHeader: `Bearer ${adminToken}`,
      body: {},
      ...authOptions
    });
    expect(result.status).toBe(404);
  });
});

describe('SEC-07: Support Notify & Extract Booking Authorization + Strict CORS & Body Limits', () => {
  let world: MockWorldState;
  const prodEnv = {
    FIREBASE_PROJECT_ID: PROJECT_ID,
    FIRESTORE_DATABASE_ID: DATABASE_ID,
    FIREBASE_API_KEY: API_KEY,
    NODE_ENV: 'production'
  };

  beforeEach(() => {
    clearJwksCacheForTests();
    world = createMockWorld();
    installWorldFetchMock(world);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('enforces explicit origin allowlist in production and never reflects arbitrary Origin or wildcard with credentials', () => {
    expect(evaluateOrigin('https://la3ibkw.com', { env: prodEnv }).allowed).toBe(true);
    expect(evaluateOrigin('https://www.la3ibkw.com', { env: prodEnv }).allowed).toBe(true);
    expect(evaluateOrigin('https://evil.example', { env: prodEnv }).allowed).toBe(false);
    expect(evaluateOrigin('http://localhost:3000', { env: prodEnv }).allowed).toBe(false);

    expect(evaluateOrigin('http://localhost:3000', { env: { NODE_ENV: 'development' } }).allowed).toBe(true);

    const evilReq = new Request('https://la3ibkw.com/api/admin/delete-player', {
      method: 'POST',
      headers: { Origin: 'https://evil.example' }
    });
    const { headers: evilHeaders, originAllowed } = buildCorsHeaders(evilReq, {
      env: prodEnv,
      allowCredentials: true
    });
    expect(originAllowed).toBe(false);
    expect(evilHeaders.get('Access-Control-Allow-Origin')).toBeNull();
    expect(evilHeaders.get('Vary')).toBe('Origin');
    expect(evilHeaders.get('X-Content-Type-Options')).toBe('nosniff');

    const preflightEvil = handleCorsPreflight(
      new Request('https://la3ibkw.com/api/admin/delete-player', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' }
      }),
      { env: prodEnv }
    );
    expect(preflightEvil.status).toBe(403);
    expect(preflightEvil.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('enforces 64KB bounded JSON body limit with 413 Payload Too Large', async () => {
    const bigBody = JSON.stringify({ pad: 'A'.repeat(70 * 1024) });
    const req = new Request('https://la3ibkw.com/api/support/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bigBody
    });
    const parsed = await readBoundedJsonBody(req, 64 * 1024);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.status).toBe(413);
  });

  it('enforces Firestore ticket ownership and authoritative /admins/{uid} check on /api/support/notify', async () => {
    const ownerToken = await mintJwt(primaryKey, { sub: REGULAR_UID, user_id: REGULAR_UID });
    const outsiderToken = await mintJwt(primaryKey, { sub: TARGET_UID, user_id: TARGET_UID });
    const adminToken = await mintJwt(primaryKey, { sub: ADMIN_UID, user_id: ADMIN_UID });

    const callNotify = (token: string, body: Record<string, any>) =>
      supportNotifyPost({
        request: new Request('https://la3ibkw.com/api/support/notify', {
          method: 'POST',
          headers: {
            Origin: 'https://la3ibkw.com',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(body)
        }),
        env: prodEnv,
        params: {},
        functionPath: '/api/support/notify',
        waitUntil: () => {},
        next: async () => new Response(),
        data: {}
      });

    const ticketPayload = { id: 'ticket-owned-by-regular', ticketNumber: 'SUP-001', subject: 'Booking question' };

    // Outsider cannot notify for someone else's ticket
    expect((await callNotify(outsiderToken, { event: 'ticket_created', ticket: ticketPayload })).status).toBe(403);

    // Owner cannot send staff-only support_reply event
    expect((await callNotify(ownerToken, { event: 'support_reply', ticket: ticketPayload })).status).toBe(403);

    // Owner CAN send ticket_created for own ticket
    expect((await callNotify(ownerToken, { event: 'ticket_created', ticket: ticketPayload })).status).toBe(200);

    // Verified /admins/{uid} staff CAN send support_reply
    expect((await callNotify(adminToken, { event: 'support_reply', ticket: ticketPayload })).status).toBe(200);
  });

  it('rejects banned, deleted, and hosting-restricted users on /api/extract-booking and requireActiveUser', async () => {
    const bannedToken = await mintJwt(primaryKey, { sub: BANNED_UID, user_id: BANNED_UID });
    const deletedToken = await mintJwt(primaryKey, { sub: DELETED_UID, user_id: DELETED_UID });
    const restrictedToken = await mintJwt(primaryKey, {
      sub: RESTRICTED_HOST_UID,
      user_id: RESTRICTED_HOST_UID
    });

    const opts = { projectId: PROJECT_ID, databaseId: DATABASE_ID, firebaseApiKey: API_KEY };
    const bannedCheck = await requireActiveUser(`Bearer ${bannedToken}`, opts);
    expect(bannedCheck.ok).toBe(false);
    if (!bannedCheck.ok) expect(bannedCheck.statusCode).toBe(403);

    const deletedCheck = await requireActiveUser(`Bearer ${deletedToken}`, opts);
    expect(deletedCheck.ok).toBe(false);
    if (!deletedCheck.ok) expect(deletedCheck.statusCode).toBe(403);

    const restrictedRes = await extractBookingPost({
      request: new Request('https://la3ibkw.com/api/extract-booking', {
        method: 'POST',
        headers: {
          Origin: 'https://la3ibkw.com',
          Authorization: `Bearer ${restrictedToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ imageBase64: 'abc', mimeType: 'image/png' })
      }),
      env: prodEnv,
      params: {},
      functionPath: '/api/extract-booking',
      waitUntil: () => {},
      next: async () => new Response(),
      data: {}
    });
    expect(restrictedRes.status).toBe(403);
  });
});
