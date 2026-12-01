/**
 * Task 4 (SEC-03, SEC-04, SEC-08, SEC-12, SEC-15, SEC-16) — Automated Security Test Suite
 *
 * Verifies:
 * - SEC-03: Rating & social aggregate protection rules + schema integrity
 * - SEC-04: Authoritative participant subcollection migration planner & roster rules
 * - SEC-08: Legacy top-level collection lockdown rules
 * - SEC-12 & SEC-16: Payment transition helpers, leave-payment non-self-refund,
 *   and real RS256-signed backend `POST /api/admin/update-payment` authorization,
 *   lifecycle locking, audit logging, and anti-spoofing
 * - SEC-15: Support attachment/field validation, storage.rules hardening (zero hardcoded
 *   admin emails), and real RS256-signed `POST /api/support/notify` authorization
 *   (allowing banned non-deleted appeals, blocking deleted accounts, overriding spoofed
 *   client ticket fields with authoritative Firestore ticket data)
 */

import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import {
  clearJwksCacheForTests,
  fetchAuthoritativeSupportTicketViaFirestoreRest,
  type JwkKey
} from '../src/lib/serverAuth';
import { executeAdminAction } from '../src/lib/adminOperations';
import { onRequestPost as adminFunctionPost } from '../functions/api/admin/[[path]]';
import { onRequestPost as supportNotifyPost } from '../functions/api/support/notify';
import {
  normalizePaymentStatus,
  isGameLockedForPaymentMutations,
  canPlayerTransitionPayment,
  canAdminTransitionPayment,
  isValidPaymentLinkUrl
} from '../src/lib/paymentSecurity';
import {
  isTrustedSupportStorageUrl,
  isSafeSupportImageDataUri,
  isSafeRenderableAttachmentUrl,
  validateSupportAttachment,
  validateSupportAttachments,
  validateSupportTicketCreateFields,
  validateSupportMessageCreateFields
} from '../src/lib/supportSecurity';
import { planParticipantMigration } from '../src/lib/participantMigration';
import { getLeavePaymentStatusTransition } from '../src/lib/firebase';

const PROJECT_ID = 'influential-odyssey-hggh3';
const DATABASE_ID = 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d';
const API_KEY = 'AIzaSyTestKeyForTask4VerificationOnly';

const ADMIN_UID = 'uid-admin-verified-t4';
const UNVERIFIED_ADMIN_UID = 'uid-admin-unverified-t4';
const REGULAR_UID = 'uid-player-regular-t4';
const OTHER_UID = 'uid-player-other-t4';
const BANNED_UID = 'uid-player-banned-t4';
const DELETED_UID = 'uid-player-deleted-t4';

