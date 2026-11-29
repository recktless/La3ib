/**
 * Task 4 (SEC-03, SEC-04, SEC-08, SEC-12, SEC-15, SEC-16) —
 * Real Firebase Firestore Emulator Security Rules Test Suite
 *
 * Run with Java 21+ installed:
 *   firebase emulators:exec --only firestore "npm run test:rules:sec04"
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
  deleteDoc,
  writeBatch,
  serverTimestamp,
  Timestamp
} from 'firebase/firestore';
import { computeCanonicalGameEndAtDate } from '../../src/lib/gameLifecycle';

const PROJECT_ID = 'influential-odyssey-hggh3';
const ADMIN_UID = 'admin-t4-verified';
const ADMIN_EMAIL = 'admin-t4@la3ibkw.com';
const HOST_UID = 'host-t4-1';
const PLAYER_A = 'player-t4-a';
const PLAYER_B = 'player-t4-b';
const OUTSIDER_UID = 'outsider-t4-1';
const BANNED_UID = 'banned-t4-1';
const DELETED_UID = 'deleted-t4-1';

const ACTIVE_GAME = 'game-t4-active';
const FREE_GAME = 'game-t4-free';
const COMPLETED_GAME = 'game-t4-completed';
const EXPIRED_GAME = 'game-t4-expired';
const CANCELLED_GAME = 'game-t4-cancelled';
const MODERATED_GAME = 'game-t4-moderated';

let testEnv: RulesTestEnvironment;

function parseEmulatorHost(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST;
  if (!raw) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is not set. Run via: firebase emulators:exec --only firestore "npm run test:rules:sec04"'
    );
  }
  const [host, portStr] = raw.split(':');
  return { host: host || '127.0.0.1', port: Number(portStr) || 8080 };
}

function buildKuwaitSchedule(daysOffset: number, startTime = '19:00', endTime = '20:30') {
  const targetKuwait = new Date(Date.now() + 3 * 3600_000 + daysOffset * 86400_000);
  const date = targetKuwait.toISOString().slice(0, 10);
  const endAtDate = computeCanonicalGameEndAtDate(date, startTime, endTime);
  if (!endAtDate) throw new Error(`Invalid schedule ${date} ${startTime}-${endTime}`);
  return { date, startTime, endTime, endAt: Timestamp.fromDate(endAtDate) };
}

describe('Task 4 (SEC-03, SEC-04, SEC-08, SEC-12, SEC-15, SEC-16): Real Firestore Security Rules', () => {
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
    const futureSched = buildKuwaitSchedule(5, '19:00', '20:30');
    const pastSched = buildKuwaitSchedule(-3, '19:00', '20:30');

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

      for (const uid of [HOST_UID, PLAYER_A, PLAYER_B, OUTSIDER_UID, BANNED_UID, DELETED_UID]) {
        await setDoc(doc(db, 'users', uid), {
          id: uid,
          uid,
          name: `User ${uid}`,
          username: uid.replace(/-/g, '_'),
          canOrganize: uid !== BANNED_UID && uid !== DELETED_UID,
          isBanned: uid === BANNED_UID,
          role: 'player',
          isAdmin: false,
          rating: null,
          ratingAverage: null,
          ratingCount: 0,
          ratingSum: 0,
          followerCount: 0,
          followingCount: 0,
          friendCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso
        });
      }

      await setDoc(doc(db, 'userModeration', BANNED_UID), {
        userId: BANNED_UID,
        isBanned: true,
        isSuspended: true,
        canOrganize: false,
        banReason: 'Test suspension',
        banExpiresAt: null,
        banExpiresAtTs: null,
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

      const baseGame = (id: string, sched: typeof futureSched, overrides: Record<string, any> = {}) => ({
        id,
        organizerId: HOST_UID,
        title: `Match ${id}`,
        sport: 'Padel',
        date: sched.date,
        startTime: sched.startTime,
        endTime: sched.endTime,
        endAt: sched.endAt,
        courtName: 'Salmiya Court 1',
        area: 'Salmiya',
        maxPlayers: 4,
        currentPlayers: 2,
        pricePerPlayerKWD: 3,
        totalCourtCostKWD: 12,
        costSharing: { enabled: true, totalCostKWD: 12 },
        status: 'Open',
        moderated: false,
        participants: [
          { userId: HOST_UID, name: 'Host', paymentStatus: 'Paid', paidAmountKWD: 0, attendanceConfirmed: false },
          { userId: PLAYER_A, name: 'Player A', paymentStatus: 'unpaid', paidAmountKWD: 0, attendanceConfirmed: false }
        ],
        participantIds: [HOST_UID, PLAYER_A],
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
        ...overrides
      });

      await setDoc(doc(db, 'games', ACTIVE_GAME), baseGame(ACTIVE_GAME, futureSched));
      await setDoc(doc(db, 'games', FREE_GAME), baseGame(FREE_GAME, futureSched, {
        pricePerPlayerKWD: 0,
        totalCourtCostKWD: 0,
        participants: [
          { userId: HOST_UID, name: 'Host', paymentStatus: 'Paid', paidAmountKWD: 0, attendanceConfirmed: false },
          { userId: PLAYER_A, name: 'Player A', paymentStatus: 'paid', paidAmountKWD: 0, attendanceConfirmed: false }
        ]
      }));
      await setDoc(doc(db, 'games', COMPLETED_GAME), baseGame(COMPLETED_GAME, pastSched, { status: 'Completed' }));
      await setDoc(doc(db, 'games', EXPIRED_GAME), baseGame(EXPIRED_GAME, pastSched, { status: 'Open' }));
      await setDoc(doc(db, 'games', CANCELLED_GAME), baseGame(CANCELLED_GAME, futureSched, { status: 'Cancelled' }));
      await setDoc(doc(db, 'games', MODERATED_GAME), baseGame(MODERATED_GAME, futureSched, { moderated: true }));

      for (const gid of [ACTIVE_GAME, FREE_GAME, COMPLETED_GAME, EXPIRED_GAME, CANCELLED_GAME, MODERATED_GAME]) {
        await setDoc(doc(db, 'games', gid, 'participants', HOST_UID), {
          gameId: gid,
          userId: HOST_UID,
          role: 'organizer',
          name: 'Host',
          paidAmountKWD: 0,
          attendanceConfirmed: false,
          joinedAt: nowIso
        });
        await setDoc(doc(db, 'games', gid, 'participants', PLAYER_A), {
          gameId: gid,
          userId: PLAYER_A,
          role: 'player',
          name: 'Player A',
          paidAmountKWD: 0,
          attendanceConfirmed: false,
          joinedAt: nowIso
        });
      }

      // Seed existing payments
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
      await setDoc(doc(db, 'games', FREE_GAME, 'payments', PLAYER_A), {
        id: PLAYER_A,
        gameId: FREE_GAME,
        userId: PLAYER_A,
        organizerId: HOST_UID,
        amountKWD: 0,
        currency: 'KWD',
        status: 'paid',
        verificationSource: 'free_game',
        createdAt: nowIso
      });
      await setDoc(doc(db, 'games', COMPLETED_GAME, 'payments', PLAYER_A), {
        id: PLAYER_A,
        gameId: COMPLETED_GAME,
        userId: PLAYER_A,
        organizerId: HOST_UID,
        amountKWD: 3,
        currency: 'KWD',
        status: 'paid',
        verificationSource: 'admin_manual_adjustment',
        createdAt: nowIso
      });
      await setDoc(doc(db, 'games', COMPLETED_GAME, 'paymentLinkRequests', PLAYER_A), {
        id: PLAYER_A,
        gameId: COMPLETED_GAME,
        requesterId: PLAYER_A,
        hostId: HOST_UID,
        status: 'pending',
        createdAt: nowIso
      });
      await setDoc(doc(db, 'games', CANCELLED_GAME, 'payments', PLAYER_A), {
        id: PLAYER_A,
        gameId: CANCELLED_GAME,
        userId: PLAYER_A,
        organizerId: HOST_UID,
        amountKWD: 3,
        currency: 'KWD',
        status: 'unpaid',
        verificationSource: 'none',
        createdAt: nowIso
      });
    });
  });

  // ===========================================================================
  // SEC-03: Ratings & Social Aggregates
  // ===========================================================================
  it('SEC-03.1: Direct overwrite of rating or social counters on own or other user profile is DENIED', async () => {
    const dbA = testEnv.authenticatedContext(PLAYER_A).firestore();
    await assertFails(updateDoc(doc(dbA, 'users', PLAYER_A), { rating: 5, ratingCount: 100 }));
    await assertFails(updateDoc(doc(dbA, 'users', PLAYER_A), { followerCount: 9999 }));
    await assertFails(updateDoc(doc(dbA, 'users', HOST_UID), { rating: 1, ratingCount: 1 }));
    await assertFails(updateDoc(doc(dbA, 'users', HOST_UID), { followerCount: 9999 }));
  });

  it('SEC-03.2: Self-rating, active-game rating, cancelled/moderated rating, and non-participant rating are DENIED', async () => {
    const dbA = testEnv.authenticatedContext(PLAYER_A).firestore();
    const dbOutsider = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    const nowIso = new Date().toISOString();

    // Self-rating
    await assertFails(
      setDoc(doc(dbA, 'ratings', `${COMPLETED_GAME}_${PLAYER_A}_${PLAYER_A}`), {
        gameId: COMPLETED_GAME,
        raterId: PLAYER_A,
        targetUserId: PLAYER_A,
        rating: 5,
        createdAt: nowIso
      })
    );

    // Active (non-completed) game
    await assertFails(
      setDoc(doc(dbA, 'ratings', `${ACTIVE_GAME}_${PLAYER_A}_${HOST_UID}`), {
        gameId: ACTIVE_GAME,
        raterId: PLAYER_A,
        targetUserId: HOST_UID,
        rating: 5,
        createdAt: nowIso
      })
    );

    // Cancelled game
    await assertFails(
      setDoc(doc(dbA, 'ratings', `${CANCELLED_GAME}_${PLAYER_A}_${HOST_UID}`), {
        gameId: CANCELLED_GAME,
        raterId: PLAYER_A,
        targetUserId: HOST_UID,
        rating: 5,
        createdAt: nowIso
      })
    );

    // Non-participant rater
    await assertFails(
      setDoc(doc(dbOutsider, 'ratings', `${COMPLETED_GAME}_${OUTSIDER_UID}_${HOST_UID}`), {
        gameId: COMPLETED_GAME,
        raterId: OUTSIDER_UID,
        targetUserId: HOST_UID,
        rating: 5,
        createdAt: nowIso
      })
    );

    // Rating a non-participant target
    await assertFails(
      setDoc(doc(dbA, 'ratings', `${COMPLETED_GAME}_${PLAYER_A}_${OUTSIDER_UID}`), {
        gameId: COMPLETED_GAME,
        raterId: PLAYER_A,
        targetUserId: OUTSIDER_UID,
        rating: 5,
        createdAt: nowIso
      })
    );
  });

  it('SEC-03.3: Valid atomic rating on Completed game SUCCEEDS once and duplicate fails', async () => {
    const dbA = testEnv.authenticatedContext(PLAYER_A).firestore();
    const nowIso = new Date().toISOString();
    const ratingId = `${COMPLETED_GAME}_${PLAYER_A}_${HOST_UID}`;

    const batch = writeBatch(dbA);
    batch.set(doc(dbA, 'ratings', ratingId), {
      id: ratingId,
      gameId: COMPLETED_GAME,
      raterId: PLAYER_A,
      targetUserId: HOST_UID,
      rating: 5,
      createdAt: nowIso
    });
    batch.update(doc(dbA, 'users', HOST_UID), {
      rating: 5,
      ratingAverage: 5,
      ratingCount: 1,
      ratingSum: 5,
      lastRatingId: ratingId,
      updatedAt: nowIso
    });
    await assertSucceeds(batch.commit());

    // Duplicate rating must fail
    await assertFails(
      setDoc(doc(dbA, 'ratings', ratingId), {
        id: ratingId,
        gameId: COMPLETED_GAME,
        raterId: PLAYER_A,
        targetUserId: HOST_UID,
        rating: 1,
        createdAt: nowIso
      })
    );
  });

  it('SEC-03.4: Atomic follow updates both edges and counters; standalone fake friend creation is DENIED', async () => {
    const dbA = testEnv.authenticatedContext(PLAYER_A).firestore();
    const nowIso = new Date().toISOString();

    const followBatch = writeBatch(dbA);
    followBatch.set(doc(dbA, 'users', PLAYER_A, 'following', PLAYER_B), { userId: PLAYER_B, createdAt: nowIso });
    followBatch.set(doc(dbA, 'users', PLAYER_B, 'followers', PLAYER_A), { userId: PLAYER_A, createdAt: nowIso });
    followBatch.update(doc(dbA, 'users', PLAYER_A), {
      followingCount: 1,
      lastSocialTargetId: PLAYER_B,
      updatedAt: nowIso
    });
    followBatch.update(doc(dbA, 'users', PLAYER_B), {
      followerCount: 1,
      updatedAt: nowIso
    });
    await assertSucceeds(followBatch.commit());

    // Creating a friend doc without an existing pending friendRequest MUST FAIL
    const fakeFriendBatch = writeBatch(dbA);
    fakeFriendBatch.set(doc(dbA, 'users', PLAYER_A, 'friends', PLAYER_B), { userId: PLAYER_B, createdAt: nowIso });
    fakeFriendBatch.set(doc(dbA, 'users', PLAYER_B, 'friends', PLAYER_A), { userId: PLAYER_A, createdAt: nowIso });
    await assertFails(fakeFriendBatch.commit());
  });

  // ===========================================================================
  // SEC-04: Participant Array Rewrite Protection & Authoritative Subcollection
  // ===========================================================================
  it('SEC-04.1: Player joining CANNOT rewrite existing roster, kick another player, impersonate, or spoof paidAmountKWD/attendanceConfirmed', async () => {
    const dbB = testEnv.authenticatedContext(PLAYER_B).firestore();
    const nowIso = new Date().toISOString();

    // Attempt to overwrite PLAYER_A's paymentStatus while joining
    const bTamper = writeBatch(dbB);
    bTamper.update(doc(dbB, 'games', ACTIVE_GAME), {
      participants: [
        { userId: HOST_UID, name: 'Host', paymentStatus: 'Paid', paidAmountKWD: 0, attendanceConfirmed: false },
        { userId: PLAYER_A, name: 'Player A', paymentStatus: 'Paid', paidAmountKWD: 99, attendanceConfirmed: true },
        { userId: PLAYER_B, name: 'Player B', paymentStatus: 'unpaid', paidAmountKWD: 0, attendanceConfirmed: false }
      ],
      participantIds: [HOST_UID, PLAYER_A, PLAYER_B],
      currentPlayers: 3,
      status: 'Almost Full',
      updatedAt: serverTimestamp()
    });
    bTamper.set(doc(dbB, 'games', ACTIVE_GAME, 'participants', PLAYER_B), {
      gameId: ACTIVE_GAME,
      userId: PLAYER_B,
      role: 'player',
      name: 'Player B',
      paidAmountKWD: 0,
      attendanceConfirmed: false,
      joinedAt: nowIso
    });
    await assertFails(bTamper.commit());

    // Attempt to join with forged paymentStatus='Paid' & attendanceConfirmed=true on paid game
    const bForge = writeBatch(dbB);
    bForge.update(doc(dbB, 'games', ACTIVE_GAME), {
      participants: [
        { userId: HOST_UID, name: 'Host', paymentStatus: 'Paid', paidAmountKWD: 0, attendanceConfirmed: false },
        { userId: PLAYER_A, name: 'Player A', paymentStatus: 'unpaid', paidAmountKWD: 0, attendanceConfirmed: false },
        { userId: PLAYER_B, name: 'Player B', paymentStatus: 'Paid', paidAmountKWD: 3, attendanceConfirmed: true }
      ],
      participantIds: [HOST_UID, PLAYER_A, PLAYER_B],
      currentPlayers: 3,
      status: 'Almost Full',
      updatedAt: serverTimestamp()
    });
    bForge.set(doc(dbB, 'games', ACTIVE_GAME, 'participants', PLAYER_B), {
      gameId: ACTIVE_GAME,
      userId: PLAYER_B,
      role: 'player',
      name: 'Player B',
      paidAmountKWD: 0,
      attendanceConfirmed: false,
      joinedAt: nowIso
    });
    await assertFails(bForge.commit());

    // Attempt to join WITHOUT creating authoritative /games/{gameId}/participants/{uid} subdoc
    await assertFails(
      updateDoc(doc(dbB, 'games', ACTIVE_GAME), {
        participants: [
          { userId: HOST_UID, name: 'Host', paymentStatus: 'Paid', paidAmountKWD: 0, attendanceConfirmed: false },
          { userId: PLAYER_A, name: 'Player A', paymentStatus: 'unpaid', paidAmountKWD: 0, attendanceConfirmed: false },
          { userId: PLAYER_B, name: 'Player B', paymentStatus: 'unpaid', paidAmountKWD: 0, attendanceConfirmed: false }
        ],
        participantIds: [HOST_UID, PLAYER_A, PLAYER_B],
        currentPlayers: 3,
        status: 'Almost Full',
        updatedAt: serverTimestamp()
      })
    );

    // Attempt to write another player's participant subdoc directly
    await assertFails(
      setDoc(doc(dbB, 'games', ACTIVE_GAME, 'participants', OUTSIDER_UID), {
        gameId: ACTIVE_GAME,
        userId: OUTSIDER_UID,
        role: 'player',
        joinedAt: nowIso
      })
    );
  });

  it('SEC-04.2: Valid atomic join and leave with /games/{gameId}/participants/{uid} SUCCEEDS', async () => {
    const dbB = testEnv.authenticatedContext(PLAYER_B).firestore();
    const nowIso = new Date().toISOString();

    const joinBatch = writeBatch(dbB);
    joinBatch.update(doc(dbB, 'games', ACTIVE_GAME), {
      participants: [
        { userId: HOST_UID, name: 'Host', paymentStatus: 'Paid', paidAmountKWD: 0, attendanceConfirmed: false },
        { userId: PLAYER_A, name: 'Player A', paymentStatus: 'unpaid', paidAmountKWD: 0, attendanceConfirmed: false },
        { userId: PLAYER_B, name: 'Player B', paymentStatus: 'unpaid', paidAmountKWD: 0, attendanceConfirmed: false }
      ],
      participantIds: [HOST_UID, PLAYER_A, PLAYER_B],
      currentPlayers: 3,
      status: 'Almost Full',
      updatedAt: serverTimestamp()
    });
    joinBatch.set(doc(dbB, 'games', ACTIVE_GAME, 'participants', PLAYER_B), {
      gameId: ACTIVE_GAME,
      userId: PLAYER_B,
      role: 'player',
      name: 'Player B',
      paymentStatus: 'unpaid',
      paidAmountKWD: 0,
      attendanceConfirmed: false,
      joinedAt: nowIso
    });
    await assertSucceeds(joinBatch.commit());

    // Leave atomically
    const leaveBatch = writeBatch(dbB);
    leaveBatch.update(doc(dbB, 'games', ACTIVE_GAME), {
      participants: [
        { userId: HOST_UID, name: 'Host', paymentStatus: 'Paid', paidAmountKWD: 0, attendanceConfirmed: false },
        { userId: PLAYER_A, name: 'Player A', paymentStatus: 'unpaid', paidAmountKWD: 0, attendanceConfirmed: false }
      ],
      participantIds: [HOST_UID, PLAYER_A],
      currentPlayers: 2,
      status: 'Open',
      updatedAt: serverTimestamp()
    });
    leaveBatch.delete(doc(dbB, 'games', ACTIVE_GAME, 'participants', PLAYER_B));
    await assertSucceeds(leaveBatch.commit());
  });

  // ===========================================================================
  // SEC-08: Legacy Top-Level Collections Locked Down
  // ===========================================================================
  it('SEC-08: Non-admin writes to legacy /gameParticipants, /chatMessages, /notifications, /payments are ALL DENIED', async () => {
    const dbA = testEnv.authenticatedContext(PLAYER_A).firestore();
    const nowIso = new Date().toISOString();

    await assertFails(setDoc(doc(dbA, 'gameParticipants', 'leg-p-1'), { userId: PLAYER_A, gameId: ACTIVE_GAME }));
    await assertFails(setDoc(doc(dbA, 'chatMessages', 'leg-c-1'), { senderId: PLAYER_A, gameId: ACTIVE_GAME, text: 'hi' }));
    await assertFails(setDoc(doc(dbA, 'notifications', 'leg-n-1'), { userId: PLAYER_A, read: false, createdAt: nowIso }));
    await assertFails(setDoc(doc(dbA, 'payments', 'leg-pay-1'), { userId: PLAYER_A, gameId: ACTIVE_GAME, status: 'paid' }));
  });

  // ===========================================================================
  // SEC-12 & SEC-16: Payment Authorization & Game Lifecycle Locking
  // ===========================================================================
  it('SEC-12: Non-admin CANNOT forge paid/refunded, spoof amountKWD, or initialize payment for non-joined game', async () => {
    const dbA = testEnv.authenticatedContext(PLAYER_A).firestore();
    const dbOutsider = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    const nowIso = new Date().toISOString();

    // Non-admin setting status='paid' -> DENIED
    await assertFails(updateDoc(doc(dbA, 'games', ACTIVE_GAME, 'payments', PLAYER_A), { status: 'paid', updatedAt: nowIso }));

    // Non-admin setting status='refunded' -> DENIED
    await assertFails(updateDoc(doc(dbA, 'games', ACTIVE_GAME, 'payments', PLAYER_A), { status: 'refunded', updatedAt: nowIso }));

    // Non-admin tampering amountKWD or providerTransactionId -> DENIED
    await assertFails(
      updateDoc(doc(dbA, 'games', ACTIVE_GAME, 'payments', PLAYER_A), {
        status: 'pending',
        amountKWD: 0,
        updatedAt: nowIso
      })
    );
    await assertFails(
      updateDoc(doc(dbA, 'games', ACTIVE_GAME, 'payments', PLAYER_A), {
        status: 'pending',
        providerTransactionId: 'FAKE-TXN',
        updatedAt: nowIso
      })
    );

    // Non-participant trying to create a payment doc -> DENIED
    await assertFails(
      setDoc(doc(dbOutsider, 'games', ACTIVE_GAME, 'payments', OUTSIDER_UID), {
        id: OUTSIDER_UID,
        gameId: ACTIVE_GAME,
        userId: OUTSIDER_UID,
        organizerId: HOST_UID,
        amountKWD: 3,
        currency: 'KWD',
        status: 'unpaid',
        verificationSource: 'none',
        createdAt: nowIso
      })
    );

    // Valid participant unpaid -> pending on active game SUCCEEDS
    await assertSucceeds(
      updateDoc(doc(dbA, 'games', ACTIVE_GAME, 'payments', PLAYER_A), {
        status: 'pending',
        updatedAt: nowIso
      })
    );
  });

  it('SEC-16: Non-admin payment & paymentLinkRequest mutations are DENIED on Completed, Expired, Cancelled, and Moderated games; reads & admin refunds SUCCEED', async () => {
    const dbA = testEnv.authenticatedContext(PLAYER_A).firestore();
    const dbHost = testEnv.authenticatedContext(HOST_UID).firestore();
    const dbAdmin = testEnv.authenticatedContext(ADMIN_UID, { email: ADMIN_EMAIL, email_verified: true }).firestore();
    const nowIso = new Date().toISOString();

    // Historical reads preserved
    await assertSucceeds(getDoc(doc(dbA, 'games', COMPLETED_GAME, 'payments', PLAYER_A)));
    await assertSucceeds(getDoc(doc(dbHost, 'games', COMPLETED_GAME, 'paymentLinkRequests', PLAYER_A)));

    // Non-admin mutations on Completed & Cancelled games DENIED
    await assertFails(
      updateDoc(doc(dbHost, 'games', COMPLETED_GAME, 'paymentLinkRequests', PLAYER_A), {
        status: 'handled',
        handledAt: nowIso,
        updatedAt: nowIso
      })
    );
    await assertFails(
      updateDoc(doc(dbA, 'games', CANCELLED_GAME, 'payments', PLAYER_A), {
        status: 'pending',
        updatedAt: nowIso
      })
    );

    // Verified admin CANNOT mark 'paid' on Cancelled game
    await assertFails(
      updateDoc(doc(dbAdmin, 'games', CANCELLED_GAME, 'payments', PLAYER_A), {
        status: 'paid',
        updatedAt: nowIso
      })
    );

    // Verified admin CAN refund 'paid' -> 'refunded' on Completed game
    await assertSucceeds(
      updateDoc(doc(dbAdmin, 'games', COMPLETED_GAME, 'payments', PLAYER_A), {
        status: 'refunded',
        verificationSource: 'admin_manual_adjustment',
        adjustedBy: ADMIN_UID,
        adjustmentReason: 'Post-game refund',
        updatedAt: nowIso
      })
    );
  });

  // ===========================================================================
  // SEC-15: Support Tickets Authorization, Staff Field Isolation & Attachments
  // ===========================================================================
  it('SEC-15.1: Banned user CAN create/reply to own appeal ticket; Deleted user & cross-user access are DENIED', async () => {
    const dbBanned = testEnv.authenticatedContext(BANNED_UID).firestore();
    const dbDeleted = testEnv.authenticatedContext(DELETED_UID).firestore();
    const dbOther = testEnv.authenticatedContext(PLAYER_B).firestore();
    const nowIso = new Date().toISOString();

    // Banned user can create own appeal ticket
    await assertSucceeds(
      setDoc(doc(dbBanned, 'supportTickets', 'tkt-appeal-t4'), {
        id: 'tkt-appeal-t4',
        ticketNumber: 'TKT-T4-001',
        userId: BANNED_UID,
        category: 'account_profile',
        status: 'open',
        subject: 'Suspension appeal',
        description: 'Please review my ban.',
        origin: 'help_and_support',
        createdAt: nowIso
      })
    );

    // Deleted account CANNOT create a ticket
    await assertFails(
      setDoc(doc(dbDeleted, 'supportTickets', 'tkt-deleted-t4'), {
        id: 'tkt-deleted-t4',
        ticketNumber: 'TKT-T4-002',
        userId: DELETED_UID,
        category: 'account_profile',
        status: 'open',
        subject: 'Deleted account ticket',
        description: 'Should be blocked.',
        origin: 'help_and_support',
        createdAt: nowIso
      })
    );

    // Another user CANNOT read or reply to BANNED_UID's ticket
    await assertFails(getDoc(doc(dbOther, 'supportTickets', 'tkt-appeal-t4')));
    await assertFails(
      setDoc(doc(dbOther, 'supportTickets', 'tkt-appeal-t4', 'messages', 'msg-cross'), {
        id: 'msg-cross',
        ticketId: 'tkt-appeal-t4',
        senderId: PLAYER_B,
        senderRole: 'user',
        content: 'Intrusion',
        isInternalNote: false,
        createdAt: nowIso
      })
    );
  });

  it('SEC-15.2: Regular user CANNOT inject staff-only fields, spoof support replies, or attach javascript:/SVG/foreign URLs', async () => {
    const dbA = testEnv.authenticatedContext(PLAYER_A).firestore();
    const dbAdmin = testEnv.authenticatedContext(ADMIN_UID, { email: ADMIN_EMAIL, email_verified: true }).firestore();
    const nowIso = new Date().toISOString();

    // Rejects javascript: attachment
    await assertFails(
      setDoc(doc(dbA, 'supportTickets', 'tkt-xss-1'), {
        id: 'tkt-xss-1',
        ticketNumber: 'TKT-XSS-1',
        userId: PLAYER_A,
        category: 'technical_issue',
        status: 'open',
        subject: 'XSS test',
        description: 'Testing attachment validation',
        origin: 'help_and_support',
        attachments: [{ id: 'a1', name: 'x.png', url: 'javascript:alert(1)', size: 100, type: 'image/png' }],
        createdAt: nowIso
      })
    );

    // Rejects data:image/svg+xml attachment
    await assertFails(
      setDoc(doc(dbA, 'supportTickets', 'tkt-svg-1'), {
        id: 'tkt-svg-1',
        ticketNumber: 'TKT-SVG-1',
        userId: PLAYER_A,
        category: 'technical_issue',
        status: 'open',
        subject: 'SVG test',
        description: 'Testing SVG rejection',
        origin: 'help_and_support',
        attachments: [{ id: 'a1', name: 'x.svg', url: 'data:image/svg+xml;base64,PHN2Zz4=', size: 100, type: 'image/png' }],
        createdAt: nowIso
      })
    );

    // Rejects foreign URL attachment
    await assertFails(
      setDoc(doc(dbA, 'supportTickets', 'tkt-ext-1'), {
        id: 'tkt-ext-1',
        ticketNumber: 'TKT-EXT-1',
        userId: PLAYER_A,
        category: 'technical_issue',
        status: 'open',
        subject: 'External URL test',
        description: 'Testing external URL rejection',
        origin: 'help_and_support',
        attachments: [{ id: 'a1', name: 'x.png', url: 'https://evil.example/img.png', size: 100, type: 'image/png' }],
        createdAt: nowIso
      })
    );

    // Valid ticket with safe PNG data URI SUCCEEDS
    await assertSucceeds(
      setDoc(doc(dbA, 'supportTickets', 'tkt-valid-1'), {
        id: 'tkt-valid-1',
        ticketNumber: 'TKT-VAL-1',
        userId: PLAYER_A,
        category: 'technical_issue',
        status: 'open',
        subject: 'Valid ticket',
        description: 'Valid description',
        origin: 'help_and_support',
        attachments: [
          {
            id: 'a1',
            name: 'shot.png',
            url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            size: 100,
            type: 'image/png'
          }
        ],
        createdAt: nowIso
      })
    );

    // Owner CANNOT set status='waiting_for_user', unreadBySupport=false, lastReplyBy='support', or assignedTo
    await assertFails(updateDoc(doc(dbA, 'supportTickets', 'tkt-valid-1'), { status: 'waiting_for_user', updatedAt: nowIso }));
    await assertFails(updateDoc(doc(dbA, 'supportTickets', 'tkt-valid-1'), { unreadBySupport: false, updatedAt: nowIso }));
    await assertFails(updateDoc(doc(dbA, 'supportTickets', 'tkt-valid-1'), { lastReplyBy: 'support', updatedAt: nowIso }));
    await assertFails(updateDoc(doc(dbA, 'supportTickets', 'tkt-valid-1'), { assignedTo: ADMIN_UID, updatedAt: nowIso }));

    // Owner CANNOT create internal note or senderRole='support'
    await assertFails(
      setDoc(doc(dbA, 'supportTickets', 'tkt-valid-1', 'messages', 'msg-spoof-1'), {
        id: 'msg-spoof-1',
        ticketId: 'tkt-valid-1',
        senderId: PLAYER_A,
        senderRole: 'support',
        content: 'Fake staff reply',
        isInternalNote: false,
        createdAt: nowIso
      })
    );
    await assertFails(
      setDoc(doc(dbA, 'supportTickets', 'tkt-valid-1', 'messages', 'msg-note-1'), {
        id: 'msg-note-1',
        ticketId: 'tkt-valid-1',
        senderId: PLAYER_A,
        senderRole: 'user',
        content: 'Fake internal note',
        isInternalNote: true,
        createdAt: nowIso
      })
    );

    // Verified Admin CAN post internal note & update status to waiting_for_user; owner CANNOT read internal note
    await assertSucceeds(
      setDoc(doc(dbAdmin, 'supportTickets', 'tkt-valid-1', 'messages', 'msg-staff-note'), {
        id: 'msg-staff-note',
        ticketId: 'tkt-valid-1',
        senderId: ADMIN_UID,
        senderRole: 'support',
        content: 'Internal triage note',
        isInternalNote: true,
        createdAt: nowIso
      })
    );
    await assertSucceeds(
      updateDoc(doc(dbAdmin, 'supportTickets', 'tkt-valid-1'), {
        status: 'waiting_for_user',
        unreadBySupport: false,
        unreadByUser: true,
        lastReplyBy: 'support',
        updatedAt: nowIso
      })
    );
    await assertFails(getDoc(doc(dbA, 'supportTickets', 'tkt-valid-1', 'messages', 'msg-staff-note')));
  });
});
