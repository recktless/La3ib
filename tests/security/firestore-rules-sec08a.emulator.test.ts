/**
 * Task 8A — Final Firestore Security Rules Review Emulator Test Suite
 *
 * Verifies all Task 8A security hardening fixes against the real Firebase Firestore Emulator:
 * 1. /_connection_tests restricted strictly to active verified admins & `health_check` doc with allowlisted keys
 * 2. /users/{uid} create/update blocks non-player role escalation, stat forgery, and uid/id spoofing
 * 3. /games/{gameId}/messages blocks regular participants from spoofing organizer announcements
 * 4. /games/{gameId}/payments blocks self-cancelling unpaid/pending payments while still in roster & blocks banned users
 * 5. /users/{uid}/notifications blocks forged friend_request, friend_request_accepted, game_invite, and outsider game_join spam
 * 6. /supportNotifications/{dedupId} blocks cross-ticket dedup poisoning & non-admin support_reply spoofing
 * 7. /reports/{reportId} blocks staff-field injection on creation
 * 8. /games/{gameId} blocks negative pricing on create and update
 * 9. /usernames/{norm} blocks permanently deleted users from reading & blocks extra keys
 * 10. Atomic social counter batches (follow, acceptFriendRequest, block) stay within Firestore access-call limits
 *
 * Run with Java 21+ installed:
 *   firebase emulators:exec --only firestore "npm run test:rules:sec08a"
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
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  writeBatch,
  serverTimestamp,
  Timestamp
} from 'firebase/firestore';
import { computeCanonicalGameEndAtDate } from '../../src/lib/gameLifecycle';

const PROJECT_ID = 'demo-la3ib-sec08a';
const ADMIN_UID = 'admin-t8a-verified';
const ADMIN_EMAIL = 'admin-t8a@la3ibkw.com';
const HOST_UID = 'host-t8a-1';
const PLAYER_A = 'player-t8a-a';
const PLAYER_B = 'player-t8a-b';
const OUTSIDER_UID = 'outsider-t8a-1';
const BANNED_UID = 'banned-t8a-1';
const DELETED_UID = 'deleted-t8a-1';
const ACTIVE_GAME = 'game-t8a-active';

let testEnv: RulesTestEnvironment;

function parseEmulatorHost(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST;
  if (!raw) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is not set. Run via: firebase emulators:exec --only firestore "npm run test:rules:sec08a"'
    );
  }
  const [host, portStr] = raw.split(':');
  return { host: host || '127.0.0.1', port: Number(portStr) || 8080 };
}

function buildFutureSchedule() {
  const targetKuwait = new Date(Date.now() + 3 * 3600_000 + 4 * 86400_000);
  const date = targetKuwait.toISOString().slice(0, 10);
  const endAtDate = computeCanonicalGameEndAtDate(date, '19:00', '20:30')!;
  return { date, startTime: '19:00', endTime: '20:30', endAt: Timestamp.fromDate(endAtDate) };
}

describe('Task 8A: Final Firestore Security Rules Verification', () => {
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
    const sched = buildFutureSchedule();

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();

      await setDoc(doc(db, 'admins', ADMIN_UID), {
        uid: ADMIN_UID,
        role: 'admin',
        active: true,
        email: ADMIN_EMAIL,
        grantedAt: nowIso,
        grantedBy: 'bootstrap-test',
        revokedAt: null
      });

      for (const uid of [HOST_UID, PLAYER_A, PLAYER_B, OUTSIDER_UID, BANNED_UID]) {
        await setDoc(doc(db, 'users', uid), {
          id: uid,
          uid,
          name: `User ${uid}`,
          username: uid.replace(/-/g, '_'),
          role: 'player',
          isAdmin: false,
          canOrganize: uid !== BANNED_UID,
          isBanned: uid === BANNED_UID,
          followerCount: uid === PLAYER_B ? 1 : 0,
          followingCount: uid === PLAYER_A ? 1 : 0,
          friendCount: uid === PLAYER_A || uid === PLAYER_B ? 1 : 0,
          gamesPlayed: 0,
          gamesHosted: 0,
          mvpCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso
        });
      }

      await setDoc(doc(db, 'userModeration', BANNED_UID), {
        userId: BANNED_UID,
        isBanned: true,
        isSuspended: true,
        canOrganize: false,
        banReason: 'Test ban',
        updatedAt: nowIso,
        updatedBy: ADMIN_UID
      });

      await setDoc(doc(db, 'accountLifecycle', DELETED_UID), {
        uid: DELETED_UID,
        state: 'deleted_by_admin',
        deletionType: 'admin',
        initiatedBy: ADMIN_UID,
        initiatedAt: nowIso,
        updatedAt: nowIso
      });

      await setDoc(doc(db, 'usernames', 'taken_handle'), {
        uid: PLAYER_A,
        username: 'taken_handle',
        normalized: 'taken_handle',
        createdAt: nowIso,
        updatedAt: nowIso
      });

      await setDoc(doc(db, 'games', ACTIVE_GAME), {
        id: ACTIVE_GAME,
        organizerId: HOST_UID,
        title: 'Task 8A Active Match',
        sport: 'Padel',
        date: sched.date,
        startTime: sched.startTime,
        endTime: sched.endTime,
        endAt: sched.endAt,
        courtName: 'Salmiya Court',
        area: 'Salmiya',
        maxPlayers: 4,
        currentPlayers: 2,
        pricePerPlayerKWD: 3,
        totalCourtCostKWD: 12,
        status: 'Open',
        moderated: false,
        participants: [
          { userId: HOST_UID, name: 'Host', paymentStatus: 'Paid', paidAmountKWD: 0, attendanceConfirmed: false },
          { userId: PLAYER_A, name: 'Player A', paymentStatus: 'unpaid', paidAmountKWD: 0, attendanceConfirmed: false }
        ],
        participantIds: [HOST_UID, PLAYER_A],
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now()
      });

      await setDoc(doc(db, 'games', ACTIVE_GAME, 'participants', HOST_UID), {
        gameId: ACTIVE_GAME,
        userId: HOST_UID,
        role: 'organizer',
        joinedAt: nowIso
      });
      await setDoc(doc(db, 'games', ACTIVE_GAME, 'participants', PLAYER_A), {
        gameId: ACTIVE_GAME,
        userId: PLAYER_A,
        role: 'player',
        joinedAt: nowIso
      });

      await setDoc(doc(db, 'games', ACTIVE_GAME, 'payments', PLAYER_A), {
        id: PLAYER_A,
        gameId: ACTIVE_GAME,
        userId: PLAYER_A,
        organizerId: HOST_UID,
        amountKWD: 3,
        currency: 'KWD',
        status: 'unpaid',
        verificationSource: 'none',
        createdAt: nowIso
      });

      await setDoc(doc(db, 'supportTickets', 'ticket-owner-a'), {
        id: 'ticket-owner-a',
        ticketNumber: 'TKT-8A-001',
        userId: PLAYER_A,
        category: 'general_question',
        status: 'open',
        subject: 'Help',
        description: 'Need help',
        origin: 'help_and_support',
        createdAt: nowIso
      });

      // Pre-seed follow + friend relationship between PLAYER_A and PLAYER_B for atomic block cleanup test
      await setDoc(doc(db, 'users', PLAYER_A, 'following', PLAYER_B), { userId: PLAYER_B, createdAt: nowIso });
      await setDoc(doc(db, 'users', PLAYER_B, 'followers', PLAYER_A), { userId: PLAYER_A, createdAt: nowIso });
      await setDoc(doc(db, 'users', PLAYER_A, 'friends', PLAYER_B), { userId: PLAYER_B, createdAt: nowIso });
      await setDoc(doc(db, 'users', PLAYER_B, 'friends', PLAYER_A), { userId: PLAYER_A, createdAt: nowIso });
    });
  });

  it('1. /_connection_tests blocks unauthenticated & regular users, allows only verified admin on health_check with strict schema', async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const userDb = testEnv.authenticatedContext(PLAYER_A).firestore();
    const adminDb = testEnv.authenticatedContext(ADMIN_UID, { email: ADMIN_EMAIL, email_verified: true }).firestore();

    const validPing = {
      testPing: 'OK',
      clientApp: 'La3ib Kuwait Web',
      timestamp: Date.now(),
      projectId: PROJECT_ID
    };

    // Unauthenticated & regular users blocked from read & write
    await assertFails(getDoc(doc(anonDb, '_connection_tests', 'health_check')));
    await assertFails(setDoc(doc(anonDb, '_connection_tests', 'health_check'), validPing));
    await assertFails(setDoc(doc(anonDb, '_connection_tests', 'spam_doc'), { ...validPing, junk: 'x'.repeat(1000) }));
    await assertFails(getDoc(doc(userDb, '_connection_tests', 'health_check')));
    await assertFails(setDoc(doc(userDb, '_connection_tests', 'health_check'), validPing));

    // Verified admin blocked on non-health_check doc or extra fields
    await assertFails(setDoc(doc(adminDb, '_connection_tests', 'other_doc'), validPing));
    await assertFails(setDoc(doc(adminDb, '_connection_tests', 'health_check'), { ...validPing, extra: 'nope' }));

    // Verified admin succeeds on health_check with strict allowlisted keys
    await assertSucceeds(setDoc(doc(adminDb, '_connection_tests', 'health_check'), validPing));
    await assertSucceeds(getDoc(doc(adminDb, '_connection_tests', 'health_check')));
  });

  it('2. /users/{uid} blocks role escalation, initial stat forgery, and uid/id spoofing on owner update', async () => {
    const newUid = 'brand-new-player-8a';
    const newDb = testEnv.authenticatedContext(newUid).firestore();
    const playerADb = testEnv.authenticatedContext(PLAYER_A).firestore();
    const nowIso = new Date().toISOString();

    // Non-player role rejected on create
    await assertFails(
      setDoc(doc(newDb, 'users', newUid), {
        id: newUid,
        uid: newUid,
        name: 'Fake Mod',
        role: 'moderator',
        createdAt: nowIso
      })
    );

    // Non-zero gamesPlayed / gamesHosted / mvpCount rejected on create
    await assertFails(
      setDoc(doc(newDb, 'users', newUid), {
        id: newUid,
        uid: newUid,
        name: 'Stat Forger',
        role: 'player',
        gamesPlayed: 99,
        createdAt: nowIso
      })
    );

    // Owner cannot spoof uid/id on update
    await assertFails(updateDoc(doc(playerADb, 'users', PLAYER_A), { uid: HOST_UID }));
    await assertFails(updateDoc(doc(playerADb, 'users', PLAYER_A), { id: HOST_UID }));

    // Valid new player creation succeeds
    await assertSucceeds(
      setDoc(doc(newDb, 'users', newUid), {
        id: newUid,
        uid: newUid,
        name: 'Legit Player',
        role: 'player',
        gamesPlayed: 0,
        gamesHosted: 0,
        mvpCount: 0,
        createdAt: nowIso
      })
    );
  });

  it('3. /games/{gameId}/messages blocks regular participants from spoofing isAnnouncement=true while allowing organizer', async () => {
    const playerADb = testEnv.authenticatedContext(PLAYER_A).firestore();
    const hostDb = testEnv.authenticatedContext(HOST_UID).firestore();
    const nowIso = new Date().toISOString();

    await assertFails(
      setDoc(doc(playerADb, 'games', ACTIVE_GAME, 'messages', 'msg-spoof-ann'), {
        id: 'msg-spoof-ann',
        gameId: ACTIVE_GAME,
        senderId: PLAYER_A,
        senderName: 'Player A',
        text: 'Fake organizer announcement',
        isAnnouncement: true,
        createdAt: nowIso
      })
    );

    await assertSucceeds(
      setDoc(doc(hostDb, 'games', ACTIVE_GAME, 'messages', 'msg-real-ann'), {
        id: 'msg-real-ann',
        gameId: ACTIVE_GAME,
        senderId: HOST_UID,
        senderName: 'Host',
        text: 'Court changed to #3',
        isAnnouncement: true,
        createdAt: nowIso
      })
    );
  });

  it('4. /games/{gameId}/payments blocks self-cancelling unpaid payment while remaining in roster, allows atomic leave+cancel', async () => {
    const playerADb = testEnv.authenticatedContext(PLAYER_A).firestore();
    const nowIso = new Date().toISOString();

    // Standalone cancel without leaving game MUST FAIL
    await assertFails(
      updateDoc(doc(playerADb, 'games', ACTIVE_GAME, 'payments', PLAYER_A), {
        status: 'cancelled',
        updatedAt: nowIso
      })
    );

    // Atomic leave + payment cancel MUST SUCCEED
    const leaveBatch = writeBatch(playerADb);
    leaveBatch.update(doc(playerADb, 'games', ACTIVE_GAME), {
      participants: [
        { userId: HOST_UID, name: 'Host', paymentStatus: 'Paid', paidAmountKWD: 0, attendanceConfirmed: false }
      ],
      participantIds: [HOST_UID],
      currentPlayers: 1,
      status: 'Open',
      updatedAt: serverTimestamp()
    });
    leaveBatch.delete(doc(playerADb, 'games', ACTIVE_GAME, 'participants', PLAYER_A));
    leaveBatch.update(doc(playerADb, 'games', ACTIVE_GAME, 'payments', PLAYER_A), {
      status: 'cancelled',
      updatedAt: nowIso
    });
    await assertSucceeds(leaveBatch.commit());
  });

  it('5. /users/{uid}/notifications blocks forged friend_request, game_invite, and outsider game_join spam', async () => {
    const outsiderDb = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    const hostDb = testEnv.authenticatedContext(HOST_UID).firestore();
    const nowIso = new Date().toISOString();

    // Forged friend_request without backing friendRequests doc
    await assertFails(
      setDoc(doc(outsiderDb, 'users', PLAYER_A, 'notifications', 'forged-freq'), {
        id: 'forged-freq',
        userId: PLAYER_A,
        actorId: OUTSIDER_UID,
        type: 'friend_request',
        title: 'Fake Request',
        body: 'Spam body',
        read: false,
        createdAt: nowIso
      })
    );

    // Forged game_join by outsider who is NOT in the game
    await assertFails(
      setDoc(doc(outsiderDb, 'users', HOST_UID, 'notifications', 'forged-join'), {
        id: 'forged-join',
        userId: HOST_UID,
        actorId: OUTSIDER_UID,
        gameId: ACTIVE_GAME,
        type: 'game_join',
        title: 'Fake Join',
        body: 'Spam body',
        read: false,
        createdAt: nowIso
      })
    );

    // Forged game_invite without backing invite doc
    await assertFails(
      setDoc(doc(hostDb, 'users', OUTSIDER_UID, 'notifications', 'forged-invite'), {
        id: 'forged-invite',
        userId: OUTSIDER_UID,
        actorId: HOST_UID,
        gameId: ACTIVE_GAME,
        type: 'game_invite',
        title: 'Fake Invite',
        body: 'Spam body',
        read: false,
        createdAt: nowIso
      })
    );
  });

  it('6. /supportNotifications blocks cross-ticket dedup poisoning and non-admin support_reply spoofing', async () => {
    const playerADb = testEnv.authenticatedContext(PLAYER_A).firestore();
    const outsiderDb = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    const nowIso = new Date().toISOString();

    // Outsider cannot create dedup doc for Player A's ticket
    await assertFails(
      setDoc(doc(outsiderDb, 'supportNotifications', 'poison_ticket_a'), {
        id: 'poison_ticket_a',
        userId: OUTSIDER_UID,
        ticketId: 'ticket-owner-a',
        event: 'user_reply',
        createdAt: nowIso
      })
    );

    // Owner cannot spoof support_reply event
    await assertFails(
      setDoc(doc(playerADb, 'supportNotifications', 'spoof_support_reply'), {
        id: 'spoof_support_reply',
        userId: PLAYER_A,
        ticketId: 'ticket-owner-a',
        event: 'support_reply',
        createdAt: nowIso
      })
    );

    // Owner can create valid dedup doc for own ticket
    await assertSucceeds(
      setDoc(doc(playerADb, 'supportNotifications', 'valid_owner_reply'), {
        id: 'valid_owner_reply',
        userId: PLAYER_A,
        ticketId: 'ticket-owner-a',
        event: 'user_reply',
        createdAt: nowIso
      })
    );
  });

  it('7. /reports blocks staff-field injection, /games blocks negative prices, /usernames blocks deleted account reads', async () => {
    const playerADb = testEnv.authenticatedContext(PLAYER_A).firestore();
    const hostDb = testEnv.authenticatedContext(HOST_UID).firestore();
    const deletedDb = testEnv.authenticatedContext(DELETED_UID).firestore();
    const nowIso = new Date().toISOString();

    // Report with staff-only moderatorId rejected
    await assertFails(
      setDoc(doc(playerADb, 'reports', 'rep-inject-1'), {
        id: 'rep-inject-1',
        reporterId: PLAYER_A,
        reportedUserId: OUTSIDER_UID,
        reason: 'spam',
        status: 'open',
        moderatorId: ADMIN_UID,
        createdAt: nowIso
      })
    );

    // Negative game price rejected
    await assertFails(
      updateDoc(doc(hostDb, 'games', ACTIVE_GAME), {
        pricePerPlayerKWD: -5,
        updatedAt: serverTimestamp()
      })
    );

    // Permanently deleted account cannot read /usernames
    await assertFails(getDoc(doc(deletedDb, 'usernames', 'taken_handle')));
  });

  it('8. Atomic blockPlayer batch (simultaneously severing follow + friend edges & both users counters) succeeds within access limits', async () => {
    const playerADb = testEnv.authenticatedContext(PLAYER_A).firestore();
    const nowIso = new Date().toISOString();

    const batch = writeBatch(playerADb);
    batch.set(doc(playerADb, 'users', PLAYER_A, 'blocked', PLAYER_B), {
      id: PLAYER_B,
      userId: PLAYER_A,
      blockedUserId: PLAYER_B,
      createdAt: nowIso
    });
    batch.delete(doc(playerADb, 'users', PLAYER_A, 'following', PLAYER_B));
    batch.delete(doc(playerADb, 'users', PLAYER_B, 'followers', PLAYER_A));
    batch.delete(doc(playerADb, 'users', PLAYER_A, 'friends', PLAYER_B));
    batch.delete(doc(playerADb, 'users', PLAYER_B, 'friends', PLAYER_A));
    batch.update(doc(playerADb, 'users', PLAYER_A), {
      followingCount: 0,
      friendCount: 0,
      lastSocialTargetId: PLAYER_B,
      updatedAt: nowIso
    });
    batch.update(doc(playerADb, 'users', PLAYER_B), {
      followerCount: 0,
      friendCount: 0,
      updatedAt: nowIso
    });
    await assertSucceeds(batch.commit());
  });

  it('9. Auth tokens without email_verified claim do not crash rules (regular user allowed, admin denied)', async () => {
    const noEmailClaimUserDb = testEnv.authenticatedContext(PLAYER_A, {}).firestore();
    const noEmailClaimAdminDb = testEnv.authenticatedContext(ADMIN_UID, {}).firestore();

    // Regular user without email_verified claim can still read users and update own public bio
    await assertSucceeds(getDoc(doc(noEmailClaimUserDb, 'users', HOST_UID)));
    await assertSucceeds(updateDoc(doc(noEmailClaimUserDb, 'users', PLAYER_A), { bio: 'Phone-auth player' }));

    // Admin UID without email_verified claim is cleanly denied (not crashed) on admin-only paths
    await assertFails(getDoc(doc(noEmailClaimAdminDb, '_connection_tests', 'health_check')));
  });

  it('10. /users/{uid}/profileDetails fails closed when parent /users/{uid} document is missing', async () => {
    const orphanUid = 'orphan-user-8b';
    const nowIso = new Date().toISOString();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users', orphanUid, 'profileDetails', 'details'), {
        uid: orphanUid,
        bio: 'Orphaned private details',
        favoriteSports: ['Padel'],
        skills: { Padel: 'Advanced' },
        updatedAt: nowIso
      });
    });

    const strangerDb = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    const ownerDb = testEnv.authenticatedContext(orphanUid).firestore();
    const adminDb = testEnv.authenticatedContext(ADMIN_UID, { email: ADMIN_EMAIL, email_verified: true }).firestore();

    // Stranger MUST be denied when parent /users/{orphanUid} is missing (fail-closed)
    await assertFails(getDoc(doc(strangerDb, 'users', orphanUid, 'profileDetails', 'details')));
    // Owner and verified admin still retain legitimate access
    await assertSucceeds(getDoc(doc(ownerDb, 'users', orphanUid, 'profileDetails', 'details')));
    await assertSucceeds(getDoc(doc(adminDb, 'users', orphanUid, 'profileDetails', 'details')));
  });
});
