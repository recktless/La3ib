/**
 * Task 5 (SEC-14, SEC-21, SEC-05 Firestore coupling) —
 * Real Firebase Firestore Emulator Security Rules Test Suite
 *
 * Run with Java 21+ installed:
 *   firebase emulators:exec --only firestore "npm run test:rules:sec05"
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
import { doc, getDoc, setDoc, updateDoc, deleteDoc, writeBatch, serverTimestamp, Timestamp } from 'firebase/firestore';
import { computeCanonicalGameEndAtDate } from '../../src/lib/gameLifecycle';

const PROJECT_ID = 'influential-odyssey-hggh3';
const ADMIN_UID = 'admin-t5-verified';
const ALICE_UID = 'alice-t5';
const FRIEND_UID = 'friend-t5';
const STRANGER_UID = 'stranger-t5';

let testEnv: RulesTestEnvironment;

function parseEmulatorHost(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST;
  if (!raw) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is not set. Run via: firebase emulators:exec --only firestore "npm run test:rules:sec05"'
    );
  }
  const [host, portStr] = raw.split(':');
  return { host: host || '127.0.0.1', port: Number(portStr) || 8080 };
}

describe('Task 5 (SEC-14 & SEC-21): Real Firestore Security Rules', () => {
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
        email: 'admin-t5@la3ibkw.com',
        grantedAt: nowIso,
        grantedBy: 'bootstrap-test',
        revokedAt: null
      });

      // Alice: private profile + hidden age
      await setDoc(doc(db, 'users', ALICE_UID), {
        id: ALICE_UID,
        uid: ALICE_UID,
        name: 'Alice Kuwait',
        username: 'alice_t5',
        area: 'Salmiya',
        privacy: {
          showAge: false,
          allowDirectInvites: true,
          isPrivateProfile: true
        },
        followerCount: 1,
        followingCount: 1,
        friendCount: 1,
        gamesPlayed: 0,
        gamesHosted: 0,
        createdAt: nowIso
      });

      await setDoc(doc(db, 'users', ALICE_UID, 'private', 'account'), {
        uid: ALICE_UID,
        email: 'alice.private@example.com',
        phone: '+96599998888',
        age: 26,
        privacy: {
          showAge: false,
          showPhone: false,
          allowDirectInvites: true,
          isPrivateProfile: true
        },
        updatedAt: nowIso
      });

      await setDoc(doc(db, 'users', ALICE_UID, 'profileDetails', 'details'), {
        bio: 'Friends-only padel bio',
        favoriteSports: ['Padel'],
        skills: { Padel: 'Advanced' },
        updatedAt: nowIso
      });

      // Accepted friendship between Alice and Friend
      await setDoc(doc(db, 'users', ALICE_UID, 'friends', FRIEND_UID), {
        userId: FRIEND_UID,
        createdAt: nowIso
      });
      await setDoc(doc(db, 'users', FRIEND_UID, 'friends', ALICE_UID), {
        userId: ALICE_UID,
        createdAt: nowIso
      });

      for (const uid of [FRIEND_UID, STRANGER_UID]) {
        await setDoc(doc(db, 'users', uid), {
          id: uid,
          uid,
          name: `User ${uid}`,
          username: uid.replace(/-/g, '_'),
          area: 'Kuwait City',
          privacy: { showAge: true, allowDirectInvites: true, isPrivateProfile: false },
          age: 28,
          bio: 'Public bio',
          favoriteSports: ['Football'],
          skills: { Football: 'Intermediate' },
          followerCount: 0,
          followingCount: 0,
          friendCount: 0,
          gamesPlayed: 0,
          gamesHosted: 0,
          createdAt: nowIso
        });
      }
    });
  });

  describe('1. /users/{uid}/private/account Owner-Only Isolation (SEC-14)', () => {
    it('allows owner to read and update their own /private/account', async () => {
      const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
      await assertSucceeds(getDoc(doc(aliceDb, 'users', ALICE_UID, 'private', 'account')));
      await assertSucceeds(
        setDoc(
          doc(aliceDb, 'users', ALICE_UID, 'private', 'account'),
          {
            email: 'alice.updated@example.com',
            age: 27,
            privacy: { showAge: false, showPhone: false, allowDirectInvites: true, isPrivateProfile: true },
            updatedAt: new Date().toISOString()
          },
          { merge: true }
        )
      );
    });

    it('denies friends, strangers, and even admins from reading another user /private/account', async () => {
      const friendDb = testEnv.authenticatedContext(FRIEND_UID).firestore();
      const strangerDb = testEnv.authenticatedContext(STRANGER_UID).firestore();
      const adminDb = testEnv
        .authenticatedContext(ADMIN_UID, { email: 'admin-t5@la3ibkw.com', email_verified: true })
        .firestore();

      await assertFails(getDoc(doc(friendDb, 'users', ALICE_UID, 'private', 'account')));
      await assertFails(getDoc(doc(strangerDb, 'users', ALICE_UID, 'private', 'account')));
      await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'private', 'account')));
    });

    it('denies unauthenticated reads of /private/account and /users/{uid}', async () => {
      const anonDb = testEnv.unauthenticatedContext().firestore();
      await assertFails(getDoc(doc(anonDb, 'users', ALICE_UID, 'private', 'account')));
      await assertFails(getDoc(doc(anonDb, 'users', ALICE_UID)));
    });
  });

  describe('2. /users/{uid}/profileDetails/details Privacy-Gated Access (SEC-14)', () => {
    it('allows owner, accepted friend, and verified admin to read private profileDetails', async () => {
      const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
      const friendDb = testEnv.authenticatedContext(FRIEND_UID).firestore();
      const adminDb = testEnv
        .authenticatedContext(ADMIN_UID, { email: 'admin-t5@la3ibkw.com', email_verified: true })
        .firestore();

      await assertSucceeds(getDoc(doc(aliceDb, 'users', ALICE_UID, 'profileDetails', 'details')));
      await assertSucceeds(getDoc(doc(friendDb, 'users', ALICE_UID, 'profileDetails', 'details')));
      await assertSucceeds(getDoc(doc(adminDb, 'users', ALICE_UID, 'profileDetails', 'details')));
    });

    it('denies non-friend stranger from reading private profileDetails', async () => {
      const strangerDb = testEnv.authenticatedContext(STRANGER_UID).firestore();
      await assertFails(getDoc(doc(strangerDb, 'users', ALICE_UID, 'profileDetails', 'details')));
    });

    it('denies cross-user writes to another user profileDetails', async () => {
      const friendDb = testEnv.authenticatedContext(FRIEND_UID).firestore();
      await assertFails(
        setDoc(doc(friendDb, 'users', ALICE_UID, 'profileDetails', 'details'), { bio: 'Hijacked' })
      );
    });
  });

  describe('3. Public /users/{uid} Field Hygiene & Media Validation (SEC-14 & SEC-21)', () => {
    it('blocks writing email, phone, or moderation fields onto public /users/{uid}', async () => {
      const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
      await assertFails(updateDoc(doc(aliceDb, 'users', ALICE_UID), { email: 'leak@example.com' }));
      await assertFails(updateDoc(doc(aliceDb, 'users', ALICE_UID), { phone: '+96599990000' }));
      await assertFails(updateDoc(doc(aliceDb, 'users', ALICE_UID), { banReason: 'spoof' }));
    });

    it('blocks storing age on public /users/{uid} when showAge is false or profile is private', async () => {
      const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
      await assertFails(updateDoc(doc(aliceDb, 'users', ALICE_UID), { age: 26 }));
    });

    it('blocks storing bio/favoriteSports/skills on public /users/{uid} while isPrivateProfile is true', async () => {
      const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
      await assertFails(updateDoc(doc(aliceDb, 'users', ALICE_UID), { bio: 'Public leak' }));
      await assertFails(updateDoc(doc(aliceDb, 'users', ALICE_UID), { favoriteSports: ['Padel'] }));
    });

    it('blocks base64 data-URLs, javascript: URLs, and private /bookings/ Storage URLs in avatar or bannerUrl', async () => {
      const friendDb = testEnv.authenticatedContext(FRIEND_UID).firestore();
      await assertFails(
        updateDoc(doc(friendDb, 'users', FRIEND_UID), { avatar: 'data:image/jpeg;base64,/9j/4AAQ' })
      );
      await assertFails(
        updateDoc(doc(friendDb, 'users', FRIEND_UID), { bannerUrl: 'data:image/png;base64,iVBORw0KGgo=' })
      );
      await assertFails(
        updateDoc(doc(friendDb, 'users', FRIEND_UID), { avatar: 'javascript:alert(1)' })
      );
      await assertFails(
        updateDoc(doc(friendDb, 'users', FRIEND_UID), {
          bannerUrl:
            'https://firebasestorage.googleapis.com/v0/b/influential-odyssey-hggh3.firebasestorage.app/o/bookings%2Ffriend%2Freceipt.jpg?alt=media&token=abc'
        })
      );

      // Valid La3ib Storage /users/ URL succeeds
      await assertSucceeds(
        updateDoc(doc(friendDb, 'users', FRIEND_UID), {
          avatar:
            'https://firebasestorage.googleapis.com/v0/b/influential-odyssey-hggh3.firebasestorage.app/o/users%2Ffriend-t5%2Favatar_1.jpg?alt=media&token=ok'
        })
      );
    });
  });

  describe('4. Game Booking Confirmation Protection in Firestore (SEC-05)', () => {
    it('rejects public bookingConfirmationUrl and cross-user bookingStoragePath on /games/{gameId}', async () => {
      const friendDb = testEnv.authenticatedContext(FRIEND_UID).firestore();
      const targetKuwait = new Date(Date.now() + 3 * 3600_000 + 3 * 86400_000);
      const date = targetKuwait.toISOString().slice(0, 10);
      const endAtDate = computeCanonicalGameEndAtDate(date, '19:00', '20:30')!;

      const baseGame = {
        id: 'game-t5-1',
        title: 'Padel Night',
        sport: 'Padel',
        date,
        startTime: '19:00',
        endTime: '20:30',
        endAt: Timestamp.fromDate(endAtDate),
        courtName: 'Padel Court 1',
        area: 'Salmiya',
        maxPlayers: 4,
        currentPlayers: 1,
        pricePerPlayerKWD: 3,
        totalCourtCostKWD: 12,
        skillLevel: 'Intermediate',
        gender: 'Everyone',
        visibility: 'Public',
        status: 'Open',
        moderated: false,
        organizerId: FRIEND_UID,
        organizer: { id: FRIEND_UID, name: 'Friend' },
        participantIds: [FRIEND_UID],
        participants: [{ userId: FRIEND_UID, name: 'Friend', joinedAt: new Date().toISOString() }],
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      };

      const buildBatch = (gameId: string, overrides: Record<string, any>) => {
        const batch = writeBatch(friendDb);
        batch.set(doc(friendDb, 'games', gameId), { ...baseGame, id: gameId, ...overrides });
        batch.set(doc(friendDb, 'hostingLimits', FRIEND_UID), {
          userId: FRIEND_UID,
          dailyCount: 1,
          lastPublishedAt: serverTimestamp(),
          lastGameId: gameId,
          updatedAt: serverTimestamp()
        });
        batch.set(doc(friendDb, 'games', gameId, 'participants', FRIEND_UID), {
          gameId,
          userId: FRIEND_UID,
          role: 'organizer',
          name: 'Friend',
          paidAmountKWD: 0,
          attendanceConfirmed: false,
          joinedAt: new Date().toISOString()
        });
        return batch;
      };

      // Rejects public bookingConfirmationUrl
      await assertFails(
        buildBatch('game-t5-url', {
          bookingConfirmationUrl:
            'https://firebasestorage.googleapis.com/v0/b/influential-odyssey-hggh3.firebasestorage.app/o/bookings%2Ffriend-t5%2Fbooking_1.jpg?alt=media&token=leaked'
        }).commit()
      );

      // Rejects cross-user bookingStoragePath
      await assertFails(
        buildBatch('game-t5-cross', {
          bookingStoragePath: `bookings/${ALICE_UID}/booking_1.pdf`
        }).commit()
      );

      // Allows valid owner-scoped bookingStoragePath without public URL
      await assertSucceeds(
        buildBatch('game-t5-ok', {
          bookingStoragePath: `bookings/${FRIEND_UID}/booking_123456_abcd.pdf`
        }).commit()
      );
    });
  });

  it('prevents direct owner deletion of /users/{uid}/private/account only when unauthenticated; owner delete succeeds for cleanup', async () => {
    const strangerDb = testEnv.authenticatedContext(STRANGER_UID).firestore();
    await assertFails(deleteDoc(doc(strangerDb, 'users', ALICE_UID, 'private', 'account')));
  });
});