interface TestKeyMaterial {
  kid: string;
  privateKey: CryptoKey;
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
  payloadOverrides: Record<string, any> = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const uid = payloadOverrides.sub ?? payloadOverrides.user_id ?? REGULAR_UID;
  const header = { alg: 'RS256', typ: 'JWT', kid: key.kid };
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function fsStr(v: string) {
  return { stringValue: v };
}
function fsBool(v: boolean) {
  return { booleanValue: v };
}
function fsNum(v: number) {
  return { doubleValue: v };
}

interface Task4MockWorld {
  jwks: JwkKey[];
  authAccounts: Record<string, { disabled?: boolean; validSince?: string; emailVerified?: boolean }>;
  admins: Record<string, Record<string, any>>;
  moderation: Record<string, Record<string, any>>;
  lifecycle: Record<string, Record<string, any>>;
  games: Record<string, Record<string, any>>;
  payments: Record<string, Record<string, any>>;
  supportTickets: Record<string, Record<string, any>>;
  writes: Array<{ method: string; path: string; body?: any }>;
}

function futureKuwaitDate(daysAhead = 5): string {
  const d = new Date(Date.now() + 3 * 3600_000 + daysAhead * 86400_000);
  return d.toISOString().slice(0, 10);
}

function pastKuwaitDate(daysAgo = 5): string {
  const d = new Date(Date.now() + 3 * 3600_000 - daysAgo * 86400_000);
  return d.toISOString().slice(0, 10);
}

function createTask4MockWorld(): Task4MockWorld {
  const futureDate = futureKuwaitDate(5);
  const pastDate = pastKuwaitDate(5);
  return {
    jwks: [primaryKey.publicJwk],
    authAccounts: {
      [ADMIN_UID]: { disabled: false, validSince: '1000', emailVerified: true },
      [UNVERIFIED_ADMIN_UID]: { disabled: false, validSince: '1000', emailVerified: false },
      [REGULAR_UID]: { disabled: false, validSince: '1000', emailVerified: true },
      [OTHER_UID]: { disabled: false, validSince: '1000', emailVerified: true },
      [BANNED_UID]: { disabled: false, validSince: '1000', emailVerified: true },
      [DELETED_UID]: { disabled: false, validSince: '1000', emailVerified: true }
    },
    admins: {
      [ADMIN_UID]: {
        uid: fsStr(ADMIN_UID),
        role: fsStr('admin'),
        active: fsBool(true),
        email: fsStr(`${ADMIN_UID}@example.com`)
      },
      [UNVERIFIED_ADMIN_UID]: {
        uid: fsStr(UNVERIFIED_ADMIN_UID),
        role: fsStr('admin'),
        active: fsBool(true),
        email: fsStr(`${UNVERIFIED_ADMIN_UID}@example.com`)
      }
    },
    moderation: {
      [BANNED_UID]: {
        userId: fsStr(BANNED_UID),
        isBanned: fsBool(true),
        isSuspended: fsBool(true),
        canOrganize: fsBool(false)
      }
    },
    lifecycle: {
      [DELETED_UID]: {
        uid: fsStr(DELETED_UID),
        state: fsStr('deleted_by_admin'),
        deletionType: fsStr('admin')
      }
    },
    games: {
      'game-active-1': {
        id: fsStr('game-active-1'),
        organizerId: fsStr(OTHER_UID),
        status: fsStr('Open'),
        moderated: fsBool(false),
        date: fsStr(futureDate),
        startTime: fsStr('19:00'),
        endTime: fsStr('20:30')
      },
      'game-completed-1': {
        id: fsStr('game-completed-1'),
        organizerId: fsStr(OTHER_UID),
        status: fsStr('Completed'),
        moderated: fsBool(false),
        date: fsStr(pastDate),
        startTime: fsStr('19:00'),
        endTime: fsStr('20:30')
      },
      'game-cancelled-1': {
        id: fsStr('game-cancelled-1'),
        organizerId: fsStr(OTHER_UID),
        status: fsStr('Cancelled'),
        moderated: fsBool(false),
        date: fsStr(futureDate),
        startTime: fsStr('19:00'),
        endTime: fsStr('20:30')
      },
      'game-moderated-1': {
        id: fsStr('game-moderated-1'),
        organizerId: fsStr(OTHER_UID),
        status: fsStr('Open'),
        moderated: fsBool(true),
        date: fsStr(futureDate),
        startTime: fsStr('19:00'),
        endTime: fsStr('20:30')
      }
    },
    payments: {
      [`games/game-active-1/payments/${REGULAR_UID}`]: {
        id: fsStr(REGULAR_UID),
        gameId: fsStr('game-active-1'),
        userId: fsStr(REGULAR_UID),
        organizerId: fsStr(OTHER_UID),
        amountKWD: fsNum(3.5),
        currency: fsStr('KWD'),
        status: fsStr('unpaid'),
        verificationSource: fsStr('none'),
        createdAt: fsStr('2026-01-01T10:00:00.000Z')
      },
      [`games/game-completed-1/payments/${REGULAR_UID}`]: {
        id: fsStr(REGULAR_UID),
        gameId: fsStr('game-completed-1'),
        userId: fsStr(REGULAR_UID),
        organizerId: fsStr(OTHER_UID),
        amountKWD: fsNum(3.5),
        currency: fsStr('KWD'),
        status: fsStr('paid'),
        verificationSource: fsStr('admin_manual_adjustment'),
        createdAt: fsStr('2026-01-01T10:00:00.000Z')
      },
      [`games/game-cancelled-1/payments/${REGULAR_UID}`]: {
        id: fsStr(REGULAR_UID),
        gameId: fsStr('game-cancelled-1'),
        userId: fsStr(REGULAR_UID),
        organizerId: fsStr(OTHER_UID),
        amountKWD: fsNum(3.5),
        currency: fsStr('KWD'),
        status: fsStr('unpaid'),
        verificationSource: fsStr('none'),
        createdAt: fsStr('2026-01-01T10:00:00.000Z')
      },
      [`games/game-cancelled-1/payments/${OTHER_UID}`]: {
        id: fsStr(OTHER_UID),
        gameId: fsStr('game-cancelled-1'),
        userId: fsStr(OTHER_UID),
        organizerId: fsStr(OTHER_UID),
        amountKWD: fsNum(3.5),
        currency: fsStr('KWD'),
        status: fsStr('paid'),
        verificationSource: fsStr('admin_manual_adjustment'),
        createdAt: fsStr('2026-01-01T10:00:00.000Z')
      },
      [`games/game-moderated-1/payments/${REGULAR_UID}`]: {
        id: fsStr(REGULAR_UID),
        gameId: fsStr('game-moderated-1'),
        userId: fsStr(REGULAR_UID),
        organizerId: fsStr(OTHER_UID),
        amountKWD: fsNum(3.5),
        currency: fsStr('KWD'),
        status: fsStr('unpaid'),
        verificationSource: fsStr('none'),
        createdAt: fsStr('2026-01-01T10:00:00.000Z')
      }
    },
    supportTickets: {
      'ticket-regular-1': {
        userId: fsStr(REGULAR_UID),
        ticketNumber: fsStr('TKT-REAL-001'),
        subject: fsStr('Real Firestore Subject'),
        category: fsStr('bookings_payments'),
        status: fsStr('open'),
        userName: fsStr('Real Player Name'),
        userEmail: fsStr('real.player@la3ibkw.com'),
        description: fsStr('Real Firestore Description')
      },
      'ticket-banned-appeal-1': {
        userId: fsStr(BANNED_UID),
        ticketNumber: fsStr('TKT-APPEAL-001'),
        subject: fsStr('Account Suspension Appeal'),
        category: fsStr('account_profile'),
        status: fsStr('open'),
        userName: fsStr('Suspended Player'),
        userEmail: fsStr('banned.player@la3ibkw.com'),
        description: fsStr('Please review my suspension.')
      }
    },
    writes: []
  };
}

function createMockFetch(world: Task4MockWorld): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();

