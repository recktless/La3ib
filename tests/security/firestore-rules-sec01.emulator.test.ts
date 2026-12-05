/**
 * SEC-01 Real Firebase Firestore Emulator Security Rules Test Suite (25 Scenarios)
 *
 * Executes actual Firestore Security Rules from `/firestore.rules` using
 * `@firebase/rules-unit-testing` against the local Firebase Firestore Emulator.
 *
 * Run with Java 21+ installed:
 *   firebase emulators:exec --only firestore "npm run test:rules"
 *
 * Note: This suite intentionally FAILS if FIRESTORE_EMULATOR_HOST is not set
 * so it can never be mistaken for passing when the emulator did not run.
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
import {
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  writeBatch,
  serverTimestamp,
  Timestamp
} from 'firebase/firestore';
import { computeCanonicalGameEndAtDate } from '../../src/lib/gameLifecycle';
import {
  banPlayerInFirestore,
  unbanPlayerInFirestore,
  setAthleteOrganizingStatus,
  _setTestDbInstance,
  _setTestAuthInstance
} from '../../src/lib/firebase';

const PROJECT_ID = 'demo-la3ib-sec01';
const ADMIN_UID = 'admin-khalid';
const ADMIN_EMAIL = 'Khalidalami5555@gmail.com';
const BANNED_UID = 'user-banned-1';
const HOST_RESTRICTED_UID = 'user-restricted-1';
const ACTIVE_UID = 'user-active-1';
const OTHER_UID = 'user-other-1';
const LEGACY_BANNED_UID = 'user-legacy-banned-1';
const TEMP_BANNED_ACTIVE_UID = 'user-temp-banned-active';
const TEMP_BANNED_EXPIRED_UID = 'user-temp-banned-expired';
const TEMP_HOST_ACTIVE_UID = 'user-temp-host-active';
const TEMP_HOST_EXPIRED_UID = 'user-temp-host-expired';

const GAME_ID = 'game-open-1';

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

function nowAuthTimeSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function buildFutureKuwaitSchedule(daysFromNow: number, startTime = '20:00', endTime = '21:30') {
  const futureKuwait = new Date(Date.now() + 3 * 3600_000 + daysFromNow * 24 * 3600_000);
  const date = futureKuwait.toISOString().slice(0, 10);
  const endAtDate = computeCanonicalGameEndAtDate(date, startTime, endTime);
  if (!endAtDate) {
    throw new Error(`Failed to compute canonical endAt for ${date} ${startTime}-${endTime}`);
  }
  return {
    date,
    startTime,
    endTime,
    endAt: Timestamp.fromDate(endAtDate)
  };
}

function buildValidGamePayload(gameId: string, organizerId: string) {
  const sched = buildFutureKuwaitSchedule(10, '20:00', '21:30');
  return {
    id: gameId,
    organizerId,
    title: 'Salmiya Evening Padel',
    sport: 'Padel',
    date: sched.date,
    startTime: sched.startTime,
    endTime: sched.endTime,
    endAt: sched.endAt,
    courtName: 'Padel In Court 2',
    area: 'Salmiya',
    maxPlayers: 4,
    currentPlayers: 1,
    pricePerPlayerKWD: 3,
    status: 'Open',
    participants: [{ userId: organizerId, name: 'Host' }],
    participantIds: [organizerId],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };
}

describe('SEC-01: Real Firestore Security Rules Verification (25 Required Scenarios)', () => {
  beforeAll(async () => {
    const { host, port } = parseEmulatorHost();
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        host,
        port,
        rules
      }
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
    const oneHourFuture = Timestamp.fromMillis(Date.now() + 3600_000);
    const oneHourPast = Timestamp.fromMillis(Date.now() - 3600_000);

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();

      // Authoritative active admin record (SEC-06)
      await setDoc(doc(db, 'admins', ADMIN_UID), {
        uid: ADMIN_UID,
        role: 'admin',
        active: true,
        email: ADMIN_EMAIL,
        grantedAt: nowIso,
        grantedBy: 'bootstrap-test',
        revokedAt: null
      });

      // Public user profiles
      for (const uid of [
        BANNED_UID,
        HOST_RESTRICTED_UID,
        ACTIVE_UID,
        OTHER_UID,
        TEMP_BANNED_ACTIVE_UID,
        TEMP_BANNED_EXPIRED_UID,
        TEMP_HOST_ACTIVE_UID,
        TEMP_HOST_EXPIRED_UID
      ]) {
        await setDoc(doc(db, 'users', uid), {
          id: uid,
          uid,
          name: `Player ${uid}`,
          username: uid.replace(/-/g, '_'),
          canOrganize: uid !== HOST_RESTRICTED_UID && uid !== BANNED_UID,
          isBanned: uid === BANNED_UID,
          role: 'player',
          isAdmin: false,
          followerCount: 1,
          followingCount: 1,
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

      // Unmigrated legacy banned user (NO /userModeration doc)
      await setDoc(doc(db, 'users', LEGACY_BANNED_UID), {
        id: LEGACY_BANNED_UID,
        uid: LEGACY_BANNED_UID,
        name: 'Legacy Banned',
        username: 'legacy_banned_1',
        isBanned: true,
        canOrganize: false,
        role: 'player',
        isAdmin: false,
        createdAt: nowIso,
        updatedAt: nowIso
      });

      // Authoritative /userModeration records
      await setDoc(doc(db, 'userModeration', BANNED_UID), {
        userId: BANNED_UID,
        isBanned: true,
        isSuspended: true,
        banReason: 'Private moderation note: harassment',
        bannedAt: nowIso,
        banExpiresAt: null,
        banExpiresAtTs: null,
        bannedBy: ADMIN_UID,
        canOrganize: false,
        updatedAt: nowIso,
        updatedBy: ADMIN_UID
      });

      await setDoc(doc(db, 'userModeration', HOST_RESTRICTED_UID), {
        userId: HOST_RESTRICTED_UID,
        isBanned: false,
        isSuspended: false,
        canOrganize: false,
        hostingRestrictionReason: 'Repeated no-show organizer cancellations',
        hostingRestrictedAt: nowIso,
        hostingRestrictionExpiresAt: null,
        hostingRestrictionExpiresAtTs: null,
        hostingRestrictedBy: ADMIN_UID,
        updatedAt: nowIso,
        updatedBy: ADMIN_UID
      });

      await setDoc(doc(db, 'userModeration', TEMP_BANNED_ACTIVE_UID), {
        userId: TEMP_BANNED_ACTIVE_UID,
        isBanned: true,
        isSuspended: true,
        banReason: 'Temporary 1h ban',
        banExpiresAt: oneHourFuture.toDate().toISOString(),
        banExpiresAtTs: oneHourFuture,
        canOrganize: false,
        updatedAt: nowIso,
        updatedBy: ADMIN_UID
      });

      await setDoc(doc(db, 'userModeration', TEMP_BANNED_EXPIRED_UID), {
        userId: TEMP_BANNED_EXPIRED_UID,
        isBanned: true,
        isSuspended: true,
        banReason: 'Expired 1h ban',
        banExpiresAt: oneHourPast.toDate().toISOString(),
        banExpiresAtTs: oneHourPast,
        canOrganize: true,
        updatedAt: nowIso,
        updatedBy: ADMIN_UID
      });

      await setDoc(doc(db, 'userModeration', TEMP_HOST_ACTIVE_UID), {
        userId: TEMP_HOST_ACTIVE_UID,
        isBanned: false,
        canOrganize: false,
        hostingRestrictionExpiresAt: oneHourFuture.toDate().toISOString(),
        hostingRestrictionExpiresAtTs: oneHourFuture,
        updatedAt: nowIso,
        updatedBy: ADMIN_UID
      });

      await setDoc(doc(db, 'userModeration', TEMP_HOST_EXPIRED_UID), {
        userId: TEMP_HOST_EXPIRED_UID,
        isBanned: false,
        canOrganize: false,
        hostingRestrictionExpiresAt: oneHourPast.toDate().toISOString(),
        hostingRestrictionExpiresAtTs: oneHourPast,
        updatedAt: nowIso,
        updatedBy: ADMIN_UID
      });

      // Seed open future games with valid canonical endAt (SEC-02 compatible)
      const openSched1 = buildFutureKuwaitSchedule(12, '19:00', '20:30');
      await setDoc(doc(db, 'games', GAME_ID), {
        id: GAME_ID,
        organizerId: OTHER_UID,
        title: 'Kuwait City 5v5',
        sport: 'Football',
        date: openSched1.date,
        startTime: openSched1.startTime,
        endTime: openSched1.endTime,
        endAt: openSched1.endAt,
        courtName: 'Mishref Pitch 1',
        maxPlayers: 10,
        currentPlayers: 2,
        pricePerPlayerKWD: 2,
        status: 'Open',
        participants: [
          { userId: OTHER_UID, name: 'Other' },
          { userId: BANNED_UID, name: 'Banned Participant' }
        ],
        participantIds: [OTHER_UID, BANNED_UID],
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now()
      });

      const openSched2 = buildFutureKuwaitSchedule(13, '20:00', '21:30');
      await setDoc(doc(db, 'games', 'game-joinable'), {
        id: 'game-joinable',
        organizerId: OTHER_UID,
        title: 'Padel Open Match',
        sport: 'Padel',
        date: openSched2.date,
        startTime: openSched2.startTime,
        endTime: openSched2.endTime,
        endAt: openSched2.endAt,
        courtName: 'Salmiya Padel 1',
        maxPlayers: 4,
        currentPlayers: 1,
        pricePerPlayerKWD: 3,
        status: 'Open',
        participants: [{ userId: OTHER_UID, name: 'Other' }],
        participantIds: [OTHER_UID],
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now()
      });

      const openSched3 = buildFutureKuwaitSchedule(14, '20:00', '21:30');
      await setDoc(doc(db, 'games', 'game-owned-by-banned'), {
        id: 'game-owned-by-banned',
        organizerId: BANNED_UID,
        title: 'Old Match by Banned Host',
        sport: 'Padel',
        date: openSched3.date,
        startTime: openSched3.startTime,
        endTime: openSched3.endTime,
        endAt: openSched3.endAt,
        courtName: 'Salmiya Padel 2',
        maxPlayers: 4,
        currentPlayers: 1,
        pricePerPlayerKWD: 3,
        status: 'Open',
        participants: [{ userId: BANNED_UID, name: 'Banned' }],
        participantIds: [BANNED_UID],
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now()
      });

      const pastSched = buildFutureKuwaitSchedule(-3, '18:00', '19:30');
      await setDoc(doc(db, 'games', 'game-completed-rateable'), {
        id: 'game-completed-rateable',
        organizerId: OTHER_UID,
        title: 'Completed Padel Match',
        sport: 'Padel',
        date: pastSched.date,
        startTime: pastSched.startTime,
        endTime: pastSched.endTime,
        endAt: pastSched.endAt,
        courtName: 'Salmiya Padel 1',
        maxPlayers: 4,
        currentPlayers: 2,
        pricePerPlayerKWD: 3,
        status: 'Completed',
        participants: [
          { userId: OTHER_UID, name: 'Other' },
          { userId: HOST_RESTRICTED_UID, name: 'Restricted Player' }
        ],
        participantIds: [OTHER_UID, HOST_RESTRICTED_UID],
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now()
      });
    });
  });

  // Scenario 1
  it('1. Banned user CANNOT delete their own users/{uid} document (standalone or batched)', async () => {
    const db = testEnv.authenticatedContext(BANNED_UID, { auth_time: nowAuthTimeSeconds() }).firestore();
    await assertFails(deleteDoc(doc(db, 'users', BANNED_UID)));

    const batch = writeBatch(db);
    batch.delete(doc(db, 'users', BANNED_UID));
    batch.delete(doc(db, 'users', BANNED_UID, 'private', 'account'));
    await assertFails(batch.commit());
  });

  // Scenario 2
  it('2. Banned user CANNOT recreate users/{uid} even if profile document is missing', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await deleteDoc(doc(ctx.firestore(), 'users', BANNED_UID));
    });
    const db = testEnv.authenticatedContext(BANNED_UID).firestore();
    await assertFails(
      setDoc(doc(db, 'users', BANNED_UID), {
        id: BANNED_UID,
        uid: BANNED_UID,
        name: 'Fresh Name',
        username: 'fresh_banned',
        canOrganize: true,
        isBanned: false,
        role: 'player'
      })
    );
  });

  // Scenario 3
  it('3. Hosting-restricted user CANNOT delete their own users/{uid} document', async () => {
    const db = testEnv
      .authenticatedContext(HOST_RESTRICTED_UID, { auth_time: nowAuthTimeSeconds() })
      .firestore();
    await assertFails(deleteDoc(doc(db, 'users', HOST_RESTRICTED_UID)));

    const batch = writeBatch(db);
    batch.delete(doc(db, 'users', HOST_RESTRICTED_UID));
    batch.delete(doc(db, 'users', HOST_RESTRICTED_UID, 'private', 'account'));
    await assertFails(batch.commit());
  });

  // Scenario 4
  it('4. Hosting-restricted user CANNOT recreate users/{uid} with canOrganize=true (only false allowed)', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await deleteDoc(doc(ctx.firestore(), 'users', HOST_RESTRICTED_UID));
    });
    const db = testEnv.authenticatedContext(HOST_RESTRICTED_UID).firestore();

    await assertFails(
      setDoc(doc(db, 'users', HOST_RESTRICTED_UID), {
        id: HOST_RESTRICTED_UID,
        uid: HOST_RESTRICTED_UID,
        name: 'Recovered Restricted',
        username: 'recovered_restricted',
        canOrganize: true,
        role: 'player'
      })
    );

    await assertSucceeds(
      setDoc(doc(db, 'users', HOST_RESTRICTED_UID), {
        id: HOST_RESTRICTED_UID,
        uid: HOST_RESTRICTED_UID,
        name: 'Recovered Restricted',
        username: 'recovered_restricted',
        canOrganize: false,
        role: 'player'
      })
    );
  });

  // Scenario 5
  it('5. Restricted or banned user CANNOT self-update canOrganize or isBanned on users/{uid}', async () => {
    const restrictedDb = testEnv.authenticatedContext(HOST_RESTRICTED_UID).firestore();
    await assertFails(updateDoc(doc(restrictedDb, 'users', HOST_RESTRICTED_UID), { canOrganize: true }));

    const bannedDb = testEnv.authenticatedContext(BANNED_UID).firestore();
    await assertFails(updateDoc(doc(bannedDb, 'users', BANNED_UID), { isBanned: false }));
    await assertFails(updateDoc(doc(bannedDb, 'users', BANNED_UID), { bio: 'Spam while banned' }));
  });

  // Scenario 6
  it('6. Regular user CANNOT create, update, or delete userModeration/{uid}', async () => {
    const db = testEnv.authenticatedContext(ACTIVE_UID).firestore();
    const nowIso = new Date().toISOString();
    await assertFails(
      setDoc(doc(db, 'userModeration', ACTIVE_UID), {
        userId: ACTIVE_UID,
        isBanned: false,
        canOrganize: true,
        updatedAt: nowIso,
        updatedBy: ACTIVE_UID
      })
    );

    const bannedDb = testEnv.authenticatedContext(BANNED_UID).firestore();
    await assertFails(updateDoc(doc(bannedDb, 'userModeration', BANNED_UID), { isBanned: false }));
    await assertFails(deleteDoc(doc(bannedDb, 'userModeration', BANNED_UID)));
  });

  // Scenario 7
  it('7. Regular user CANNOT read another user’s userModeration/{otherUid} (private reasons protected)', async () => {
    const db = testEnv.authenticatedContext(ACTIVE_UID).firestore();
    await assertFails(getDoc(doc(db, 'userModeration', BANNED_UID)));
  });

  // Scenario 8
  it('8. Owner CAN get own userModeration/{uid} but CANNOT list userModeration collection', async () => {
    const db = testEnv.authenticatedContext(BANNED_UID).firestore();
    await assertSucceeds(getDoc(doc(db, 'userModeration', BANNED_UID)));
    await assertFails(getDocs(collection(db, 'userModeration')));
  });

  // Scenario 9
  it('9. Verified admin CAN read, list, create, update, and delete userModeration/{userId}', async () => {
    const db = testEnv
      .authenticatedContext(ADMIN_UID, { email: ADMIN_EMAIL, email_verified: true })
      .firestore();
    const nowIso = new Date().toISOString();

    await assertSucceeds(getDoc(doc(db, 'userModeration', BANNED_UID)));
    await assertSucceeds(getDocs(collection(db, 'userModeration')));
    await assertSucceeds(
      setDoc(doc(db, 'userModeration', OTHER_UID), {
        userId: OTHER_UID,
        isBanned: false,
        canOrganize: false,
        hostingRestrictionReason: 'Admin restriction',
        updatedAt: nowIso,
        updatedBy: ADMIN_UID
      })
    );
    await assertSucceeds(
      updateDoc(doc(db, 'userModeration', OTHER_UID), {
        canOrganize: true,
        updatedAt: nowIso,
        updatedBy: ADMIN_UID
      })
    );
    await assertSucceeds(deleteDoc(doc(db, 'userModeration', OTHER_UID)));
  });

  // Scenario 10
  it('10. Banned user CANNOT create a game even with valid atomic hostingLimits/{uid}', async () => {
    const db = testEnv.authenticatedContext(BANNED_UID).firestore();
    const newGameId = 'game-banned-attempt';
    const batch = writeBatch(db);
    batch.set(doc(db, 'games', newGameId), buildValidGamePayload(newGameId, BANNED_UID));
    batch.set(doc(db, 'hostingLimits', BANNED_UID), {
      userId: BANNED_UID,
      dailyCount: 1,
      lastPublishedAt: serverTimestamp(),
      lastGameId: newGameId,
      updatedAt: serverTimestamp()
    });
    await assertFails(batch.commit());
  });

  // Scenario 11
  it('11. Hosting-restricted user CANNOT create a game or write hostingLimits/{uid}', async () => {
    const db = testEnv.authenticatedContext(HOST_RESTRICTED_UID).firestore();
    const newGameId = 'game-restricted-attempt';
    const batch = writeBatch(db);
    batch.set(doc(db, 'games', newGameId), buildValidGamePayload(newGameId, HOST_RESTRICTED_UID));
    batch.set(doc(db, 'hostingLimits', HOST_RESTRICTED_UID), {
      userId: HOST_RESTRICTED_UID,
      dailyCount: 1,
      lastPublishedAt: serverTimestamp(),
      lastGameId: newGameId,
      updatedAt: serverTimestamp()
    });
    await assertFails(batch.commit());
  });

  // Scenario 12
  it('12. Banned user CANNOT join a game', async () => {
    const db = testEnv.authenticatedContext(BANNED_UID).firestore();
    await assertFails(
      updateDoc(doc(db, 'games', 'game-joinable'), {
        participants: [
          { userId: OTHER_UID, name: 'Other' },
          { userId: BANNED_UID, name: 'Banned' }
        ],
        participantIds: [OTHER_UID, BANNED_UID],
        currentPlayers: 2,
        status: 'Open',
        updatedAt: serverTimestamp()
      })
    );
  });

  // Scenario 13
  it('13. Banned user CANNOT leave, edit, or delete games', async () => {
    const db = testEnv.authenticatedContext(BANNED_UID).firestore();
    // Leave attempt
    await assertFails(
      updateDoc(doc(db, 'games', GAME_ID), {
        participants: [{ userId: OTHER_UID, name: 'Other' }],
        participantIds: [OTHER_UID],
        currentPlayers: 1,
        status: 'Open',
        updatedAt: serverTimestamp()
      })
    );
    // Edit own previously created game attempt
    await assertFails(
      updateDoc(doc(db, 'games', 'game-owned-by-banned'), {
        title: 'Edited while banned'
      })
    );
    // Delete own previously created game attempt
    await assertFails(deleteDoc(doc(db, 'games', 'game-owned-by-banned')));
  });

  // Scenario 14
  it('14. Banned user CANNOT send game chat messages', async () => {
    const db = testEnv.authenticatedContext(BANNED_UID).firestore();
    await assertFails(
      setDoc(doc(db, 'games', GAME_ID, 'messages', 'msg-banned-1'), {
        gameId: GAME_ID,
        senderId: BANNED_UID,
        senderName: 'Banned',
        text: 'Hello from banned account',
        createdAt: new Date().toISOString()
      })
    );
  });

  // Scenario 15
  it('15. Banned user CANNOT send or accept game invites', async () => {
    const db = testEnv.authenticatedContext(BANNED_UID).firestore();
    await assertFails(
      setDoc(doc(db, 'games', 'game-owned-by-banned', 'invites', ACTIVE_UID), {
        id: ACTIVE_UID,
        gameId: 'game-owned-by-banned',
        inviterId: BANNED_UID,
        inviteeId: ACTIVE_UID,
        status: 'pending',
        createdAt: new Date().toISOString()
      })
    );

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'games', 'game-joinable', 'invites', BANNED_UID), {
        id: BANNED_UID,
        gameId: 'game-joinable',
        inviterId: OTHER_UID,
        inviteeId: BANNED_UID,
        status: 'pending',
        createdAt: new Date().toISOString()
      });
    });

    await assertFails(
      updateDoc(doc(db, 'games', 'game-joinable', 'invites', BANNED_UID), {
        status: 'accepted',
        respondedAt: new Date().toISOString()
      })
    );
  });

  // Scenario 16
  it('16. Banned user CANNOT submit player ratings', async () => {
    const db = testEnv.authenticatedContext(BANNED_UID).firestore();
    const ratingId = `${GAME_ID}_${BANNED_UID}_${OTHER_UID}`;
    await assertFails(
      setDoc(doc(db, 'ratings', ratingId), {
        gameId: GAME_ID,
        raterId: BANNED_UID,
        targetUserId: OTHER_UID,
        rating: 1,
        createdAt: new Date().toISOString()
      })
    );
  });

  // Scenario 17
  it('17. Banned user CANNOT follow, add friends, or send friend requests', async () => {
    const db = testEnv.authenticatedContext(BANNED_UID).firestore();
    const nowIso = new Date().toISOString();
    await assertFails(
      setDoc(doc(db, 'users', BANNED_UID, 'following', OTHER_UID), {
        userId: OTHER_UID,
        createdAt: nowIso
      })
    );
    await assertFails(
      setDoc(doc(db, 'users', OTHER_UID, 'followers', BANNED_UID), {
        userId: BANNED_UID,
        createdAt: nowIso
      })
    );
    await assertFails(
      setDoc(doc(db, 'users', OTHER_UID, 'friendRequests', BANNED_UID), {
        requesterId: BANNED_UID,
        recipientId: OTHER_UID,
        status: 'pending',
        createdAt: nowIso
      })
    );
    await assertFails(
      setDoc(doc(db, 'users', BANNED_UID, 'friends', OTHER_UID), {
        userId: OTHER_UID,
        createdAt: nowIso
      })
    );
  });

  // Scenario 18
  it('18. Banned user CANNOT spam notifications or write legacy collections', async () => {
    const db = testEnv.authenticatedContext(BANNED_UID).firestore();
    const nowIso = new Date().toISOString();

    await assertFails(
      setDoc(doc(db, 'users', OTHER_UID, 'notifications', 'notif-1'), {
        userId: OTHER_UID,
        actorId: BANNED_UID,
        type: 'friend_request',
        read: false,
        title: 'Hi',
        body: 'Spam',
        createdAt: nowIso
      })
    );
    await assertFails(
      setDoc(doc(db, 'notifications', 'legacy-notif-1'), {
        userId: OTHER_UID,
        read: false
      })
    );
    await assertFails(
      setDoc(doc(db, 'chatMessages', 'legacy-chat-1'), {
        senderId: BANNED_UID,
        text: 'Legacy chat bypass'
      })
    );
    await assertFails(
      setDoc(doc(db, 'gameParticipants', 'legacy-part-1'), {
        userId: BANNED_UID,
        gameId: GAME_ID
      })
    );
    await assertFails(
      setDoc(doc(db, 'payments', 'legacy-pay-1'), {
        userId: BANNED_UID,
        gameId: GAME_ID
      })
    );
  });

  // Scenario 19
  it('19. Banned or hosting-restricted user CANNOT create courtBookings; banned cannot mutate game payments/WAMD', async () => {
    const bannedDb = testEnv.authenticatedContext(BANNED_UID).firestore();
    const restrictedDb = testEnv.authenticatedContext(HOST_RESTRICTED_UID).firestore();

    await assertFails(
      setDoc(doc(bannedDb, 'courtBookings', 'booking-banned-1'), {
        organizerId: BANNED_UID,
        courtName: 'Salmiya Court 1'
      })
    );
    await assertFails(
      setDoc(doc(restrictedDb, 'courtBookings', 'booking-restricted-1'), {
        organizerId: HOST_RESTRICTED_UID,
        courtName: 'Salmiya Court 1'
      })
    );
    await assertFails(
      setDoc(doc(bannedDb, 'games', GAME_ID, 'paymentLinkRequests', BANNED_UID), {
        requesterId: BANNED_UID,
        gameId: GAME_ID,
        status: 'pending'
      })
    );
    await assertFails(
      setDoc(doc(bannedDb, 'games', 'game-owned-by-banned', 'costSharingDetails', 'wamd'), {
        gameId: 'game-owned-by-banned',
        wamdPhoneNumber: '+96550000000'
      })
    );
  });

  // Scenario 20
  it('20. Hosting-restricted (non-banned) user CAN still join games, chat, rate completed games, and follow atomically', async () => {
    const db = testEnv.authenticatedContext(HOST_RESTRICTED_UID).firestore();
    const nowIso = new Date().toISOString();

    const joinBatch = writeBatch(db);
    joinBatch.update(doc(db, 'games', 'game-joinable'), {
      participants: [
        { userId: OTHER_UID, name: 'Other' },
        { userId: HOST_RESTRICTED_UID, name: 'Restricted Player' }
      ],
      participantIds: [OTHER_UID, HOST_RESTRICTED_UID],
      currentPlayers: 2,
      status: 'Open',
      updatedAt: serverTimestamp()
    });
    joinBatch.set(doc(db, 'games', 'game-joinable', 'participants', HOST_RESTRICTED_UID), {
      gameId: 'game-joinable',
      userId: HOST_RESTRICTED_UID,
      role: 'player',
      name: 'Restricted Player',
      paidAmountKWD: 0,
      attendanceConfirmed: false,
      joinedAt: nowIso
    });
    await assertSucceeds(joinBatch.commit());

    await assertSucceeds(
      setDoc(doc(db, 'games', 'game-joinable', 'messages', 'msg-ok-1'), {
        gameId: 'game-joinable',
        senderId: HOST_RESTRICTED_UID,
        senderName: 'Restricted Player',
        text: 'See you on court!',
        createdAt: nowIso
      })
    );

    await assertSucceeds(
      setDoc(doc(db, 'ratings', `game-completed-rateable_${HOST_RESTRICTED_UID}_${OTHER_UID}`), {
        gameId: 'game-completed-rateable',
        raterId: HOST_RESTRICTED_UID,
        targetUserId: OTHER_UID,
        rating: 5,
        createdAt: nowIso
      })
    );

    const followBatch = writeBatch(db);
    followBatch.set(doc(db, 'users', HOST_RESTRICTED_UID, 'following', OTHER_UID), {
      userId: OTHER_UID,
      createdAt: nowIso
    });
    followBatch.set(doc(db, 'users', OTHER_UID, 'followers', HOST_RESTRICTED_UID), {
      userId: HOST_RESTRICTED_UID,
      createdAt: nowIso
    });
    await assertSucceeds(followBatch.commit());
  });

  // Scenario 21
  it('21. Temporary ban enforces server request.time (future blocks; expired automatically unblocks)', async () => {
    const nowIso = new Date().toISOString();
    const activeBannedDb = testEnv.authenticatedContext(TEMP_BANNED_ACTIVE_UID).firestore();
    const blockedFollow = writeBatch(activeBannedDb);
    blockedFollow.set(doc(activeBannedDb, 'users', TEMP_BANNED_ACTIVE_UID, 'following', OTHER_UID), {
      userId: OTHER_UID,
      createdAt: nowIso
    });
    blockedFollow.set(doc(activeBannedDb, 'users', OTHER_UID, 'followers', TEMP_BANNED_ACTIVE_UID), {
      userId: TEMP_BANNED_ACTIVE_UID,
      createdAt: nowIso
    });
    await assertFails(blockedFollow.commit());

    const expiredBannedDb = testEnv.authenticatedContext(TEMP_BANNED_EXPIRED_UID).firestore();
    const allowedFollow = writeBatch(expiredBannedDb);
    allowedFollow.set(doc(expiredBannedDb, 'users', TEMP_BANNED_EXPIRED_UID, 'following', OTHER_UID), {
      userId: OTHER_UID,
      createdAt: nowIso
    });
    allowedFollow.set(doc(expiredBannedDb, 'users', OTHER_UID, 'followers', TEMP_BANNED_EXPIRED_UID), {
      userId: TEMP_BANNED_EXPIRED_UID,
      createdAt: nowIso
    });
    await assertSucceeds(allowedFollow.commit());
  });

  // Scenario 22
  it('22. Temporary hosting restriction enforces server request.time (future blocks; expired allows hosting)', async () => {
    const nowIso = new Date().toISOString();
    const activeHostDb = testEnv.authenticatedContext(TEMP_HOST_ACTIVE_UID).firestore();
    const blockedGameId = 'game-temp-host-blocked';
    const b1 = writeBatch(activeHostDb);
    b1.set(doc(activeHostDb, 'games', blockedGameId), buildValidGamePayload(blockedGameId, TEMP_HOST_ACTIVE_UID));
    b1.set(doc(activeHostDb, 'hostingLimits', TEMP_HOST_ACTIVE_UID), {
      userId: TEMP_HOST_ACTIVE_UID,
      dailyCount: 1,
      lastPublishedAt: serverTimestamp(),
      lastGameId: blockedGameId,
      updatedAt: serverTimestamp()
    });
    b1.set(doc(activeHostDb, 'games', blockedGameId, 'participants', TEMP_HOST_ACTIVE_UID), {
      gameId: blockedGameId,
      userId: TEMP_HOST_ACTIVE_UID,
      role: 'organizer',
      name: 'Host',
      paidAmountKWD: 0,
      attendanceConfirmed: false,
      joinedAt: nowIso
    });
    await assertFails(b1.commit());

    const expiredHostDb = testEnv.authenticatedContext(TEMP_HOST_EXPIRED_UID).firestore();
    const allowedGameId = 'game-temp-host-allowed';
    const b2 = writeBatch(expiredHostDb);
    b2.set(doc(expiredHostDb, 'games', allowedGameId), buildValidGamePayload(allowedGameId, TEMP_HOST_EXPIRED_UID));
    b2.set(doc(expiredHostDb, 'hostingLimits', TEMP_HOST_EXPIRED_UID), {
      userId: TEMP_HOST_EXPIRED_UID,
      dailyCount: 1,
      lastPublishedAt: serverTimestamp(),
      lastGameId: allowedGameId,
      updatedAt: serverTimestamp()
    });
    b2.set(doc(expiredHostDb, 'games', allowedGameId, 'participants', TEMP_HOST_EXPIRED_UID), {
      gameId: allowedGameId,
      userId: TEMP_HOST_EXPIRED_UID,
      role: 'organizer',
      name: 'Host',
      paidAmountKWD: 0,
      attendanceConfirmed: false,
      joinedAt: nowIso
    });
    await assertSucceeds(b2.commit());
  });

  // Scenario 23
  it('23. Unmigrated legacy banned user (no userModeration doc yet) is STILL blocked everywhere', async () => {
    const legacyDb = testEnv
      .authenticatedContext(LEGACY_BANNED_UID, { auth_time: nowAuthTimeSeconds() })
      .firestore();

    await assertFails(deleteDoc(doc(legacyDb, 'users', LEGACY_BANNED_UID)));
    await assertFails(
      setDoc(doc(legacyDb, 'users', LEGACY_BANNED_UID, 'following', OTHER_UID), {
        userId: OTHER_UID,
        createdAt: new Date().toISOString()
      })
    );
    await assertFails(
      setDoc(doc(legacyDb, 'courtBookings', 'legacy-booking-1'), {
        organizerId: LEGACY_BANNED_UID,
        courtName: 'Court 1'
      })
    );
  });

  // Scenario 24
  it('24. Banned user RETAINS access to support tickets, safety reports, personal blocks, and private account', async () => {
    const db = testEnv.authenticatedContext(BANNED_UID).firestore();
    const nowIso = new Date().toISOString();

    await assertSucceeds(
      setDoc(doc(db, 'supportTickets', 'ticket-appeal-1'), {
        userId: BANNED_UID,
        ticketNumber: 'TKT-9001',
        subject: 'Suspension Appeal',
        description: 'Requesting review of my account suspension.',
        category: 'account_profile',
        status: 'open',
        origin: 'help_and_support',
        createdAt: nowIso
      })
    );

    await assertSucceeds(
      setDoc(doc(db, 'supportTickets', 'ticket-appeal-1', 'messages', 'msg-1'), {
        senderId: BANNED_UID,
        senderRole: 'user',
        content: 'Additional context for support team.',
        isInternalNote: false,
        createdAt: nowIso
      })
    );

    await assertSucceeds(
      setDoc(doc(db, 'reports', 'rep-safety-1'), {
        id: 'rep-safety-1',
        reporterId: BANNED_UID,
        reportedUserId: OTHER_UID,
        reason: 'harassment',
        status: 'open',
        createdAt: nowIso
      })
    );

    await assertSucceeds(
      setDoc(doc(db, 'users', BANNED_UID, 'blocked', OTHER_UID), {
        id: OTHER_UID,
        userId: BANNED_UID,
        blockedUserId: OTHER_UID,
        createdAt: nowIso
      })
    );

    await assertSucceeds(getDoc(doc(db, 'users', BANNED_UID, 'private', 'account')));
  });

  // Scenario 25
  it('25. Unrestricted user retains normal hosting (with hostingLimits) and atomic re-authenticated voluntary deletion, while standalone users/{uid} delete is denied', async () => {
    // 25a. Normal hosting works with atomic hostingLimits
    const dbFresh = testEnv
      .authenticatedContext(ACTIVE_UID, { auth_time: nowAuthTimeSeconds() })
      .firestore();
    const gameId = 'game-active-ok-1';
    const hostBatch = writeBatch(dbFresh);
    hostBatch.set(doc(dbFresh, 'games', gameId), buildValidGamePayload(gameId, ACTIVE_UID));
    hostBatch.set(doc(dbFresh, 'hostingLimits', ACTIVE_UID), {
      userId: ACTIVE_UID,
      dailyCount: 1,
      lastPublishedAt: serverTimestamp(),
      lastGameId: gameId,
      updatedAt: serverTimestamp()
    });
    hostBatch.set(doc(dbFresh, 'games', gameId, 'participants', ACTIVE_UID), {
      gameId,
      userId: ACTIVE_UID,
      role: 'organizer',
      name: 'Host',
      paidAmountKWD: 0,
      attendanceConfirmed: false,
      joinedAt: new Date().toISOString()
    });
    await assertSucceeds(hostBatch.commit());

    // 25b. Standalone delete of users/{uid} (without deleting private/account) is DENIED
    await assertFails(deleteDoc(doc(dbFresh, 'users', ACTIVE_UID)));

    // 25c. Stale auth_time (> 300s ago) atomic deletion is DENIED
    const dbStale = testEnv
      .authenticatedContext(ACTIVE_UID, { auth_time: nowAuthTimeSeconds() - 600 })
      .firestore();
    const staleBatch = writeBatch(dbStale);
    staleBatch.delete(doc(dbStale, 'users', ACTIVE_UID));
    staleBatch.delete(doc(dbStale, 'users', ACTIVE_UID, 'private', 'account'));
    await assertFails(staleBatch.commit());

    // 25d. Freshly re-authenticated atomic voluntary account deletion SUCCEEDS
    const deleteBatch = writeBatch(dbFresh);
    deleteBatch.delete(doc(dbFresh, 'users', ACTIVE_UID));
    deleteBatch.delete(doc(dbFresh, 'users', ACTIVE_UID, 'private', 'account'));
    await assertSucceeds(deleteBatch.commit());

    // 25e. hostingLimits/{uid} still cannot be deleted even after voluntary deletion
    await assertFails(deleteDoc(doc(dbFresh, 'hostingLimits', ACTIVE_UID)));
  });

  // Scenario 26 — End-to-End Verification of Actual banPlayerInFirestore / unbanPlayerInFirestore against Real firestore.rules
  it('26. Actual admin ban/unban/hosting-restriction client flows succeed on /userModeration/{uid} (with or without /users/{uid}), enforce live bans, and reject non-admins', async () => {
    const adminDb = testEnv
      .authenticatedContext(ADMIN_UID, {
        email: ADMIN_EMAIL,
        email_verified: true,
        auth_time: nowAuthTimeSeconds()
      })
      .firestore();

    _setTestDbInstance(adminDb as any);
    _setTestAuthInstance({
      currentUser: {
        uid: ADMIN_UID,
        email: ADMIN_EMAIL,
        emailVerified: true
      }
    } as any);

    // 26a. Ban real existing user (ACTIVE_UID) temporarily via actual banPlayerInFirestore()
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    await assertSucceeds(
      banPlayerInFirestore(ACTIVE_UID, {
        isPermanent: false,
        expiresAt: futureIso,
        reason: 'Live emulator ban verification'
      })
    );

    // Verify authoritative /userModeration/{ACTIVE_UID} exists and immediately blocks ACTIVE_UID in Firestore Rules
    const activeDb = testEnv
      .authenticatedContext(ACTIVE_UID, { auth_time: nowAuthTimeSeconds() })
      .firestore();
    const modSnap = await assertSucceeds(getDoc(doc(activeDb, 'userModeration', ACTIVE_UID)));
    if (!modSnap.exists() || modSnap.data()?.isBanned !== true) {
      throw new Error('Expected authoritative userModeration record with isBanned=true');
    }
    await assertFails(
      setDoc(doc(activeDb, 'games', GAME_ID, 'messages', 'msg-after-ban'), {
        id: 'msg-after-ban',
        gameId: GAME_ID,
        senderId: ACTIVE_UID,
        senderName: 'Active',
        text: 'Should be blocked after ban',
        timestamp: new Date().toISOString()
      })
    );

    // 26b. Ban UID whose /users/{uid} does NOT exist (e.g. 'user-salem') — must succeed on /userModeration without failing on /users
    await assertSucceeds(
      banPlayerInFirestore('user-salem', {
        isPermanent: true,
        reason: 'Missing profile doc regression check'
      })
    );
    const salemModSnap = await assertSucceeds(getDoc(doc(adminDb, 'userModeration', 'user-salem')));
    if (!salemModSnap.exists() || salemModSnap.data()?.isBanned !== true) {
      throw new Error('Expected authoritative userModeration/user-salem record');
    }

    // 26c. Unban ACTIVE_UID via actual unbanPlayerInFirestore() and verify ban is lifted
    await assertSucceeds(unbanPlayerInFirestore(ACTIVE_UID, 'Verified appeal'));
    const unbannedSnap = await assertSucceeds(getDoc(doc(activeDb, 'userModeration', ACTIVE_UID)));
    if (unbannedSnap.data()?.isBanned !== false || unbannedSnap.data()?.canOrganize !== true) {
      throw new Error('Expected userModeration to be unbanned with canOrganize=true');
    }

    // 26d. Restrict hosting via actual setAthleteOrganizingStatus()
    await assertSucceeds(setAthleteOrganizingStatus(ACTIVE_UID, false, 'Repeated host no-shows'));
    const restrictedSnap = await assertSucceeds(getDoc(doc(activeDb, 'userModeration', ACTIVE_UID)));
    if (restrictedSnap.data()?.canOrganize !== false) {
      throw new Error('Expected userModeration canOrganize=false after hosting restriction');
    }

    // 26e. Ordinary non-admin user CANNOT invoke banPlayerInFirestore
    const otherDb = testEnv
      .authenticatedContext(OTHER_UID, { email: 'other@example.com', email_verified: true })
      .firestore();
    _setTestDbInstance(otherDb as any);
    _setTestAuthInstance({
      currentUser: {
        uid: OTHER_UID,
        email: 'other@example.com',
        emailVerified: true
      }
    } as any);

    await expect(
      banPlayerInFirestore(ACTIVE_UID, { isPermanent: true, reason: 'Unauthorized attempt' })
    ).rejects.toThrow(/Missing or insufficient permissions/i);
    await assertFails(
      setDoc(doc(otherDb, 'userModeration', ACTIVE_UID), {
        userId: ACTIVE_UID,
        isBanned: true,
        canOrganize: false
      })
    );
  });
});
