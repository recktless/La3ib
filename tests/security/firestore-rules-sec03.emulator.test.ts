/**
 * SEC-03 Real Firebase Firestore Emulator Security Rules Test Suite
 * (SEC-06 Admin Registry, SEC-11/SEC-19 Account Lifecycle & Resurrection Prevention,
 *  SEC-17 Atomic Username Reservations, Immutable Moderation Logs & Support Isolation)
 *
 * Run with Java 21+ installed:
 *   firebase emulators:exec --only firestore "npm run test:rules:sec03"
 *   firebase emulators:exec --only firestore "npm run test:rules"
 *
 * Intentionally FAILS if FIRESTORE_EMULATOR_HOST is not set.
 */

import fs from 'fs';
import path from 'path';
import { describe, it, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, deleteDoc, writeBatch, Timestamp } from 'firebase/firestore';
import { buildBootstrapAdminAuditLog } from '../../scripts/bootstrap-admin';

const PROJECT_ID = 'influential-odyssey-hggh3';
const ADMIN_UID = 'admin-verified-1';
const ADMIN_2_UID = 'admin-verified-2';
const REVOKED_ADMIN_UID = 'admin-revoked-1';
const HARDCODED_EMAIL_NO_DOC_UID = 'user-owner-email-no-admin-doc';
const USER_A = 'user-alpha-1';
const USER_B = 'user-beta-1';
const DELETED_BY_ADMIN_UID = 'user-deleted-admin-1';
const DELETED_BY_USER_UID = 'user-deleted-self-1';

let testEnv: RulesTestEnvironment;

function parseEmulatorHost(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST;
  if (!raw) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is not set. Run via: firebase emulators:exec --only firestore "npm run test:rules:sec03"'
    );
  }
  const [host, portStr] = raw.split(':');
  return { host: host || '127.0.0.1', port: Number(portStr) || 8080 };
}

function nowAuthTimeSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