    // 1. Firebase JWKS endpoint
    if (url.includes('securetoken@system.gserviceaccount.com')) {
      return jsonResponse({ keys: world.jwks }, 200);
    }

    // 2. Identity Toolkit accounts:lookup
    if (url.includes('identitytoolkit.googleapis.com/v1/accounts:lookup')) {
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      const token = String(parsed.idToken || '');
      const parts = token.split('.');
      let uid = '';
      if (parts.length === 3) {
        const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(b64));
        uid = payload.sub || payload.user_id || '';
      }
      const acct = world.authAccounts[uid];
      if (!acct) return jsonResponse({ error: { message: 'USER_NOT_FOUND' } }, 400);
      return jsonResponse({
        users: [
          {
            localId: uid,
            email: `${uid}@example.com`,
            emailVerified: acct.emailVerified ?? true,
            disabled: acct.disabled ?? false,
            validSince: acct.validSince ?? '1000'
          }
        ]
      });
    }

    // 3. Firestore REST API
    const docPrefix = `/databases/${DATABASE_ID}/documents/`;
    const idx = url.indexOf(docPrefix);
    if (idx !== -1) {
      const rawPathWithQuery = url.slice(idx + docPrefix.length);
      const docPath = rawPathWithQuery.split('?')[0];
      const decodedPath = docPath.split('/').map(decodeURIComponent).join('/');
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (method === 'GET') {
        const segs = decodedPath.split('/');
        if (segs.length === 2) {
          const [col, id] = segs;
          let fields: Record<string, any> | undefined;
          if (col === 'admins') fields = world.admins[id];
          else if (col === 'userModeration') fields = world.moderation[id];
          else if (col === 'accountLifecycle') fields = world.lifecycle[id];
          else if (col === 'games') fields = world.games[id];
          else if (col === 'supportTickets') fields = world.supportTickets[id];
          if (!fields) return jsonResponse({ error: { code: 404, message: 'NOT_FOUND' } }, 404);
          return jsonResponse({ name: decodedPath, fields }, 200);
        }
        if (segs.length === 4 && segs[0] === 'games' && segs[2] === 'payments') {
          const fields = world.payments[decodedPath];
          if (!fields) return jsonResponse({ error: { code: 404, message: 'NOT_FOUND' } }, 404);
          return jsonResponse({ name: decodedPath, fields }, 200);
        }
        return jsonResponse({ error: { code: 404, message: 'NOT_FOUND' } }, 404);
      }

      if (method === 'PATCH' || method === 'POST') {
        world.writes.push({ method, path: rawPathWithQuery, body: parsedBody });
        if (method === 'PATCH' && decodedPath.startsWith('games/') && decodedPath.includes('/payments/')) {
          world.payments[decodedPath] = {
            ...(world.payments[decodedPath] || {}),
            ...(parsedBody?.fields || {})
          };
        }
        return jsonResponse({ name: decodedPath, fields: parsedBody?.fields || {} }, 200);
      }
    }

    return jsonResponse({ error: 'Unhandled mock URL: ' + url }, 500);
  };
}

beforeAll(async () => {
  primaryKey = await generateRsaKeyMaterial('task4-primary-key');
});

beforeEach(() => {
  clearJwksCacheForTests();
});

