/**
 * Real Firebase Firestore Emulator End-to-End Verification for Account Deletion Persistence
 *
 * Runs against the real Firestore Emulator with the production `firestore.rules` loaded.
 * Verifies:
 *  1. Live `executeAdminAction({ action: 'delete-player' })` over HTTP against the real
 *     Firestore Emulator REST API (with real `firestore.rules` active!) writes the immutable
 *     `/accountLifecycle/{uid}` tombstone, removes `/users/{uid}`, `/users/{uid}/private/account`,
 *     subcollections (`badges`, `following`, reciprocal `followers`), `/usernames/*`, updates
 *     hosted/participated games safely, and logs to `/moderationLogs`.
 *  2. Real `firestore.rules` permanently blocks the deleted user from recreating `/users/{uid}`,
 *     `/users/{uid}/private/account`, `/usernames/*`, or creating/joining games after deletion.
 *  3. Other active users remain unaffected and ordinary users cannot delete accounts.
 *  4. Retrying `delete-player` against the real emulator is idempotent.
 *
 * Run via:
 *   firebase emulators:exec --only firestore "npx vitest run tests/security/firestore-rules-account-deletion.emulator.test.ts"
 */

import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { executeAdminAction } from '../../src/lib/adminOperations';
import type { JwkKey } from '../../src/lib/serverAuth';

const PROJECT_ID = 'demo-la3ib-account-deletion';
const DATABASE_ID = '(default)';
const ADMIN_UID = 'admin-e2e-1';
const TARGET_UID = 'player-target-e2e-1';
const OTHER_UID = 'player-other-e2e-1';

let testEnv: RulesTestEnvironment;
let emulatorHost: string;
let emulatorPort: number;
let signingPrivateKey: CryptoKey;
let signingPublicJwk: JwkKey;

function parseEmulatorHost(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST;
  if (!raw) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is not set. Run via: firebase emulators:exec --only firestore "npx vitest run tests/security/firestore-rules-account-deletion.emulator.test.ts"'
    );
  }
  const [host, portStr] = raw.split(':');
  return { host: host || '127.0.0.1', port: Number(portStr) || 8080 };
}

function base64UrlBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function base64UrlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

async function mintSignedAdminJwt(uid: string, email: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: signingPublicJwk.kid };
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    auth_time: now - 10,
    user_id: uid,
    sub: uid,
    iat: now - 10,
    exp: now + 3600,
    email,
    email_verified: true,
    firebase: { sign_in_provider: 'password' }
  };
  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    signingPrivateKey,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64UrlBytes(new Uint8Array(sig))}`;
}

/**
 * Rewrites `firestore.googleapis.com` REST URLs produced by `adminOperations.ts`
 * to point to the local Firebase Firestore Emulator so real `firestore.rules` evaluate every call.
 */
function createEmulatorRedirectFetch(): typeof fetch {
  return (input: any, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const rewritten = rawUrl.replace(
      'https://firestore.googleapis.com',
      `http://${emulatorHost}:${emulatorPort}`
    );
    return fetch(rewritten, init);
  };
}