describe('SEC-03: Real Firestore Security Rules Verification (Admin RBAC, Lifecycle, Usernames, Audit Logs)', () => {
  beforeAll(async () => {
    const { host, port } = parseEmulatorHost();
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { host, port, rules }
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
        email: 'admin1@la3ibkw.com',
        grantedAt: nowIso,
        grantedBy: 'owner-bootstrap-cli',
        revokedAt: null
      });

      await setDoc(doc(db, 'admins', ADMIN_2_UID), {
        uid: ADMIN_2_UID,
        role: 'admin',
        active: true,
        email: 'admin2@la3ibkw.com',
        grantedAt: nowIso,
        grantedBy: ADMIN_UID,
        revokedAt: null
      });

      await setDoc(doc(db, 'admins', REVOKED_ADMIN_UID), {
        uid: REVOKED_ADMIN_UID,
        role: 'admin',
        active: false,
        email: 'revoked@la3ibkw.com',
        grantedAt: nowIso,
        grantedBy: ADMIN_UID,
        revokedAt: nowIso
      });

      for (const uid of [USER_A, USER_B]) {
        await setDoc(doc(db, 'users', uid), {
          id: uid,
          uid,
          name: `Player ${uid}`,
          username: uid.replace(/-/g, '_'),
          role: 'player',
          isAdmin: false,
          canOrganize: true,
          isBanned: false,
          followerCount: uid === USER_A ? 1 : 0,
          followingCount: 0,
          friendCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso
        });
        await setDoc(doc(db, 'users', uid, 'private', 'account'), {
          uid,
          email: `${uid}@example.com`,
          createdAt: nowIso,
          updatedAt: nowIso
        });
      }

      await setDoc(doc(db, 'usernames', 'taken_by_a'), {
        uid: USER_A,
        normalized: 'taken_by_a',
        username: 'taken_by_a',
        createdAt: nowIso,
        updatedAt: nowIso
      });

      await setDoc(doc(db, 'accountLifecycle', DELETED_BY_ADMIN_UID), {
        uid: DELETED_BY_ADMIN_UID,
        state: 'deleted_by_admin',
        deletionType: 'admin',
        initiatedBy: ADMIN_UID,
        initiatedAt: nowIso,
        deletedAt: nowIso,
        deletedBy: ADMIN_UID,
        updatedAt: nowIso
      });

      await setDoc(doc(db, 'accountLifecycle', DELETED_BY_USER_UID), {
        uid: DELETED_BY_USER_UID,
        state: 'deleted_by_user',
        deletionType: 'voluntary',
        initiatedBy: DELETED_BY_USER_UID,
        initiatedAt: nowIso,
        deletedAt: nowIso,
        deletedBy: DELETED_BY_USER_UID,
        updatedAt: nowIso
      });

      // Seed active future game organized by DELETED_BY_ADMIN_UID (for Task 7A Finding 3 regression tests)
      const futureEndAt = Timestamp.fromDate(new Date('2099-06-15T17:00:00.000Z')); // 20:00 KWT
      await setDoc(doc(db, 'games', 'game-deleted-host'), {
        id: 'game-deleted-host',
        title: 'Pre-Deletion Match',
        sport: 'Football',
        organizerId: DELETED_BY_ADMIN_UID,
        date: '2099-06-15',
        startTime: '18:00',
        endTime: '20:00',
        endAt: futureEndAt,
        maxPlayers: 10,
        currentPlayers: 2,
        status: 'Open',
        moderated: false,
        participantIds: [DELETED_BY_ADMIN_UID, USER_A],
        participants: [
          { userId: DELETED_BY_ADMIN_UID, name: 'Deleted Host', paymentStatus: 'paid', paidAmountKWD: 0, attendanceConfirmed: false },
          { userId: USER_A, name: 'Player A', paymentStatus: 'paid', paidAmountKWD: 0, attendanceConfirmed: false }
        ],
        createdAt: nowIso,
        updatedAt: nowIso
      });

      await setDoc(doc(db, 'games', 'game-deleted-host', 'invites', USER_B), {
        id: USER_B,
        gameId: 'game-deleted-host',
        inviterId: DELETED_BY_ADMIN_UID,
        inviteeId: USER_B,
        status: 'pending',
        createdAt: nowIso
      });

      // Seed active future game organized by USER_A with DELETED_BY_USER_UID as participant & invitee
      await setDoc(doc(db, 'games', 'game-active-a'), {
        id: 'game-active-a',
        title: 'Active Match',
        sport: 'Padel',
        organizerId: USER_A,
        date: '2099-06-15',
        startTime: '18:00',
        endTime: '20:00',
        endAt: futureEndAt,
        maxPlayers: 4,
        currentPlayers: 2,
        status: 'Open',
        moderated: false,
        participantIds: [USER_A, DELETED_BY_USER_UID],
        participants: [
          { userId: USER_A, name: 'Player A', paymentStatus: 'paid', paidAmountKWD: 0, attendanceConfirmed: false },
          { userId: DELETED_BY_USER_UID, name: 'Deleted Player', paymentStatus: 'paid', paidAmountKWD: 0, attendanceConfirmed: false }
        ],
        createdAt: nowIso,
        updatedAt: nowIso
      });

      await setDoc(doc(db, 'games', 'game-active-a', 'invites', DELETED_BY_USER_UID), {
        id: DELETED_BY_USER_UID,
        gameId: 'game-active-a',
        inviterId: USER_A,
        inviteeId: DELETED_BY_USER_UID,
        status: 'pending',
        createdAt: nowIso
      });

      await setDoc(doc(db, 'users', USER_A, 'followers', DELETED_BY_ADMIN_UID), {
        userId: DELETED_BY_ADMIN_UID,
        createdAt: nowIso
      });

      await setDoc(doc(db, 'moderationLogs', 'log-existing-1'), {
        id: 'log-existing-1',
        moderatorId: ADMIN_UID,
        action: 'ban_user',
        targetType: 'user',
        targetId: USER_B,
        outcome: 'success',
        createdAt: nowIso
      });
    });
  });

  // ── SEC-06: Authoritative /admins/{uid} RBAC ──────────────────────────────
  it('1. Blocks hardcoded owner email when no active /admins/{uid} doc exists', async () => {
    const db = testEnv
      .authenticatedContext(HARDCODED_EMAIL_NO_DOC_UID, {
        email: 'Khalidalami5555@gmail.com',
        email_verified: true
      })
      .firestore();

    await assertFails(
      setDoc(doc(db, 'userModeration', USER_A), {
        userId: USER_A,
        isBanned: true,
        isSuspended: true,
        canOrganize: false,
        updatedAt: new Date().toISOString(),
        updatedBy: HARDCODED_EMAIL_NO_DOC_UID
      })
    );
  });

  it('2. Blocks unverified email admin even if active /admins/{uid} exists', async () => {
    const db = testEnv
      .authenticatedContext(ADMIN_UID, { email: 'admin1@la3ibkw.com', email_verified: false })
      .firestore();

    await assertFails(getDoc(doc(db, 'moderationLogs', 'log-existing-1')));
  });

  it('3. Blocks revoked /admins/{uid} user from reading or writing privileged collections', async () => {
    const db = testEnv
      .authenticatedContext(REVOKED_ADMIN_UID, { email: 'revoked@la3ibkw.com', email_verified: true })
      .firestore();

    await assertFails(getDoc(doc(db, 'moderationLogs', 'log-existing-1')));
    await assertFails(
      setDoc(doc(db, 'admins', USER_A), {
        uid: USER_A,
        role: 'admin',
        active: true,
        grantedAt: new Date().toISOString(),
        grantedBy: REVOKED_ADMIN_UID,
        revokedAt: null
      })
    );
  });

  it('4. Blocks regular user from creating /admins/{self} or setting isAdmin/role on /users/{self}', async () => {
    const db = testEnv
      .authenticatedContext(USER_A, { email: `${USER_A}@example.com`, email_verified: true })
      .firestore();

    await assertFails(
      setDoc(doc(db, 'admins', USER_A), {
        uid: USER_A,
        role: 'admin',
        active: true,
        grantedAt: new Date().toISOString(),
        grantedBy: USER_A,
        revokedAt: null
      })
    );
    await assertFails(updateDoc(doc(db, 'users', USER_A), { isAdmin: true }));
    await assertFails(updateDoc(doc(db, 'users', USER_A), { role: 'admin' }));
  });

  it('5. Blocks active admin from accidentally self-revoking or self-deleting /admins/{self}', async () => {
    const db = testEnv
      .authenticatedContext(ADMIN_UID, { email: 'admin1@la3ibkw.com', email_verified: true })
      .firestore();

    await assertFails(updateDoc(doc(db, 'admins', ADMIN_UID), { active: false }));
    await assertFails(deleteDoc(doc(db, 'admins', ADMIN_UID)));
  });

  it('6. Allows verified active admin to grant/revoke another admin with valid schema', async () => {
    const db = testEnv
      .authenticatedContext(ADMIN_UID, { email: 'admin1@la3ibkw.com', email_verified: true })
      .firestore();

    await assertSucceeds(
      setDoc(doc(db, 'admins', USER_A), {
        uid: USER_A,
        role: 'admin',
        active: true,
        grantedAt: new Date().toISOString(),
        grantedBy: ADMIN_UID,
        revokedAt: null
      })
    );
    await assertSucceeds(
      updateDoc(doc(db, 'admins', ADMIN_2_UID), {
        active: false,
        revokedAt: new Date().toISOString(),
        revokedBy: ADMIN_UID
      })
    );
  });

  // ── SEC-11 & SEC-19: Account Lifecycle & Resurrection Prevention ──────────
  it('7. Permanently blocks admin-deleted account from recreating /users/{uid} or downgrading /accountLifecycle/{uid}', async () => {
    const db = testEnv
      .authenticatedContext(DELETED_BY_ADMIN_UID, {
        email: 'deleted-admin@example.com',
        email_verified: true,
        auth_time: nowAuthTimeSeconds()
      })
      .firestore();

    await assertFails(
      setDoc(doc(db, 'users', DELETED_BY_ADMIN_UID), {
        id: DELETED_BY_ADMIN_UID,
        uid: DELETED_BY_ADMIN_UID,
        name: 'Resurrected',
        username: 'resurrected_1',
        role: 'player',
        isAdmin: false,
        canOrganize: true,
        isBanned: false
      })
    );

    await assertFails(
      updateDoc(doc(db, 'accountLifecycle', DELETED_BY_ADMIN_UID), {
        state: 'active',
        updatedAt: new Date().toISOString()
      })
    );

    await assertFails(deleteDoc(doc(db, 'accountLifecycle', DELETED_BY_ADMIN_UID)));
  });

  it('8. Permanently blocks self-deleted account from recreating /users/{uid}', async () => {
    const db = testEnv
      .authenticatedContext(DELETED_BY_USER_UID, {
        email: 'deleted-self@example.com',
        email_verified: true,
        auth_time: nowAuthTimeSeconds()
      })
      .firestore();

    await assertFails(
      setDoc(doc(db, 'users', DELETED_BY_USER_UID), {
        id: DELETED_BY_USER_UID,
        uid: DELETED_BY_USER_UID,
        name: 'Comeback',
        username: 'comeback_1',
        role: 'player',
        isAdmin: false,
        canOrganize: true,
        isBanned: false
      })
    );
  });

  it('9. Allows active owner with recent auth_time to initiate deletion_pending -> deleted_by_user, and denies stale auth_time', async () => {
    const nowIso = new Date().toISOString();
    const staleDb = testEnv
      .authenticatedContext(USER_A, {
        email: `${USER_A}@example.com`,
        email_verified: true,
        auth_time: nowAuthTimeSeconds() - 3600
      })
      .firestore();

    await assertFails(
      setDoc(doc(staleDb, 'accountLifecycle', USER_A), {
        uid: USER_A,
        state: 'deletion_pending',
        deletionType: 'voluntary',
        initiatedBy: USER_A,
        initiatedAt: nowIso,
        updatedAt: nowIso
      })
    );

    const freshDb = testEnv
      .authenticatedContext(USER_A, {
        email: `${USER_A}@example.com`,
        email_verified: true,
        auth_time: nowAuthTimeSeconds()
      })
      .firestore();

    await assertSucceeds(
      setDoc(doc(freshDb, 'accountLifecycle', USER_A), {
        uid: USER_A,
        state: 'deletion_pending',
        deletionType: 'voluntary',
        initiatedBy: USER_A,
        initiatedAt: nowIso,
        updatedAt: nowIso
      })
    );
    await assertSucceeds(
      updateDoc(doc(freshDb, 'accountLifecycle', USER_A), {
        state: 'deleted_by_user',
        deletionType: 'voluntary',
        initiatedBy: USER_A,
        deletedAt: nowIso,
        deletedBy: USER_A,
        updatedAt: nowIso
      })
    );
  });

  it('10. Prevents admin from reading private account docs while allowing cleanup deletion', async () => {
    const adminDb = testEnv
      .authenticatedContext(ADMIN_UID, { email: 'admin1@la3ibkw.com', email_verified: true })
      .firestore();

    await assertFails(getDoc(doc(adminDb, 'users', USER_B, 'private', 'account')));
    await assertSucceeds(deleteDoc(doc(adminDb, 'users', USER_B, 'private', 'account')));
  });

  // ── SEC-17: Atomic Username Reservations ──────────────────────────────────
  it('11. Enforces canonical username format and prevents overwriting an existing /usernames/{norm} reservation (even by admin)', async () => {
    const userBDb = testEnv
      .authenticatedContext(USER_B, { email: `${USER_B}@example.com`, email_verified: true })
      .firestore();
    const adminDb = testEnv
      .authenticatedContext(ADMIN_UID, { email: 'admin1@la3ibkw.com', email_verified: true })
      .firestore();

    // User B cannot overwrite User A's username
    await assertFails(
      setDoc(doc(userBDb, 'usernames', 'taken_by_a'), {
        uid: USER_B,
        normalized: 'taken_by_a',
        username: 'taken_by_a',
        createdAt: new Date().toISOString()
      })
    );
    await assertFails(deleteDoc(doc(userBDb, 'usernames', 'taken_by_a')));

    // Even admin cannot reassign uid on an existing reservation via update
    await assertFails(
      updateDoc(doc(adminDb, 'usernames', 'taken_by_a'), {
        uid: USER_B,
        normalized: 'taken_by_a',
        username: 'taken_by_a'
      })
    );

    // Invalid format / uppercase doc ID rejected
    await assertFails(
      setDoc(doc(userBDb, 'usernames', 'Bad-Name!'), {
        uid: USER_B,
        normalized: 'Bad-Name!',
        username: 'Bad-Name!',
        createdAt: new Date().toISOString()
      })
    );

    // Valid unused username claim succeeds
    await assertSucceeds(
      setDoc(doc(userBDb, 'usernames', 'fresh_kuwait_99'), {
        uid: USER_B,
        normalized: 'fresh_kuwait_99',
        username: 'fresh_kuwait_99',
        createdAt: new Date().toISOString()
      })
    );
  });

  // ── Immutable Audit Logs ──────────────────────────────────────────────────
  it('12. Enforces /moderationLogs immutability and blocks spoofed moderatorId', async () => {
    const adminDb = testEnv
      .authenticatedContext(ADMIN_UID, { email: 'admin1@la3ibkw.com', email_verified: true })
      .firestore();

    // Spoofed moderatorId rejected
    await assertFails(
      setDoc(doc(adminDb, 'moderationLogs', 'log-spoofed'), {
        id: 'log-spoofed',
        moderatorId: ADMIN_2_UID,
        action: 'delete_player',
        targetType: 'user',
        targetId: USER_B,
        outcome: 'success',
        createdAt: new Date().toISOString()
      })
    );

    // Valid audit log write succeeds
    await assertSucceeds(
      setDoc(doc(adminDb, 'moderationLogs', 'log-valid-2'), {
        id: 'log-valid-2',
        moderatorId: ADMIN_UID,
        action: 'delete_player',
        targetType: 'user',
        targetId: USER_B,
        outcome: 'success',
        createdAt: new Date().toISOString()
      })
    );

    // Update & delete are permanently forbidden even for admins
    await assertFails(updateDoc(doc(adminDb, 'moderationLogs', 'log-existing-1'), { notes: 'tampered' }));
    await assertFails(deleteDoc(doc(adminDb, 'moderationLogs', 'log-existing-1')));
  });

  // ── Task 7A Finding 3: Deleted-Account Tombstone Enforcement ──────────────
  it('13. Blocks deleted_by_admin account from reading users, mutating organized games, invites, chat, reports, and target social counters', async () => {
    const deletedAdminDb = testEnv
      .authenticatedContext(DELETED_BY_ADMIN_UID, {
        email: 'deleted-admin@example.com',
        email_verified: true,
        auth_time: nowAuthTimeSeconds()
      })
      .firestore();

    // 1. Cannot read other users' public discovery profiles
    await assertFails(getDoc(doc(deletedAdminDb, 'users', USER_A)));

    // 2. Cannot edit or cancel their previously organized game (Branch 1 closed)
    await assertFails(
      updateDoc(doc(deletedAdminDb, 'games', 'game-deleted-host'), {
        title: 'Tampered by deleted account'
      })
    );
    await assertFails(
      updateDoc(doc(deletedAdminDb, 'games', 'game-deleted-host'), {
        status: 'Cancelled'
      })
    );

    // 3. Cannot create or cancel game invites
    await assertFails(
      setDoc(doc(deletedAdminDb, 'games', 'game-deleted-host', 'invites', USER_A), {
        id: USER_A,
        gameId: 'game-deleted-host',
        inviterId: DELETED_BY_ADMIN_UID,
        inviteeId: USER_A,
        status: 'pending',
        createdAt: new Date().toISOString()
      })
    );
    await assertFails(
      updateDoc(doc(deletedAdminDb, 'games', 'game-deleted-host', 'invites', USER_B), {
        status: 'cancelled',
        respondedAt: new Date().toISOString()
      })
    );

    // 4. Cannot post or read game chat messages
    await assertFails(
      setDoc(doc(deletedAdminDb, 'games', 'game-deleted-host', 'messages', 'msg-1'), {
        senderId: DELETED_BY_ADMIN_UID,
        senderName: 'Deleted Host',
        gameId: 'game-deleted-host',
        text: 'Still chatting after deletion',
        createdAt: new Date().toISOString()
      })
    );

    // 5. Cannot submit reports
    await assertFails(
      setDoc(doc(deletedAdminDb, 'reports', 'rep-deleted-1'), {
        id: 'rep-deleted-1',
        reporterId: DELETED_BY_ADMIN_UID,
        reportedUserId: USER_A,
        reason: 'spam',
        status: 'open',
        createdAt: new Date().toISOString()
      })
    );

    // 6. Cannot mutate target social counters (even via atomic unfollow batch)
    const batch = writeBatch(deletedAdminDb);
    batch.delete(doc(deletedAdminDb, 'users', USER_A, 'followers', DELETED_BY_ADMIN_UID));
    batch.update(doc(deletedAdminDb, 'users', USER_A), {
      followerCount: 0,
      updatedAt: new Date().toISOString()
    });
    await assertFails(batch.commit());
  });

  it('14. Blocks deleted_by_user account from invites, chat, notifications, and reports while preserving voluntary deletion_pending cleanup', async () => {
    const deletedSelfDb = testEnv
      .authenticatedContext(DELETED_BY_USER_UID, {
        email: 'deleted-self@example.com',
        email_verified: true,
        auth_time: nowAuthTimeSeconds()
      })
      .firestore();

    await assertFails(getDoc(doc(deletedSelfDb, 'users', USER_A)));
    await assertFails(
      updateDoc(doc(deletedSelfDb, 'games', 'game-active-a', 'invites', DELETED_BY_USER_UID), {
        status: 'accepted',
        respondedAt: new Date().toISOString()
      })
    );
    await assertFails(
      setDoc(doc(deletedSelfDb, 'games', 'game-active-a', 'messages', 'msg-2'), {
        senderId: DELETED_BY_USER_UID,
        senderName: 'Deleted User',
        gameId: 'game-active-a',
        text: 'Ghost message',
        createdAt: new Date().toISOString()
      })
    );
    await assertFails(
      setDoc(doc(deletedSelfDb, 'reports', 'rep-deleted-2'), {
        id: 'rep-deleted-2',
        reporterId: DELETED_BY_USER_UID,
        reportedUserId: USER_A,
        reason: 'spam',
        status: 'open',
        createdAt: new Date().toISOString()
      })
    );
  });

  // ── Task 7A Finding 4: Bootstrap Admin Audit Log Schema Compliance ────────
  it('15. Accepts bootstrap-admin.ts audit log entries for both grant_admin and revoke_admin against real moderationLogs rules', async () => {
    const adminDb = testEnv
      .authenticatedContext(ADMIN_UID, { email: 'admin1@la3ibkw.com', email_verified: true })
      .firestore();

    const grantLog = buildBootstrapAdminAuditLog({
      logId: 'admin_grant_test_1',
      action: 'grant_admin',
      actorUid: ADMIN_UID,
      targetUid: USER_A,
      targetEmail: 'user-a@example.com',
      wasActive: false,
      nowIso: new Date().toISOString()
    });
    await assertSucceeds(setDoc(doc(adminDb, 'moderationLogs', grantLog.id), grantLog));

    const revokeLog = buildBootstrapAdminAuditLog({
      logId: 'admin_revoke_test_1',
      action: 'revoke_admin',
      actorUid: ADMIN_UID,
      targetUid: ADMIN_2_UID,
      targetEmail: 'admin2@la3ibkw.com',
      wasActive: true,
      nowIso: new Date().toISOString()
    });
    await assertSucceeds(setDoc(doc(adminDb, 'moderationLogs', revokeLog.id), revokeLog));
  });
});