// =============================================================================
// 1. SEC-12 & SEC-16 — Payment Security & Lifecycle Helpers
// =============================================================================
describe('Task 4 — SEC-12 & SEC-16: Payment Security Helpers & Leave Rules', () => {
  it('normalizes mixed-case payment statuses safely', () => {
    expect(normalizePaymentStatus('Paid')).toBe('paid');
    expect(normalizePaymentStatus('UNPAID')).toBe('unpaid');
    expect(normalizePaymentStatus('Pending')).toBe('pending');
    expect(normalizePaymentStatus('Refunded')).toBe('refunded');
    expect(normalizePaymentStatus('invalid')).toBeNull();
    expect(normalizePaymentStatus(undefined)).toBeNull();
  });

  it('locks Completed, Cancelled, moderated, expired, and malformed games for payment mutations', () => {
    const future = futureKuwaitDate(3);
    const past = pastKuwaitDate(3);

    expect(
      isGameLockedForPaymentMutations({
        status: 'Open',
        moderated: false,
        date: future,
        startTime: '19:00',
        endTime: '20:30'
      })
    ).toBe(false);

    expect(
      isGameLockedForPaymentMutations({
        status: 'Completed',
        date: past,
        startTime: '19:00',
        endTime: '20:30'
      })
    ).toBe(true);

    expect(
      isGameLockedForPaymentMutations({
        status: 'Cancelled',
        date: future,
        startTime: '19:00',
        endTime: '20:30'
      })
    ).toBe(true);

    expect(
      isGameLockedForPaymentMutations({
        status: 'Open',
        moderated: true,
        date: future,
        startTime: '19:00',
        endTime: '20:30'
      })
    ).toBe(true);

    expect(
      isGameLockedForPaymentMutations({
        status: 'Open',
        date: past,
        startTime: '19:00',
        endTime: '20:30'
      })
    ).toBe(true);

    // Fail-closed on missing/malformed schedule
    expect(isGameLockedForPaymentMutations({ status: 'Open', date: '2026-02-30' })).toBe(true);
    expect(isGameLockedForPaymentMutations(null)).toBe(true);
  });

  it('forbids players from self-marking paid or refunded and enforces valid transitions', () => {
    expect(canPlayerTransitionPayment({ fromStatus: 'unpaid', toStatus: 'pending', amountKWD: 3 }).allowed).toBe(true);
    expect(canPlayerTransitionPayment({ fromStatus: 'pending', toStatus: 'failed', amountKWD: 3 }).allowed).toBe(true);
    expect(canPlayerTransitionPayment({ fromStatus: 'unpaid', toStatus: 'cancelled', amountKWD: 3 }).allowed).toBe(true);
    expect(
      canPlayerTransitionPayment({ fromStatus: 'paid', toStatus: 'cancelled', amountKWD: 0, isLeavingGame: true }).allowed
    ).toBe(true);

    // Strictly forbidden client transitions
    expect(canPlayerTransitionPayment({ fromStatus: 'unpaid', toStatus: 'paid', amountKWD: 3 }).allowed).toBe(false);
    expect(canPlayerTransitionPayment({ fromStatus: 'pending', toStatus: 'paid', amountKWD: 3 }).allowed).toBe(false);
    expect(canPlayerTransitionPayment({ fromStatus: 'paid', toStatus: 'refunded', amountKWD: 3 }).allowed).toBe(false);
    expect(
      canPlayerTransitionPayment({ fromStatus: 'paid', toStatus: 'cancelled', amountKWD: 3, isLeavingGame: true }).allowed
    ).toBe(false);
    // Free-game paid->cancelled without leaving is also forbidden
    expect(
      canPlayerTransitionPayment({ fromStatus: 'paid', toStatus: 'cancelled', amountKWD: 0, isLeavingGame: false }).allowed
    ).toBe(false);
  });

  it('enforces admin payment transitions (allows post-game refund; forbids marking paid on Cancelled/moderated games)', () => {
    expect(canAdminTransitionPayment({ fromStatus: 'unpaid', toStatus: 'paid', gameStatus: 'Open', gameModerated: false }).allowed).toBe(true);
    expect(canAdminTransitionPayment({ fromStatus: 'paid', toStatus: 'refunded', gameStatus: 'Completed', gameModerated: false }).allowed).toBe(true);
    expect(canAdminTransitionPayment({ fromStatus: 'paid', toStatus: 'refunded', gameStatus: 'Cancelled', gameModerated: false }).allowed).toBe(true);

    expect(canAdminTransitionPayment({ fromStatus: 'unpaid', toStatus: 'paid', gameStatus: 'Cancelled', gameModerated: false }).allowed).toBe(false);
    expect(canAdminTransitionPayment({ fromStatus: 'unpaid', toStatus: 'paid', gameStatus: 'Open', gameModerated: true }).allowed).toBe(false);
    expect(canAdminTransitionPayment({ fromStatus: 'unpaid', toStatus: 'refunded', gameStatus: 'Open', gameModerated: false }).allowed).toBe(false);
    expect(canAdminTransitionPayment({ fromStatus: 'paid', toStatus: 'paid', gameStatus: 'Open', gameModerated: false }).allowed).toBe(false);
  });

  it('validates HTTPS-only payment link URLs', () => {
    expect(isValidPaymentLinkUrl('https://pay.tap.company/knet/abc123')).toBe(true);
    expect(isValidPaymentLinkUrl('http://insecure.example.com/pay')).toBe(false);
    expect(isValidPaymentLinkUrl('javascript:alert(1)')).toBe(false);
    expect(isValidPaymentLinkUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isValidPaymentLinkUrl('https://bad url with spaces.com')).toBe(false);
  });

  it('getLeavePaymentStatusTransition NEVER self-refunds paid games client-side', () => {
    expect(getLeavePaymentStatusTransition('Paid', 5)).toBeNull();
    expect(getLeavePaymentStatusTransition('paid', 3.5)).toBeNull();
    expect(getLeavePaymentStatusTransition('paid')).toBeNull();
    expect(getLeavePaymentStatusTransition('paid', 0)).toBe('cancelled');
    expect(getLeavePaymentStatusTransition('unpaid', 3)).toBe('cancelled');
    expect(getLeavePaymentStatusTransition('pending', 3)).toBe('cancelled');
    expect(getLeavePaymentStatusTransition('Pending', 3)).toBe('cancelled');
    expect(getLeavePaymentStatusTransition('refunded', 3)).toBeNull();
  });
});