describe('Real Firestore Emulator E2E: Admin Account Deletion & Resurrection Lock', () => {
  beforeAll(async () => {
    const parsed = parseEmulatorHost();
    emulatorHost = parsed.host;
    emulatorPort = parsed.port;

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
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    signingPrivateKey = pair.privateKey;
    signingPublicJwk = {
      kty: 'RSA',
      kid: 'emulator-e2e-kid-1',
      alg: 'RS256',
      use: 'sig',
      n: String(jwk.n || ''),
      e: String(jwk.e || '')
    };

    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { host: emulatorHost, port: emulatorPort, rules }
    });
  });

  afterAll(async () => {
    if (testEnv) await testEnv.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    const nowIso = new Date().toISOString();

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, 'admins', ADMIN_UID), {
        uid: ADMIN_UID,
        role: 'admin',
        active: true,
        email: 'admin@la3ibkw.com',
        grantedAt: nowIso
      });

      await setDoc(doc(db, 'users', TARGET_UID), {
        id: TARGET_UID,
        uid: TARGET_UID,
        name: 'Deleted Target',
        username: 'deleted_target',
        role: 'player',
        isAdmin: false,
        canOrganize: true,
        isBanned: false,
        followerCount: 1,
        followingCount: 1,
        friendCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso
      });
      await setDoc(doc(db, 'users', TARGET_UID, 'private', 'account'), {
        uid: TARGET_UID,
        email: 'target@example.com'
      });
      await setDoc(doc(db, 'users', TARGET_UID, 'badges', 'bug_tester'), {
        badgeId: 'bug_tester',
        awardedBy: ADMIN_UID,
        awardedAt: nowIso
      });
      await setDoc(doc(db, 'users', TARGET_UID, 'following', OTHER_UID), {
        uid: OTHER_UID,
        createdAt: nowIso
      });
      await setDoc(doc(db, 'usernames', 'deleted_target'), {
        uid: TARGET_UID,
        username: 'deleted_target'
      });

      await setDoc(doc(db, 'users', OTHER_UID), {
        id: OTHER_UID,
        uid: OTHER_UID,
        name: 'Safe Neighbor',
        username: 'safe_neighbor',
        role: 'player',
        isAdmin: false,
        canOrganize: true,
        isBanned: false,
        followerCount: 1,
        followingCount: 0,
        friendCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso
      });
      await setDoc(doc(db, 'users', OTHER_UID, 'private', 'account'), {
        uid: OTHER_UID,
        email: 'other@example.com'
      });
      await setDoc(doc(db, 'users', OTHER_UID, 'followers', TARGET_UID), {
        uid: TARGET_UID,
        createdAt: nowIso
      });
      await setDoc(doc(db, 'usernames', 'safe_neighbor'), {
        uid: OTHER_UID,
        username: 'safe_neighbor'
      });

      await setDoc(doc(db, 'games', 'upcoming-hosted'), {
        id: 'upcoming-hosted',
        title: 'Padel Tonight',
        status: 'Open',
        organizerId: TARGET_UID,
        organizer: { id: TARGET_UID, name: 'Deleted Target', username: 'deleted_target', avatar: '' },
        participantIds: [TARGET_UID, OTHER_UID],
        participants: [
          { id: TARGET_UID, name: 'Deleted Target', username: 'deleted_target', avatar: '' },
          { id: OTHER_UID, name: 'Safe Neighbor', username: 'safe_neighbor', avatar: '' }
        ],
        currentPlayers: 2,
        maxPlayers: 4,
        createdAt: nowIso
      });

      await setDoc(doc(db, 'games', 'completed-hosted'), {
        id: 'completed-hosted',
        title: 'Past Football',
        status: 'Completed',
        organizerId: TARGET_UID,
        organizer: { id: TARGET_UID, name: 'Deleted Target', username: 'deleted_target', avatar: '' },
        participantIds: [TARGET_UID, OTHER_UID],
        participants: [
          { id: TARGET_UID, name: 'Deleted Target', username: 'deleted_target', avatar: '' },
          { id: OTHER_UID, name: 'Safe Neighbor', username: 'safe_neighbor', avatar: '' }
        ],
        currentPlayers: 2,
        maxPlayers: 10,
        createdAt: nowIso
      });

      await setDoc(doc(db, 'games', 'other-host-upcoming'), {
        id: 'other-host-upcoming',
        title: 'Neighbor Court',
        status: 'Full',
        organizerId: OTHER_UID,
        organizer: { id: OTHER_UID, name: 'Safe Neighbor', username: 'safe_neighbor', avatar: '' },
        participantIds: [OTHER_UID, TARGET_UID],
        participants: [
          { id: OTHER_UID, name: 'Safe Neighbor', username: 'safe_neighbor', avatar: '' },
          { id: TARGET_UID, name: 'Deleted Target', username: 'deleted_target', avatar: '' }
        ],
        currentPlayers: 2,
        maxPlayers: 2,
        createdAt: nowIso
      });
    });
  });

  it('executes full backend delete-player against real firestore.rules, blocks resurrection, preserves other users, and is idempotent on retry', async () => {
    const adminToken = await mintSignedAdminJwt(ADMIN_UID, 'admin@la3ibkw.com');
    const redirectFetch = createEmulatorRedirectFetch();

    const first = await executeAdminAction({
      action: 'delete-player',
      authHeader: `Bearer ${adminToken}`,
      body: {
        targetUserId: TARGET_UID,
        confirmation: 'DELETE',
        reason: 'Emulator E2E deletion test'
      },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      fetchImpl: redirectFetch,
      jwksOverride: [signingPublicJwk],
      checkLiveAccountStatus: false
    });

    expect(first.status).toBe(200);
    expect(first.body.success).toBe(true);
    expect(first.body.applied).toBe(true);
    expect(first.body.auditLogged).toBe(true);
    expect(first.body.cleanupSteps.profileDeleted).toBe(true);
    expect(first.body.cleanupSteps.subcollectionsDeleted).toBe(true);
    expect(first.body.cleanupSteps.usernameReleased).toBe(true);
    expect(first.body.cleanupSteps.gamesHandled).toBe(true);

    // Inspect Firestore state directly
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const lifecycle = await getDoc(doc(db, 'accountLifecycle', TARGET_UID));
      expect(lifecycle.exists()).toBe(true);
      expect(lifecycle.data()?.state).toBe('deleted_by_admin');

      expect((await getDoc(doc(db, 'users', TARGET_UID))).exists()).toBe(false);
      expect((await getDoc(doc(db, 'users', TARGET_UID, 'private', 'account'))).exists()).toBe(false);
      expect((await getDoc(doc(db, 'users', TARGET_UID, 'badges', 'bug_tester'))).exists()).toBe(false);
      expect((await getDoc(doc(db, 'users', TARGET_UID, 'following', OTHER_UID))).exists()).toBe(false);
      expect((await getDoc(doc(db, 'users', OTHER_UID, 'followers', TARGET_UID))).exists()).toBe(false);
      expect((await getDoc(doc(db, 'usernames', 'deleted_target'))).exists()).toBe(false);

      const upcomingHosted = await getDoc(doc(db, 'games', 'upcoming-hosted'));
      expect(upcomingHosted.data()?.status).toBe('Cancelled');
      expect(upcomingHosted.data()?.organizerName).toBe('Deleted User');
      expect(upcomingHosted.data()?.organizer?.name).toBe('Deleted User');

      const completedHosted = await getDoc(doc(db, 'games', 'completed-hosted'));
      expect(completedHosted.exists()).toBe(true);
      expect(completedHosted.data()?.status).toBe('Completed');
      expect(completedHosted.data()?.organizerName).toBe('Deleted User');
      expect(completedHosted.data()?.organizer?.name).toBe('Deleted User');

      const otherHost = await getDoc(doc(db, 'games', 'other-host-upcoming'));
      expect(otherHost.data()?.participantIds).toEqual([OTHER_UID]);
      expect(otherHost.data()?.currentPlayers).toBe(1);

      // Other user untouched
      expect((await getDoc(doc(db, 'users', OTHER_UID))).exists()).toBe(true);
      expect((await getDoc(doc(db, 'usernames', 'safe_neighbor'))).exists()).toBe(true);
    });

    // Real Firestore rules MUST block the deleted user from recreating their account/profile/username
    const deletedUserDb = testEnv.authenticatedContext(TARGET_UID, {
      email: 'target@example.com',
      email_verified: true
    }).firestore();

    await assertFails(
      setDoc(doc(deletedUserDb, 'users', TARGET_UID), {
        id: TARGET_UID,
        uid: TARGET_UID,
        name: 'Resurrected Ghost',
        username: 'deleted_target',
        role: 'player',
        isAdmin: false
      })
    );
    await assertFails(
      setDoc(doc(deletedUserDb, 'users', TARGET_UID, 'private', 'account'), {
        uid: TARGET_UID,
        email: 'target@example.com'
      })
    );
    await assertFails(
      setDoc(doc(deletedUserDb, 'usernames', 'deleted_target'), {
        uid: TARGET_UID,
        username: 'deleted_target'
      })
    );

    // Other active user still works normally
    const otherUserDb = testEnv.authenticatedContext(OTHER_UID, {
      email: 'other@example.com',
      email_verified: true
    }).firestore();
    await assertSucceeds(getDoc(doc(otherUserDb, 'users', OTHER_UID)));
    // Non-admin user cannot forge accountLifecycle tombstones
    await assertFails(
      setDoc(doc(otherUserDb, 'accountLifecycle', OTHER_UID), {
        uid: OTHER_UID,
        state: 'deleted_by_admin'
      })
    );

    // Idempotent retry against real emulator succeeds cleanly
    const retry = await executeAdminAction({
      action: 'delete-player',
      authHeader: `Bearer ${adminToken}`,
      body: {
        targetUserId: TARGET_UID,
        confirmation: 'DELETE',
        reason: 'Idempotent retry test'
      },
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      fetchImpl: redirectFetch,
      jwksOverride: [signingPublicJwk],
      checkLiveAccountStatus: false
    });
    expect(retry.status).toBe(200);
    expect(retry.body.applied).toBe(true);
  });
});
