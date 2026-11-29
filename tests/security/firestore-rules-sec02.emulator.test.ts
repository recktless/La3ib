/**
 * SEC-02 Real Firebase Firestore Emulator Security Rules Test Suite (40 Scenarios)
 *
 * Executes actual Firestore Security Rules from `/firestore.rules` using
 * `@firebase/rules-unit-testing` against the local Firebase Firestore Emulator.
 *
 * Run with Java 21+ installed:
 *   firebase emulators:exec --only firestore "npm run test:rules"
 *   firebase emulators:exec --only firestore "npm run test:rules:sec02"
 *
 * Note: This suite intentionally FAILS if FIRESTORE_EMULATOR_HOST is not set
 * so it can never be mistaken for passing when the emulator did not run.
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
const ADMIN_UID = 'admin-khalid';
const ADMIN_EMAIL = 'Khalidalami5555@gmail.com';
const ORGANIZER_UID = 'user-organizer-1';
const PARTICIPANT_UID = 'user-participant-1';
const OUTSIDER_UID = 'user-outsider-1';
const NEW_PLAYER_UID = 'user-newplayer-1';
const BANNED_UID = 'user-banned-sec02';

let testEnv: RulesTestEnvironment;

function parseEmulatorHost(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST;
  if (!raw) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is not set. Run via: firebase emulators:exec --only firestore "npm run test:rules"'
    );
  }
  const [host, portStr] = raw.split(':');
  return { host: host || '127.0.0.1', port: Number(portStr) || 8080 };
}

function buildKuwaitSchedule(offsetDays: number, startTime = '19:00', endTime = '20:30') {
  const kuwaitDate = new Date(Date.now() + 3 * 3600_000 + offsetDays * 24 * 3600_000);
  const date = kuwaitDate.toISOString().slice(0, 10);
  const endAtDate = computeCanonicalGameEndAtDate(date, startTime, endTime);
  if (!endAtDate) {
    throw new Error(`Invalid schedule: ${date} ${startTime}-${endTime}`);
  }
  return {
    date,
    startTime,
    endTime,
    endAt: Timestamp.fromDate(endAtDate),
    endAtDate
  };
}

function buildGameDoc(
  gameId: string,
  overrides: Record<string, any> = {}
) {
  const sched = buildKuwaitSchedule(5, '19:00', '20:30');
  return {
    id: gameId,
    organizerId: ORGANIZER_UID,
    title: 'Salmiya Football 5v5',
    sport: 'Football',
    date: sched.date,
    startTime: sched.startTime,
    endTime: sched.endTime,
    endAt: sched.endAt,
    courtName: 'Salmiya Arena',
    area: 'Salmiya',
    maxPlayers: 4,
    currentPlayers: 2,
    pricePerPlayerKWD: 3,
    totalCourtCostKWD: 12,
    status: 'Open',
    moderated: false,
    participants: [
      { userId: ORGANIZER_UID, name: 'Organizer' },
      { userId: PARTICIPANT_UID, name: 'Participant' }
    ],
    participantIds: [ORGANIZER_UID, PARTICIPANT_UID],
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
    ...overrides
  };
}

function buildCreateGameBatch(
  db: any,
  uid: string,
  gameId: string,
  gameOverrides: Record<string, any> = {}
) {
  const sched = buildKuwaitSchedule(7, '20:00', '21:30');
  const batch = writeBatch(db);
  batch.set(doc(db, 'games', gameId), {
    id: gameId,
    organizerId: uid,
    title: 'New Kuwait Padel Match',
    sport: 'Padel',
    date: sched.date,
    startTime: sched.startTime,
    endTime: sched.endTime,
    endAt: sched.endAt,
    courtName: 'Padel In Court 1',
    area: 'Salmiya',
    maxPlayers: 4,
    currentPlayers: 1,
    pricePerPlayerKWD: 3,
    status: 'Open',
    moderated: false,
    participants: [{ userId: uid, name: 'Host' }],
    participantIds: [uid],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...gameOverrides
  });
  batch.set(doc(db, 'hostingLimits', uid), {
    userId: uid,
    dailyCount: 1,
    lastPublishedAt: serverTimestamp(),
    lastGameId: gameId,
    updatedAt: serverTimestamp()
  });
  batch.set(doc(db, 'games', gameId, 'participants', uid), {
    gameId,
    userId: uid,
    role: 'organizer',
    name: 'Host',
    paidAmountKWD: 0,
    attendanceConfirmed: false,
    joinedAt: new Date().toISOString()
  });
  return batch;
}

describe('SEC-02: Real Firestore Security Rules Verification (40 Required Scenarios)', () => {
  const ACTIVE_GAME = 'game-active';
  const ACTIVE_LI3IB_GAME = 'game-active-li3ib';
  const EXPIRED_OPEN_GAME = 'game-expired-open';
  const EXPIRED_LEGACY_NO_ENDAT = 'game-expired-legacy-no-endat';
  const EXPIRED_MISMATCHED_ENDAT = 'game-expired-mismatched-endat';
  const EXPIRED_MODERATED_GAME = 'game-expired-moderated';
  const COMPLETED_GAME = 'game-completed';
  const CANCELLED_FUTURE_GAME = 'game-cancelled-future';
  const CANCELLED_EXPIRED_GAME = 'game-cancelled-expired';
  const MIDNIGHT_ACTIVE_GAME = 'game-midnight-active';
  const MIDNIGHT_EXPIRED_GAME = 'game-midnight-expired';

  beforeAll(async () => {
    const { host, port } = parseEmulatorHost();
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { host, port, rules }
    });
  });

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    const nowIso = new Date().toISOString();

    const futureSched = buildKuwaitSchedule(5, '19:00', '20:30');
    const pastSched = buildKuwaitSchedule(-3, '18:00', '19:30');
    const midnightFutureSched = buildKuwaitSchedule(4, '23:00', '01:00');
    const midnightPastSched = buildKuwaitSchedule(-4, '23:00', '01:00');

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

      for (const uid of [ORGANIZER_UID, PARTICIPANT_UID, OUTSIDER_UID, NEW_PLAYER_UID, BANNED_UID]) {
        await setDoc(doc(db, 'users', uid), {
          id: uid,
          uid,
          name: `User ${uid}`,
          username: uid.replace(/-/g, '_'),
          canOrganize: uid !== BANNED_UID,
          isBanned: uid === BANNED_UID,
          role: 'player',
          isAdmin: false,
          createdAt: nowIso,
          updatedAt: nowIso
        });
      }

      await setDoc(doc(db, 'userModeration', BANNED_UID), {
        userId: BANNED_UID,
        isBanned: true,
        isSuspended: true,
        canOrganize: false,
        banReason: 'Banned test account',
        banExpiresAt: null,
        banExpiresAtTs: null,
        updatedAt: nowIso,
        updatedBy: ADMIN_UID
      });

      // Active future game (Open, 2/4 players)
      await setDoc(doc(db, 'games', ACTIVE_GAME), buildGameDoc(ACTIVE_GAME, {
        date: futureSched.date,
        startTime: futureSched.startTime,
        endTime: futureSched.endTime,
        endAt: futureSched.endAt
      }));

      // Active future Li3ib-linked game
      await setDoc(doc(db, 'games', ACTIVE_LI3IB_GAME), buildGameDoc(ACTIVE_LI3IB_GAME, {
        date: futureSched.date,
        startTime: futureSched.startTime,
        endTime: futureSched.endTime,
        endAt: futureSched.endAt,
        linkedBookingId: 'li3ib-booking-123'
      }));

      // Expired game whose stored status is still 'Open' (valid canonical past endAt)
      await setDoc(doc(db, 'games', EXPIRED_OPEN_GAME), buildGameDoc(EXPIRED_OPEN_GAME, {
        date: pastSched.date,
        startTime: pastSched.startTime,
        endTime: pastSched.endTime,
        endAt: pastSched.endAt,
        status: 'Open'
      }));

      // Legacy expired game WITHOUT canonical endAt (must fail closed on auto-completion & interactions)
      const legacyDoc: Record<string, any> = buildGameDoc(EXPIRED_LEGACY_NO_ENDAT, {
        date: pastSched.date,
        startTime: pastSched.startTime,
        endTime: pastSched.endTime,
        status: 'Open'
      });
      delete legacyDoc.endAt;
      await setDoc(doc(db, 'games', EXPIRED_LEGACY_NO_ENDAT), legacyDoc);

      // Expired game with inconsistent/mismatched endAt (must fail closed on auto-completion)
      await setDoc(doc(db, 'games', EXPIRED_MISMATCHED_ENDAT), buildGameDoc(EXPIRED_MISMATCHED_ENDAT, {
        date: pastSched.date,
        startTime: pastSched.startTime,
        endTime: pastSched.endTime,
        endAt: Timestamp.fromMillis(pastSched.endAtDate.getTime() - 3600_000),
        status: 'Open'
      }));

      // Expired moderated game (must NOT auto-complete)
      await setDoc(doc(db, 'games', EXPIRED_MODERATED_GAME), buildGameDoc(EXPIRED_MODERATED_GAME, {
        date: pastSched.date,
        startTime: pastSched.startTime,
        endTime: pastSched.endTime,
        endAt: pastSched.endAt,
        status: 'Open',
        moderated: true
      }));

      // Completed game
      await setDoc(doc(db, 'games', COMPLETED_GAME), buildGameDoc(COMPLETED_GAME, {
        date: pastSched.date,
        startTime: pastSched.startTime,
        endTime: pastSched.endTime,
        endAt: pastSched.endAt,
        status: 'Completed'
      }));

      // Cancelled future game
      await setDoc(doc(db, 'games', CANCELLED_FUTURE_GAME), buildGameDoc(CANCELLED_FUTURE_GAME, {
        date: futureSched.date,
        startTime: futureSched.startTime,
        endTime: futureSched.endTime,
        endAt: futureSched.endAt,
        status: 'Cancelled'
      }));

      // Cancelled expired game
      await setDoc(doc(db, 'games', CANCELLED_EXPIRED_GAME), buildGameDoc(CANCELLED_EXPIRED_GAME, {
        date: pastSched.date,
        startTime: pastSched.startTime,
        endTime: pastSched.endTime,
        endAt: pastSched.endAt,
        status: 'Cancelled'
      }));

      // Midnight-crossing active & expired games (23:00 -> 01:00 Kuwait time)
      await setDoc(doc(db, 'games', MIDNIGHT_ACTIVE_GAME), buildGameDoc(MIDNIGHT_ACTIVE_GAME, {
        date: midnightFutureSched.date,
        startTime: midnightFutureSched.startTime,
        endTime: midnightFutureSched.endTime,
        endAt: midnightFutureSched.endAt,
        status: 'Open'
      }));

      await setDoc(doc(db, 'games', MIDNIGHT_EXPIRED_GAME), buildGameDoc(MIDNIGHT_EXPIRED_GAME, {
        date: midnightPastSched.date,
        startTime: midnightPastSched.startTime,
        endTime: midnightPastSched.endTime,
        endAt: midnightPastSched.endAt,
        status: 'Open'
      }));

      // Seed historical chat, invite, payment, paymentLinkRequest, and WAMD records for read/settlement checks
      for (const gid of [ACTIVE_GAME, EXPIRED_OPEN_GAME, COMPLETED_GAME, CANCELLED_EXPIRED_GAME]) {
        await setDoc(doc(db, 'games', gid, 'messages', 'hist-msg-1'), {
          id: 'hist-msg-1',
          gameId: gid,
          senderId: ORGANIZER_UID,
          senderName: 'Organizer',
          text: 'Historical chat message',
          createdAt: nowIso
        });
        await setDoc(doc(db, 'games', gid, 'invites', OUTSIDER_UID), {
          id: OUTSIDER_UID,
          gameId: gid,
          inviterId: ORGANIZER_UID,
          inviteeId: OUTSIDER_UID,
          status: 'pending',
          createdAt: nowIso
        });
        await setDoc(doc(db, 'games', gid, 'payments', PARTICIPANT_UID), {
          id: PARTICIPANT_UID,
          userId: PARTICIPANT_UID,
          gameId: gid,
          organizerId: ORGANIZER_UID,
          amountKWD: 3,
          currency: 'KWD',
          status: 'unpaid',
          createdAt: nowIso
        });
        await setDoc(doc(db, 'games', gid, 'paymentLinkRequests', PARTICIPANT_UID), {
          id: PARTICIPANT_UID,
          requesterId: PARTICIPANT_UID,
          gameId: gid,
          hostId: ORGANIZER_UID,
          status: 'pending',
          createdAt: nowIso
        });
        await setDoc(doc(db, 'games', gid, 'costSharingDetails', 'wamd'), {
          gameId: gid,
          organizerId: ORGANIZER_UID,
          wamdPhoneNumber: '+96550001234',
          updatedAt: nowIso
        });
      }
    });
  });

  // Scenario 1
  it('1. Unrelated authenticated user CANNOT mark an active future game Completed (blocks global sabotage)', async () => {
    const db = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
  });

  // Scenario 2
  it('2. Participant CANNOT mark an active future game Completed', async () => {
    const db = testEnv.authenticatedContext(PARTICIPANT_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
  });

  // Scenario 3
  it('3. Organizer CANNOT prematurely mark their own active future game Completed', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
  });

  // Scenario 4
  it('4. Unrelated user CANNOT cancel another organizer’s game', async () => {
    const db = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        status: 'Cancelled',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 5
  it('5. Unrelated user CANNOT edit another organizer’s game details', async () => {
    const db = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        title: 'Hijacked Title',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 6
  it('6. Organizer CAN cancel their own active non-expired game', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    await assertSucceeds(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        status: 'Cancelled',
        description: 'Match cancelled due to dust storm',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
  });

  // Scenario 7
  it('7. Organizer CAN edit allowed details and reschedule with valid consistent future endAt', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    const newSched = buildKuwaitSchedule(8, '21:00', '22:30');
    await assertSucceeds(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        title: 'Updated Salmiya 6v6',
        maxPlayers: 6,
        date: newSched.date,
        startTime: newSched.startTime,
        endTime: newSched.endTime,
        endAt: newSched.endAt,
        status: 'Open',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
  });

  // Scenario 8
  it('8. Organizer CANNOT edit an expired game even when stored status is still Open', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', EXPIRED_OPEN_GAME), {
        title: 'Post-Expiry Edit',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 9
  it('9. Organizer CANNOT cancel an expired game even when stored status is still Open', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', EXPIRED_OPEN_GAME), {
        status: 'Cancelled',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 10
  it('10. Organizer CANNOT reopen a Completed game to Open / Almost Full / Full', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    for (const targetStatus of ['Open', 'Almost Full', 'Full']) {
      await assertFails(
        updateDoc(doc(db, 'games', COMPLETED_GAME), {
          status: targetStatus,
          updatedAt: serverTimestamp()
        })
      );
    }
  });

  // Scenario 11
  it('11. Organizer CANNOT reopen a Cancelled game to Open / Almost Full / Full', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    for (const targetStatus of ['Open', 'Almost Full', 'Full']) {
      await assertFails(
        updateDoc(doc(db, 'games', CANCELLED_FUTURE_GAME), {
          status: targetStatus,
          updatedAt: serverTimestamp()
        })
      );
    }
  });

  // Scenario 12
  it('12. Organizer CANNOT flip Completed -> Cancelled or Cancelled -> Completed', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', COMPLETED_GAME), {
        status: 'Cancelled',
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(
      updateDoc(doc(db, 'games', CANCELLED_FUTURE_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 13
  it('13. Organizer CANNOT create a game with endAt already in the past', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    const pastSched = buildKuwaitSchedule(-2, '18:00', '19:30');
    const batch = buildCreateGameBatch(db, ORGANIZER_UID, 'game-past-create', {
      date: pastSched.date,
      startTime: pastSched.startTime,
      endTime: pastSched.endTime,
      endAt: pastSched.endAt
    });
    await assertFails(batch.commit());
  });

  // Scenario 14
  it('14. Organizer CANNOT create a game with mismatched or spoofed endAt vs schedule', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    const sched = buildKuwaitSchedule(6, '19:00', '20:30');
    const batch = buildCreateGameBatch(db, ORGANIZER_UID, 'game-spoof-endat', {
      date: sched.date,
      startTime: sched.startTime,
      endTime: sched.endTime,
      endAt: Timestamp.fromMillis(sched.endAtDate.getTime() + 3600_000) // 1h mismatch
    });
    await assertFails(batch.commit());
  });

  // Scenario 15
  it('15. Organizer CANNOT create a game with impossible calendar date (2026-02-30) or malformed time', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    const b1 = buildCreateGameBatch(db, ORGANIZER_UID, 'game-bad-date', {
      date: '2027-02-30',
      startTime: '19:00',
      endTime: '20:30',
      endAt: Timestamp.fromDate(new Date('2027-03-02T17:30:00Z'))
    });
    await assertFails(b1.commit());

    const b2 = buildCreateGameBatch(db, ORGANIZER_UID, 'game-bad-time', {
      date: '2027-06-15',
      startTime: '25:99',
      endTime: '26:30',
      endAt: Timestamp.fromDate(new Date('2027-06-15T23:30:00Z'))
    });
    await assertFails(b2.commit());
  });

  // Scenario 16
  it('16. Organizer CANNOT create a game with terminal status (Completed/Cancelled/Full) or moderated=true', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    await assertFails(buildCreateGameBatch(db, ORGANIZER_UID, 'g-bad-st-1', { status: 'Completed' }).commit());
    await assertFails(buildCreateGameBatch(db, ORGANIZER_UID, 'g-bad-st-2', { status: 'Cancelled' }).commit());
    await assertFails(buildCreateGameBatch(db, ORGANIZER_UID, 'g-bad-st-3', { status: 'Full' }).commit());
    await assertFails(buildCreateGameBatch(db, ORGANIZER_UID, 'g-bad-mod', { moderated: true }).commit());
  });

  // Scenario 17
  it('17. Organizer CANNOT forge endAt into the past or mismatch schedule during update', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    const pastSched = buildKuwaitSchedule(-1, '12:00', '13:30');
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        date: pastSched.date,
        startTime: pastSched.startTime,
        endTime: pastSched.endTime,
        endAt: pastSched.endAt,
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        endAt: Timestamp.fromMillis(Date.now() - 60_000),
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 18
  it('18. Organizer CANNOT modify locked schedule/endAt/venue/sport fields on a Li3ib-linked game', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    const newSched = buildKuwaitSchedule(9, '20:00', '21:30');
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_LI3IB_GAME), {
        date: newSched.date,
        startTime: newSched.startTime,
        endTime: newSched.endTime,
        endAt: newSched.endAt,
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_LI3IB_GAME), {
        courtName: 'Hijacked Court',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 19
  it('19. Organizer CANNOT tamper with protected fields (participants, moderated, organizerId) via edit', async () => {
    const db = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        moderated: true,
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        organizerId: OUTSIDER_UID,
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        currentPlayers: 1,
        participants: [{ userId: ORGANIZER_UID, name: 'Organizer' }],
        participantIds: [ORGANIZER_UID],
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 20
  it('20. Player CANNOT join an expired game whose stored status is still Open', async () => {
    const db = testEnv.authenticatedContext(NEW_PLAYER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', EXPIRED_OPEN_GAME), {
        participants: [
          { userId: ORGANIZER_UID, name: 'Organizer' },
          { userId: PARTICIPANT_UID, name: 'Participant' },
          { userId: NEW_PLAYER_UID, name: 'New Player' }
        ],
        participantIds: [ORGANIZER_UID, PARTICIPANT_UID, NEW_PLAYER_UID],
        currentPlayers: 3,
        status: 'Almost Full',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 21
  it('21. Player CANNOT join a Completed game', async () => {
    const db = testEnv.authenticatedContext(NEW_PLAYER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', COMPLETED_GAME), {
        participants: [
          { userId: ORGANIZER_UID, name: 'Organizer' },
          { userId: PARTICIPANT_UID, name: 'Participant' },
          { userId: NEW_PLAYER_UID, name: 'New Player' }
        ],
        participantIds: [ORGANIZER_UID, PARTICIPANT_UID, NEW_PLAYER_UID],
        currentPlayers: 3,
        status: 'Almost Full',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 22
  it('22. Player CANNOT join a Cancelled game', async () => {
    const db = testEnv.authenticatedContext(NEW_PLAYER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', CANCELLED_FUTURE_GAME), {
        participants: [
          { userId: ORGANIZER_UID, name: 'Organizer' },
          { userId: PARTICIPANT_UID, name: 'Participant' },
          { userId: NEW_PLAYER_UID, name: 'New Player' }
        ],
        participantIds: [ORGANIZER_UID, PARTICIPANT_UID, NEW_PLAYER_UID],
        currentPlayers: 3,
        status: 'Almost Full',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 23
  it('23. Player CANNOT join a moderated=true game', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), 'games', ACTIVE_GAME), { moderated: true });
    });
    const db = testEnv.authenticatedContext(NEW_PLAYER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        participants: [
          { userId: ORGANIZER_UID, name: 'Organizer' },
          { userId: PARTICIPANT_UID, name: 'Participant' },
          { userId: NEW_PLAYER_UID, name: 'New Player' }
        ],
        participantIds: [ORGANIZER_UID, PARTICIPANT_UID, NEW_PLAYER_UID],
        currentPlayers: 3,
        status: 'Almost Full',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 24
  it('24. Player CANNOT spoof inconsistent status during join (e.g. Open instead of Almost Full)', async () => {
    const db = testEnv.authenticatedContext(NEW_PLAYER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        participants: [
          { userId: ORGANIZER_UID, name: 'Organizer' },
          { userId: PARTICIPANT_UID, name: 'Participant' },
          { userId: NEW_PLAYER_UID, name: 'New Player' }
        ],
        participantIds: [ORGANIZER_UID, PARTICIPANT_UID, NEW_PLAYER_UID],
        currentPlayers: 3,
        status: 'Open', // Wrong: 3/4 must be 'Almost Full'
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 25
  it('25. Player CAN join an active future game with exact capacity-consistent status (Open -> Almost Full -> Full) and atomic participant subdoc', async () => {
    const db1 = testEnv.authenticatedContext(NEW_PLAYER_UID).firestore();
    const nowIso = new Date().toISOString();
    const b1 = writeBatch(db1);
    b1.update(doc(db1, 'games', ACTIVE_GAME), {
      participants: [
        { userId: ORGANIZER_UID, name: 'Organizer' },
        { userId: PARTICIPANT_UID, name: 'Participant' },
        { userId: NEW_PLAYER_UID, name: 'New Player' }
      ],
      participantIds: [ORGANIZER_UID, PARTICIPANT_UID, NEW_PLAYER_UID],
      currentPlayers: 3,
      status: 'Almost Full',
      updatedAt: serverTimestamp()
    });
    b1.set(doc(db1, 'games', ACTIVE_GAME, 'participants', NEW_PLAYER_UID), {
      gameId: ACTIVE_GAME,
      userId: NEW_PLAYER_UID,
      role: 'player',
      name: 'New Player',
      paidAmountKWD: 0,
      attendanceConfirmed: false,
      joinedAt: nowIso
    });
    await assertSucceeds(b1.commit());

    const db2 = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    const b2 = writeBatch(db2);
    b2.update(doc(db2, 'games', ACTIVE_GAME), {
      participants: [
        { userId: ORGANIZER_UID, name: 'Organizer' },
        { userId: PARTICIPANT_UID, name: 'Participant' },
        { userId: NEW_PLAYER_UID, name: 'New Player' },
        { userId: OUTSIDER_UID, name: 'Outsider' }
      ],
      participantIds: [ORGANIZER_UID, PARTICIPANT_UID, NEW_PLAYER_UID, OUTSIDER_UID],
      currentPlayers: 4,
      status: 'Full',
      updatedAt: serverTimestamp()
    });
    b2.set(doc(db2, 'games', ACTIVE_GAME, 'participants', OUTSIDER_UID), {
      gameId: ACTIVE_GAME,
      userId: OUTSIDER_UID,
      role: 'player',
      name: 'Outsider',
      paidAmountKWD: 0,
      attendanceConfirmed: false,
      joinedAt: nowIso
    });
    await assertSucceeds(b2.commit());
  });

  // Scenario 26
  it('26. Participant CANNOT leave an expired game whose stored status is still Open', async () => {
    const db = testEnv.authenticatedContext(PARTICIPANT_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', EXPIRED_OPEN_GAME), {
        participants: [{ userId: ORGANIZER_UID, name: 'Organizer' }],
        participantIds: [ORGANIZER_UID],
        currentPlayers: 1,
        status: 'Open',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 27
  it('27. Participant CANNOT leave a Completed or Cancelled game', async () => {
    const db = testEnv.authenticatedContext(PARTICIPANT_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', COMPLETED_GAME), {
        participants: [{ userId: ORGANIZER_UID, name: 'Organizer' }],
        participantIds: [ORGANIZER_UID],
        currentPlayers: 1,
        status: 'Open',
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(
      updateDoc(doc(db, 'games', CANCELLED_FUTURE_GAME), {
        participants: [{ userId: ORGANIZER_UID, name: 'Organizer' }],
        participantIds: [ORGANIZER_UID],
        currentPlayers: 1,
        status: 'Open',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 28
  it('28. Participant CAN leave an active future game with exact capacity-consistent status', async () => {
    const db = testEnv.authenticatedContext(PARTICIPANT_UID).firestore();
    await assertSucceeds(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        participants: [{ userId: ORGANIZER_UID, name: 'Organizer' }],
        participantIds: [ORGANIZER_UID],
        currentPlayers: 1,
        status: 'Open',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 29
  it('29. Auto-completion SUCCEEDS on a genuinely expired active game with valid canonical endAt <= request.time', async () => {
    const db = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    await assertSucceeds(
      updateDoc(doc(db, 'games', EXPIRED_OPEN_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
  });

  // Scenario 30
  it('30. Auto-completion FAILS on an active future game (endAt > request.time)', async () => {
    const db = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', ACTIVE_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
  });

  // Scenario 31
  it('31. Auto-completion FAILS on a Cancelled expired game (never turns Cancelled -> Completed)', async () => {
    const db = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', CANCELLED_EXPIRED_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
  });

  // Scenario 32
  it('32. Auto-completion FAILS on an already Completed game (idempotent terminal state)', async () => {
    const db = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', COMPLETED_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
  });

  // Scenario 33
  it('33. Auto-completion FAILS on a moderated=true expired game', async () => {
    const db = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', EXPIRED_MODERATED_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
  });

  // Scenario 34
  it('34. Auto-completion FAILS if payload mutates any extra field or supplies fake updatedAt', async () => {
    const db = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', EXPIRED_OPEN_GAME), {
        status: 'Completed',
        title: 'Sneaky Edit',
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(
      updateDoc(doc(db, 'games', EXPIRED_OPEN_GAME), {
        status: 'Completed',
        updatedAt: Timestamp.fromMillis(Date.now() - 600_000)
      })
    );
  });

  // Scenario 35
  it('35. Auto-completion FAILS CLOSED on legacy/malformed expired games missing or mismatched canonical endAt', async () => {
    const db = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', EXPIRED_LEGACY_NO_ENDAT), {
        status: 'Completed',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
    await assertFails(
      updateDoc(doc(db, 'games', EXPIRED_MISMATCHED_ENDAT), {
        status: 'Completed',
        updatedAt: serverTimestamp(),
        updatedAtISO: new Date().toISOString()
      })
    );
  });

  // Scenario 36
  it('36. Midnight-crossing Kuwait schedules (23:00 -> 01:00) enforce exact UTC+3 +24h boundaries', async () => {
    const outsiderDb = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    const newPlayerDb = testEnv.authenticatedContext(NEW_PLAYER_UID).firestore();

    // Active midnight-crossing game rejects premature auto-completion and allows join
    await assertFails(
      updateDoc(doc(outsiderDb, 'games', MIDNIGHT_ACTIVE_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp()
      })
    );
    const nightJoinBatch = writeBatch(newPlayerDb);
    nightJoinBatch.update(doc(newPlayerDb, 'games', MIDNIGHT_ACTIVE_GAME), {
      participants: [
        { userId: ORGANIZER_UID, name: 'Organizer' },
        { userId: PARTICIPANT_UID, name: 'Participant' },
        { userId: NEW_PLAYER_UID, name: 'Night Owl' }
      ],
      participantIds: [ORGANIZER_UID, PARTICIPANT_UID, NEW_PLAYER_UID],
      currentPlayers: 3,
      status: 'Almost Full',
      updatedAt: serverTimestamp()
    });
    nightJoinBatch.set(doc(newPlayerDb, 'games', MIDNIGHT_ACTIVE_GAME, 'participants', NEW_PLAYER_UID), {
      gameId: MIDNIGHT_ACTIVE_GAME,
      userId: NEW_PLAYER_UID,
      role: 'player',
      name: 'Night Owl',
      paidAmountKWD: 0,
      attendanceConfirmed: false,
      joinedAt: new Date().toISOString()
    });
    await assertSucceeds(nightJoinBatch.commit());

    // Expired midnight-crossing game blocks join and allows auto-completion
    await assertFails(
      updateDoc(doc(newPlayerDb, 'games', MIDNIGHT_EXPIRED_GAME), {
        participants: [
          { userId: ORGANIZER_UID, name: 'Organizer' },
          { userId: PARTICIPANT_UID, name: 'Participant' },
          { userId: NEW_PLAYER_UID, name: 'Late Player' }
        ],
        participantIds: [ORGANIZER_UID, PARTICIPANT_UID, NEW_PLAYER_UID],
        currentPlayers: 3,
        status: 'Almost Full',
        updatedAt: serverTimestamp()
      })
    );
    await assertSucceeds(
      updateDoc(doc(outsiderDb, 'games', MIDNIGHT_EXPIRED_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 37
  it('37. Game chat & announcements are BLOCKED on expired/completed/cancelled games, while historical chat read is PRESERVED', async () => {
    const participantDb = testEnv.authenticatedContext(PARTICIPANT_UID).firestore();
    const organizerDb = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    const nowIso = new Date().toISOString();

    for (const lockedGame of [EXPIRED_OPEN_GAME, COMPLETED_GAME, CANCELLED_EXPIRED_GAME]) {
      // Historical chat read preserved
      await assertSucceeds(getDoc(doc(participantDb, 'games', lockedGame, 'messages', 'hist-msg-1')));

      // Participant chat write blocked
      await assertFails(
        setDoc(doc(participantDb, 'games', lockedGame, 'messages', 'new-msg-p'), {
          gameId: lockedGame,
          senderId: PARTICIPANT_UID,
          senderName: 'Participant',
          text: 'Late message',
          createdAt: nowIso
        })
      );

      // Organizer announcement write blocked
      await assertFails(
        setDoc(doc(organizerDb, 'games', lockedGame, 'messages', 'new-ann-o'), {
          gameId: lockedGame,
          senderId: ORGANIZER_UID,
          senderName: 'Organizer',
          text: 'Late announcement',
          isAnnouncement: true,
          createdAt: nowIso
        })
      );
    }

    // Active game chat still succeeds
    await assertSucceeds(
      setDoc(doc(participantDb, 'games', ACTIVE_GAME, 'messages', 'active-msg-1'), {
        gameId: ACTIVE_GAME,
        senderId: PARTICIPANT_UID,
        senderName: 'Participant',
        text: 'On my way!',
        createdAt: nowIso
      })
    );
  });

  // Scenario 38
  it('38. Game invites create/accept/organizer-cancel are BLOCKED on expired/completed/cancelled games; invitee decline/dismiss preserved', async () => {
    const organizerDb = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    const outsiderDb = testEnv.authenticatedContext(OUTSIDER_UID).firestore();
    const nowIso = new Date().toISOString();

    for (const lockedGame of [EXPIRED_OPEN_GAME, COMPLETED_GAME, CANCELLED_EXPIRED_GAME]) {
      // Organizer cannot send new invite
      await assertFails(
        setDoc(doc(organizerDb, 'games', lockedGame, 'invites', NEW_PLAYER_UID), {
          id: NEW_PLAYER_UID,
          gameId: lockedGame,
          inviterId: ORGANIZER_UID,
          inviteeId: NEW_PLAYER_UID,
          status: 'pending',
          createdAt: nowIso
        })
      );
      // Invitee cannot accept invite
      await assertFails(
        updateDoc(doc(outsiderDb, 'games', lockedGame, 'invites', OUTSIDER_UID), {
          status: 'accepted',
          respondedAt: nowIso
        })
      );
      // Organizer cannot cancel/delete invite on locked game
      await assertFails(
        updateDoc(doc(organizerDb, 'games', lockedGame, 'invites', OUTSIDER_UID), {
          status: 'cancelled',
          respondedAt: nowIso
        })
      );
      await assertFails(deleteDoc(doc(organizerDb, 'games', lockedGame, 'invites', OUTSIDER_UID)));
    }

    // Invitee CAN still decline their own invite on expired game
    await assertSucceeds(
      updateDoc(doc(outsiderDb, 'games', EXPIRED_OPEN_GAME, 'invites', OUTSIDER_UID), {
        status: 'declined',
        respondedAt: nowIso
      })
    );
  });

  // Scenario 39
  it('39. SEC-16: Payment/cost-sharing rules block non-admin mutations on expired/completed/cancelled games while preserving historical reads and admin overrides', async () => {
    const participantDb = testEnv.authenticatedContext(PARTICIPANT_UID).firestore();
    const newPlayerDb = testEnv.authenticatedContext(NEW_PLAYER_UID).firestore();
    const organizerDb = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    const adminDb = testEnv
      .authenticatedContext(ADMIN_UID, { email: ADMIN_EMAIL, email_verified: true })
      .firestore();
    const nowIso = new Date().toISOString();

    // New paymentLinkRequest, new payment doc, and costSharingDetails edits are BLOCKED on expired game
    await assertFails(
      setDoc(doc(newPlayerDb, 'games', EXPIRED_OPEN_GAME, 'paymentLinkRequests', NEW_PLAYER_UID), {
        requesterId: NEW_PLAYER_UID,
        gameId: EXPIRED_OPEN_GAME,
        status: 'pending'
      })
    );
    await assertFails(
      setDoc(doc(newPlayerDb, 'games', EXPIRED_OPEN_GAME, 'payments', NEW_PLAYER_UID), {
        id: NEW_PLAYER_UID,
        userId: NEW_PLAYER_UID,
        gameId: EXPIRED_OPEN_GAME,
        organizerId: ORGANIZER_UID,
        amountKWD: 3,
        currency: 'KWD',
        status: 'unpaid',
        createdAt: nowIso
      })
    );
    await assertFails(
      setDoc(doc(organizerDb, 'games', EXPIRED_OPEN_GAME, 'costSharingDetails', 'wamd'), {
        gameId: EXPIRED_OPEN_GAME,
        organizerId: ORGANIZER_UID,
        wamdPhoneNumber: '+96559999999',
        updatedAt: nowIso
      })
    );

    // Historical reads ARE PRESERVED on Completed games:
    await assertSucceeds(getDoc(doc(participantDb, 'games', COMPLETED_GAME, 'costSharingDetails', 'wamd')));

    // SEC-16: Non-admin mutations on Completed & Cancelled games are BLOCKED:
    await assertFails(
      updateDoc(doc(organizerDb, 'games', COMPLETED_GAME, 'paymentLinkRequests', PARTICIPANT_UID), {
        status: 'handled',
        handledAt: nowIso,
        updatedAt: nowIso
      })
    );
    await assertFails(
      updateDoc(doc(participantDb, 'games', COMPLETED_GAME, 'payments', PARTICIPANT_UID), {
        status: 'pending',
        updatedAt: nowIso
      })
    );
    await assertFails(
      updateDoc(doc(organizerDb, 'games', CANCELLED_EXPIRED_GAME, 'paymentLinkRequests', PARTICIPANT_UID), {
        status: 'handled',
        handledAt: nowIso,
        updatedAt: nowIso
      })
    );
    await assertFails(
      updateDoc(doc(participantDb, 'games', CANCELLED_EXPIRED_GAME, 'payments', PARTICIPANT_UID), {
        status: 'pending',
        updatedAt: nowIso
      })
    );

    // Verified Admin retains controlled post-game resolution authority on Completed games
    await assertSucceeds(
      updateDoc(doc(adminDb, 'games', COMPLETED_GAME, 'paymentLinkRequests', PARTICIPANT_UID), {
        status: 'handled',
        handledAt: nowIso,
        updatedAt: nowIso
      })
    );
  });

  // Scenario 40
  it('40. Banned user blocked from auto-completion; legacy collections & expired deletes blocked; Admin overrides, post-game ratings, and reports preserved', async () => {
    const bannedDb = testEnv.authenticatedContext(BANNED_UID).firestore();
    const organizerDb = testEnv.authenticatedContext(ORGANIZER_UID).firestore();
    const participantDb = testEnv.authenticatedContext(PARTICIPANT_UID).firestore();
    const adminDb = testEnv
      .authenticatedContext(ADMIN_UID, { email: ADMIN_EMAIL, email_verified: true })
      .firestore();
    const nowIso = new Date().toISOString();

    // Banned user CANNOT auto-complete expired game (SEC-01 preserved)
    await assertFails(
      updateDoc(doc(bannedDb, 'games', EXPIRED_OPEN_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp()
      })
    );

    // Organizer CANNOT delete expired, completed, or cancelled games
    await assertFails(deleteDoc(doc(organizerDb, 'games', EXPIRED_OPEN_GAME)));
    await assertFails(deleteDoc(doc(organizerDb, 'games', COMPLETED_GAME)));
    await assertFails(deleteDoc(doc(organizerDb, 'games', CANCELLED_EXPIRED_GAME)));

    // Legacy collections reject writes to expired games
    await assertFails(
      setDoc(doc(participantDb, 'gameParticipants', 'legacy-exp-1'), {
        userId: PARTICIPANT_UID,
        gameId: EXPIRED_OPEN_GAME
      })
    );
    await assertFails(
      setDoc(doc(participantDb, 'chatMessages', 'legacy-chat-exp-1'), {
        senderId: PARTICIPANT_UID,
        gameId: EXPIRED_OPEN_GAME,
        text: 'Legacy bypass attempt'
      })
    );

    // Post-game ratings and safety reports REMAIN ALLOWED on completed/expired games
    await assertSucceeds(
      setDoc(doc(participantDb, 'ratings', `${COMPLETED_GAME}_${PARTICIPANT_UID}_${ORGANIZER_UID}`), {
        gameId: COMPLETED_GAME,
        raterId: PARTICIPANT_UID,
        targetUserId: ORGANIZER_UID,
        rating: 5,
        createdAt: nowIso
      })
    );
    await assertSucceeds(
      setDoc(doc(participantDb, 'reports', 'rep-postgame-1'), {
        id: 'rep-postgame-1',
        reporterId: PARTICIPANT_UID,
        reportedGameId: COMPLETED_GAME,
        reason: 'unsafe_behavior',
        status: 'open',
        createdAt: nowIso
      })
    );

    // Verified Admin RETAINS full override on active, completed, expired, and cancelled games
    await assertSucceeds(
      updateDoc(doc(adminDb, 'games', ACTIVE_GAME), {
        status: 'Completed',
        updatedAt: serverTimestamp()
      })
    );
    await assertSucceeds(
      setDoc(doc(adminDb, 'games', COMPLETED_GAME, 'messages', 'admin-mod-msg'), {
        gameId: COMPLETED_GAME,
        senderId: ADMIN_UID,
        senderName: 'La3ib Admin',
        text: 'Admin moderation note',
        createdAt: nowIso
      })
    );
    await assertSucceeds(deleteDoc(doc(adminDb, 'games', CANCELLED_EXPIRED_GAME)));
  });
});