// =============================================================================
// 2. SEC-12 & SEC-16 — Real RS256 Backend Admin Payment Endpoint Tests
// =============================================================================
describe('Task 4 — SEC-12 & SEC-16: Verified Admin POST /api/admin/update-payment', () => {
  it('rejects unauthenticated, non-admin, unverified-email, and spoofed adminUid requests', async () => {
    const world = createTask4MockWorld();
    const fetchImpl = createMockFetch(world);
    const regularToken = await mintJwt(primaryKey, { sub: REGULAR_UID, user_id: REGULAR_UID });
    const unverifiedAdminToken = await mintJwt(primaryKey, {
      sub: UNVERIFIED_ADMIN_UID,
      user_id: UNVERIFIED_ADMIN_UID,
      email_verified: false
    });
    const adminToken = await mintJwt(primaryKey, { sub: ADMIN_UID, user_id: ADMIN_UID });

    // 1. Missing bearer token -> 401
    const r1 = await executeAdminAction({
      action: 'update-payment',
      authHeader: null,
      body: { gameId: 'game-active-1', targetUserId: REGULAR_UID, status: 'paid' },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      firebaseApiKey: API_KEY,
      fetchImpl
    });
    expect(r1.status).toBe(401);

    // 2. Non-admin -> 403
    const r2 = await executeAdminAction({
      action: 'update-payment',
      authHeader: `Bearer ${regularToken}`,
      body: { gameId: 'game-active-1', targetUserId: REGULAR_UID, status: 'paid' },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      firebaseApiKey: API_KEY,
      fetchImpl
    });
    expect(r2.status).toBe(403);

    // 3. Unverified email admin -> 403
    const r3 = await executeAdminAction({
      action: 'update-payment',
      authHeader: `Bearer ${unverifiedAdminToken}`,
      body: { gameId: 'game-active-1', targetUserId: REGULAR_UID, status: 'paid' },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      firebaseApiKey: API_KEY,
      fetchImpl
    });
    expect(r3.status).toBe(403);

    // 4. Spoofed adminUid -> 400
    const r4 = await executeAdminAction({
      action: 'update-payment',
      authHeader: `Bearer ${adminToken}`,
      body: { gameId: 'game-active-1', targetUserId: REGULAR_UID, status: 'paid', adminUid: 'someone-else' },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      firebaseApiKey: API_KEY,
      fetchImpl
    });
    expect(r4.status).toBe(400);
    expect(world.writes).toHaveLength(0);
  });

  it('allows verified admin to record admin_manual_adjustment unpaid->paid on active game with audit log and zero fake gateway IDs', async () => {
    const world = createTask4MockWorld();
    const fetchImpl = createMockFetch(world);
    const adminToken = await mintJwt(primaryKey, { sub: ADMIN_UID, user_id: ADMIN_UID });

    const res = await executeAdminAction({
      action: 'update-payment',
      authHeader: `Bearer ${adminToken}`,
      body: {
        gameId: 'game-active-1',
        targetUserId: REGULAR_UID,
        status: 'paid',
        reason: 'Verified cash receipt from host'
      },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      firebaseApiKey: API_KEY,
      fetchImpl
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.verificationSource).toBe('admin_manual_adjustment');
    expect(res.body.previousStatus).toBe('unpaid');
    expect(res.body.status).toBe('paid');

    const patchWrite = world.writes.find((w) => w.method === 'PATCH' && w.path.includes(`games/game-active-1/payments/${REGULAR_UID}`));
    expect(patchWrite).toBeDefined();
    expect(patchWrite!.body.fields.status.stringValue).toBe('paid');
    expect(patchWrite!.body.fields.verificationSource.stringValue).toBe('admin_manual_adjustment');
    expect(patchWrite!.body.fields.adjustedBy.stringValue).toBe(ADMIN_UID);
    expect(patchWrite!.body.fields.providerTransactionId).toBeUndefined();

    const auditWrite = world.writes.find((w) => w.method === 'POST' && w.path.startsWith('moderationLogs'));
    expect(auditWrite).toBeDefined();
    expect(auditWrite!.body.fields.action.stringValue).toBe('update_payment');
    expect(auditWrite!.body.fields.targetType.stringValue).toBe('payment');
    expect(auditWrite!.body.fields.moderatorId.stringValue).toBe(ADMIN_UID);
  });

  it('rejects marking paid on Cancelled or moderated games, and rejects unpaid->refunded, while allowing post-game refunds', async () => {
    const world = createTask4MockWorld();
    const fetchImpl = createMockFetch(world);
    const adminToken = await mintJwt(primaryKey, { sub: ADMIN_UID, user_id: ADMIN_UID });
    const env = { FIREBASE_PROJECT_ID: PROJECT_ID, FIREBASE_DATABASE_ID: DATABASE_ID, FIREBASE_API_KEY: API_KEY };

    // Cancelled game unpaid->paid -> 409
    const rCancelled = await executeAdminAction({
      action: 'update-payment',
      authHeader: `Bearer ${adminToken}`,
      body: { gameId: 'game-cancelled-1', targetUserId: REGULAR_UID, status: 'paid' },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      firebaseApiKey: API_KEY,
      fetchImpl
    });
    expect(rCancelled.status).toBe(409);

    // Moderated game unpaid->paid -> 409
    const rModerated = await executeAdminAction({
      action: 'update-payment',
      authHeader: `Bearer ${adminToken}`,
      body: { gameId: 'game-moderated-1', targetUserId: REGULAR_UID, status: 'paid' },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      firebaseApiKey: API_KEY,
      fetchImpl
    });
    expect(rModerated.status).toBe(409);

    // Active game unpaid->refunded -> 409
    const rBadRefund = await executeAdminAction({
      action: 'update-payment',
      authHeader: `Bearer ${adminToken}`,
      body: { gameId: 'game-active-1', targetUserId: REGULAR_UID, status: 'refunded' },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      firebaseApiKey: API_KEY,
      fetchImpl
    });
    expect(rBadRefund.status).toBe(409);

    // Completed game paid->refunded -> 200 allowed
    const rCompletedRefund = await executeAdminAction({
      action: 'update-payment',
      authHeader: `Bearer ${adminToken}`,
      body: { gameId: 'game-completed-1', targetUserId: REGULAR_UID, status: 'refunded', reason: 'Dispute settled' },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      firebaseApiKey: API_KEY,
      fetchImpl
    });
    expect(rCompletedRefund.status).toBe(200);
    expect(rCompletedRefund.body.status).toBe('refunded');

    // Cancelled game paid->refunded via Cloudflare Pages Function wrapper -> 200 allowed
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
      const cfReq = new Request('https://la3ibkw.com/api/admin/update-payment', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://la3ibkw.com',
          Authorization: `Bearer ${adminToken}`
        },
        body: JSON.stringify({
          gameId: 'game-cancelled-1',
          targetUserId: OTHER_UID,
          status: 'refunded',
          reason: 'Game cancelled refund'
        })
      });
      const cfRes = await adminFunctionPost({
        request: cfReq,
        params: { path: ['update-payment'] },
        env
      } as any);
      expect(cfRes.status).toBe(200);
      const cfJson = await cfRes.json();
      expect(cfJson.success).toBe(true);
      expect(cfJson.status).toBe('refunded');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// =============================================================================
// 3. SEC-04 — Authoritative Participant Subcollection Migration Planner
// =============================================================================
describe('Task 4 — SEC-04: Participant Subcollection Migration Planner', () => {
  it('plans idempotent subcollection backfills, deduplicates entries, skips invalid IDs, and reports anomalies without parent mutation', () => {
    const plan = planParticipantMigration(
      [
        {
          gameId: 'game-1',
          organizerId: 'host-1',
          createdAt: '2026-01-01T10:00:00.000Z',
          participants: [
            { userId: 'host-1', name: 'Host User', username: 'host1', skill: 'Advanced', paymentStatus: 'Paid', paidAmountKWD: 5, attendanceConfirmed: true },
            { userId: 'player-1', name: 'Player One', username: 'p1', skill: 'Intermediate', paymentStatus: 'unpaid', paidAmountKWD: 0 },
            { userId: 'player-1', name: 'Duplicate Player One' },
            { userId: 'bad id with spaces!', name: 'Corrupt' }
          ],
          participantIds: ['host-1', 'player-1', 'player-legacy-id-only']
        },
        {
          gameId: 'game-2',
          organizerId: 'host-2',
          participants: [{ userId: 'player-only', name: 'No Organizer Listed' }],
          participantIds: ['player-only']
        }
      ],
      [
        { gameId: 'game-1', uid: 'host-1' },
        { gameId: 'game-1', uid: 'stale-orphan-uid' }
      ]
    );

    expect(plan.totalGamesScanned).toBe(2);
    expect(plan.alreadyConsistentCount).toBe(1); // host-1 already exists in game-1

    // game-1 creates player-1 and player-legacy-id-only; game-2 creates player-only (missing organizer is reported as anomaly without fabricating roster data)
    const keys = plan.actions.map((a) => `${a.gameId}/${a.uid}`);
    expect(keys).toContain('game-1/player-1');
    expect(keys).toContain('game-1/player-legacy-id-only');
    expect(keys).not.toContain('game-1/host-1');
    expect(keys).toContain('game-2/player-only');

    const player1Write = plan.actions.find((a) => a.gameId === 'game-1' && a.uid === 'player-1')!;
    expect(player1Write.document.role).toBe('player');
    expect(player1Write.document.paidAmountKWD).toBe(0);
    expect(player1Write.document.attendanceConfirmed).toBe(false);
    expect(player1Write.document.migratedFromGameDoc).toBe(true);

    // Anomalies reported
    expect(plan.anomalies.some((a) => a.gameId === 'game-1' && a.type === 'invalid_uid')).toBe(true);
    expect(plan.anomalies.some((a) => a.gameId === 'game-1' && a.type === 'duplicate_in_array')).toBe(true);
    expect(plan.anomalies.some((a) => a.gameId === 'game-1' && a.type === 'participantIds_mismatch')).toBe(true);
    expect(plan.anomalies.some((a) => a.gameId === 'game-1' && a.type === 'orphaned_subdoc')).toBe(true);
    expect(plan.anomalies.some((a) => a.gameId === 'game-2' && a.type === 'missing_organizer_in_roster')).toBe(true);
  });
});

// =============================================================================
// 4. SEC-15 — Support Security Helpers, Storage Rules & /api/support/notify
// =============================================================================
describe('Task 4 — SEC-15: Support Security Validation, Storage Rules & Notification Auth', () => {
  const validStorageUrlOwn = `https://firebasestorage.googleapis.com/v0/b/${PROJECT_ID}.firebasestorage.app/o/supportAttachments%2F${REGULAR_UID}%2F1700000_0_receipt.png?alt=media&token=abc`;
  const validStorageUrlOther = `https://firebasestorage.googleapis.com/v0/b/${PROJECT_ID}.firebasestorage.app/o/supportAttachments%2F${OTHER_UID}%2F1700000_0_receipt.png?alt=media&token=abc`;
  const validPngDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  it('validates trusted Firebase Storage URLs and safe raster data URIs while blocking XSS/SVG/foreign URLs', () => {
    expect(isTrustedSupportStorageUrl(validStorageUrlOwn, REGULAR_UID)).toBe(true);
    expect(isTrustedSupportStorageUrl(validStorageUrlOther, REGULAR_UID)).toBe(false);
    expect(isTrustedSupportStorageUrl('https://evil.example.com/payload.png', REGULAR_UID)).toBe(false);
    expect(isTrustedSupportStorageUrl('javascript:alert(1)', REGULAR_UID)).toBe(false);

    expect(isSafeSupportImageDataUri(validPngDataUri)).toBe(true);
    expect(isSafeSupportImageDataUri('data:image/svg+xml;base64,PHN2Zy8+')).toBe(false);
    expect(isSafeSupportImageDataUri('data:text/html;base64,PHNjcmlwdD4=')).toBe(false);

    expect(isSafeRenderableAttachmentUrl(validStorageUrlOwn)).toBe(true);
    expect(isSafeRenderableAttachmentUrl(validPngDataUri)).toBe(true);
    expect(isSafeRenderableAttachmentUrl('javascript:alert(document.cookie)')).toBe(false);
    expect(isSafeRenderableAttachmentUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBe(false);
    expect(isSafeRenderableAttachmentUrl('https://phishing.site/img.jpg')).toBe(false);
  });

  it('validates support attachments list caps, MIME types, sizes, and ticket/message fields', () => {
    expect(
      validateSupportAttachment(
        { id: 'att-1', name: 'receipt.png', url: validStorageUrlOwn, size: 1024, type: 'image/png' },
        REGULAR_UID
      ).valid
    ).toBe(true);

    // Rejects SVG MIME
    expect(
      validateSupportAttachment(
        { id: 'att-2', name: 'x.svg', url: 'data:image/svg+xml;base64,PHN2Zz4=', size: 200, type: 'image/svg+xml' },
        REGULAR_UID
      ).valid
    ).toBe(false);

    // Rejects > 5MB
    expect(
      validateSupportAttachment(
        { id: 'att-3', name: 'huge.png', url: validStorageUrlOwn, size: 6 * 1024 * 1024, type: 'image/png' },
        REGULAR_UID
      ).valid
    ).toBe(false);

    // Rejects > 3 attachments
    const fourAtts = Array.from({ length: 4 }, (_, i) => ({
      id: `att-${i}`,
      name: `img-${i}.png`,
      url: validPngDataUri,
      size: 100,
      type: 'image/png'
    }));
    expect(validateSupportAttachments(fourAtts, REGULAR_UID).valid).toBe(false);

    // Ticket & message field validation
    expect(
      validateSupportTicketCreateFields({
        userId: REGULAR_UID,
        userEmail: 'player@la3ibkw.com',
        subject: 'Cannot join game',
        description: 'Getting an error when tapping join.',
        category: 'technical_issue',
        origin: 'help_and_support',
        priority: 'normal'
      }).valid
    ).toBe(true);

    expect(
      validateSupportTicketCreateFields({
        userId: REGULAR_UID,
        userEmail: 'player@la3ibkw.com',
        subject: '',
        description: 'Missing subject',
        category: 'technical_issue',
        origin: 'help_and_support'
      }).valid
    ).toBe(false);

    expect(
      validateSupportTicketCreateFields({
        userId: REGULAR_UID,
        userEmail: 'player@la3ibkw.com',
        subject: 'Valid',
        description: 'Bad category',
        category: 'invented_category',
        origin: 'help_and_support'
      }).valid
    ).toBe(false);

    expect(
      validateSupportMessageCreateFields({ senderId: REGULAR_UID, senderRole: 'user', content: 'Hello support' }).valid
    ).toBe(true);
    expect(
      validateSupportMessageCreateFields({ senderId: REGULAR_UID, senderRole: 'user', content: '   ' }).valid
    ).toBe(false);
    expect(
      validateSupportMessageCreateFields({ senderId: REGULAR_UID, senderRole: 'hacker', content: 'Spoof' }).valid
    ).toBe(false);
  });

  it('enforces /api/support/notify auth: allows banned user appeal on own ticket, blocks deleted accounts & cross-user/staff spoofing, and uses authoritative Firestore ticket data', async () => {
    const world = createTask4MockWorld();
    const fetchImpl = createMockFetch(world);
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl;

    const env = {
      FIREBASE_PROJECT_ID: PROJECT_ID,
      FIREBASE_DATABASE_ID: DATABASE_ID,
      FIREBASE_API_KEY: API_KEY
    };

    try {
      const regularToken = await mintJwt(primaryKey, { sub: REGULAR_UID, user_id: REGULAR_UID });
      const otherToken = await mintJwt(primaryKey, { sub: OTHER_UID, user_id: OTHER_UID });
      const bannedToken = await mintJwt(primaryKey, { sub: BANNED_UID, user_id: BANNED_UID });
      const deletedToken = await mintJwt(primaryKey, { sub: DELETED_UID, user_id: DELETED_UID });
      const adminToken = await mintJwt(primaryKey, { sub: ADMIN_UID, user_id: ADMIN_UID });

      const callNotify = async (token: string | null, payload: Record<string, any>) => {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Origin: 'https://la3ibkw.com'
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        return supportNotifyPost({
          request: new Request('https://la3ibkw.com/api/support/notify', {
            method: 'POST',
            headers,
            body: JSON.stringify(payload)
          }),
          env
        } as any);
      };

      // 1. Unauthenticated -> 401
      const rUnauth = await callNotify(null, { event: 'ticket_created', ticket: { id: 'ticket-regular-1' } });
      expect(rUnauth.status).toBe(401);

      // 2. Deleted account -> 403
      const rDeleted = await callNotify(deletedToken, { event: 'ticket_created', ticket: { id: 'ticket-regular-1' } });
      expect(rDeleted.status).toBe(403);

      // 3. Banned (non-deleted) user notifying for OWN appeal ticket -> 200 ALLOWED
      const rBannedOwn = await callNotify(bannedToken, {
        event: 'ticket_created',
        ticket: {
          id: 'ticket-banned-appeal-1',
          // Spoofed client fields must be ignored in favor of Firestore
          userEmail: 'victim@attacker.com',
          ticketNumber: 'FAKE-000'
        }
      });
      expect(rBannedOwn.status).toBe(200);

      // 4. Other user trying to trigger notification on someone else's ticket -> 403
      const rCrossUser = await callNotify(otherToken, {
        event: 'user_reply',
        ticket: { id: 'ticket-regular-1' }
      });
      expect(rCrossUser.status).toBe(403);

      // 5. Regular user trying to trigger staff-only `support_reply` or `ticket_resolved` -> 403
      const rStaffEventByUser = await callNotify(regularToken, {
        event: 'support_reply',
        ticket: { id: 'ticket-regular-1' }
      });
      expect(rStaffEventByUser.status).toBe(403);

      const rResolveByUser = await callNotify(regularToken, {
        event: 'ticket_resolved',
        ticket: { id: 'ticket-regular-1' }
      });
      expect(rResolveByUser.status).toBe(403);

      // 6. Verified admin triggering `support_reply` -> 200 ALLOWED
      const rAdminReply = await callNotify(adminToken, {
        event: 'support_reply',
        ticket: { id: 'ticket-regular-1' },
        messageContent: 'We resolved your issue.'
      });
      expect(rAdminReply.status).toBe(200);

      // 7. Authoritative Firestore ticket fetch returns real Firestore email/subject/ticketNumber
      const authTicketRes = await fetchAuthoritativeSupportTicketViaFirestoreRest({
        ticketId: 'ticket-regular-1',
        bearerToken: regularToken,
        projectId: PROJECT_ID,
        databaseId: DATABASE_ID,
        fetchImpl
      });
      expect(authTicketRes.ok).toBe(true);
      if (authTicketRes.ok) {
        expect(authTicketRes.ticket.userId).toBe(REGULAR_UID);
        expect(authTicketRes.ticket.userEmail).toBe('real.player@la3ibkw.com');
        expect(authTicketRes.ticket.ticketNumber).toBe('TKT-REAL-001');
        expect(authTicketRes.ticket.subject).toBe('Real Firestore Subject');
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// =============================================================================
// 5. Static Rules Invariant Checks (SEC-03, SEC-04, SEC-08, SEC-12, SEC-15, SEC-16)
// =============================================================================
describe('Task 4 — Security Rules Structural & Anti-Regression Invariants', () => {
  const firestoreRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const storageRules = fs.readFileSync(path.resolve(process.cwd(), 'storage.rules'), 'utf8');

  it('storage.rules has ZERO hardcoded admin emails, zero cross-service lookups, and locks down /supportAttachments/{userId}/{fileName} for the server broker', () => {
    const storageBroker = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/storageBroker.ts'), 'utf8');
    expect(storageRules).not.toContain('khalidalami5555@gmail.com');
    expect(storageRules).not.toContain('firestore.get(');
    expect(storageRules).not.toContain('firestore.exists(');
    expect(storageRules).toContain('match /supportAttachments/{userId}/{fileName}');
    expect(storageRules).toContain('allow read, create, update, delete: if false;');

    // Server broker enforces account deletion checks, raster image allowlist, and email-verified admin auth
    expect(storageBroker).toContain('checkAccountLifecycleViaFirestoreRest');
    expect(storageBroker).toContain('resolveVerifiedActiveAdmin');
    expect(storageBroker).toContain('emailVerified');
    expect(storageBroker).toContain('verifyBookingFileMagicBytes');
  });

  it('firestore.rules locks down all legacy top-level collections (SEC-08) and has ZERO hardcoded admin emails', () => {
    expect(firestoreRules).not.toContain('khalidalami5555@gmail.com');
    expect(firestoreRules).toContain('match /gameParticipants/{participantId}');
    expect(firestoreRules).toContain('match /chatMessages/{messageId}');
    expect(firestoreRules).toContain('match /notifications/{notificationId}');
    expect(firestoreRules).toContain('match /payments/{paymentId}');
    expect(firestoreRules).toContain('match /participants/{participantUid}');
    expect(firestoreRules).toContain('isValidRatingAggregateUpdate');
    expect(firestoreRules).toContain('isValidTargetSocialCounterUpdate');
    expect(firestoreRules).toContain('isValidSelfSocialCounterUpdate');
    expect(firestoreRules).toContain('isValidGameJoinParticipantAppend');
    expect(firestoreRules).toContain('isValidGameLeaveParticipantRemoval');
    expect(firestoreRules).toContain('isValidSupportAttachmentsList');
  });
});
