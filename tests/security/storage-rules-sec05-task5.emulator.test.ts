/**
 * Task 5 & Task 7A (SEC-05 & SEC-21) — Real Firebase Storage Security Rules Emulator Test Suite
 *
 * Verifies cross-service Storage + Firestore rules against La3ib's named Firestore database:
 *   `ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d`
 *
 * Fixes applied in Task 7A:
 * - Seeds and clears the exact named Firestore database (`ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d`)
 *   via the Firestore Emulator admin REST API instead of `(default)`.
 * - Seeds canonical `/accountLifecycle/{uid}` tombstone records (`state: deleted_by_admin | deleted_by_user | deletion_pending`)
 *   instead of the non-existent `deletedAccounts` collection.
 * - Authenticates admin context with `email_verified: true` and explicitly verifies unverified & revoked admins are denied.
 *
 * Run with Java 21+ installed:
 *   firebase emulators:exec --only firestore,storage "npm run test:storage-rules"
 *
 * Intentionally FAILS if FIREBASE_STORAGE_EMULATOR_HOST or FIRESTORE_EMULATOR_HOST is not set.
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
import { ref, uploadBytes, getBytes, deleteObject } from 'firebase/storage';
import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  encodeFirestoreFields
} from '../../src/lib/serverAuth';

const PROJECT_ID = DEFAULT_FIREBASE_PROJECT_ID;
const NAMED_DATABASE_ID = DEFAULT_FIRESTORE_DATABASE_ID;

const ADMIN_UID = 'admin-st-verified';
const REVOKED_ADMIN_UID = 'admin-st-revoked';
const ALICE_UID = 'alice-st';
const BOB_UID = 'bob-st';
const BANNED_UID = 'banned-st';
const EXPIRED_BAN_UID = 'expired-ban-st';
const RESTRICTED_HOST_UID = 'restricted-host-st';
const EXPIRED_HOST_RESTRICTION_UID = 'expired-host-restriction-st';
const DELETED_BY_ADMIN_UID = 'deleted-admin-st';
const DELETED_BY_USER_UID = 'deleted-user-st';
const DELETION_PENDING_UID = 'deletion-pending-st';

let testEnv: RulesTestEnvironment;
let firestoreEmulatorOrigin = '';

function parseHostPort(envVar: string, defaultPort: number): { host: string; port: number } {
  const raw = process.env[envVar];
  if (!raw) {
    throw new Error(
      `${envVar} is not set. Run via: firebase emulators:exec --only firestore,storage "npm run test:storage-rules"`
    );
  }
  const [host, portStr] = raw.split(':');
  return { host: host || '127.0.0.1', port: Number(portStr) || defaultPort };
}

function makeBytes(size: number): Uint8Array {
  return new Uint8Array(size).fill(0x41);
}

/**
 * Clears all documents in the named Firestore database inside the Firestore Emulator.
 */
async function clearNamedFirestoreEmulatorDb(): Promise<void> {
  const url = `${firestoreEmulatorOrigin}/emulator/v1/projects/${encodeURIComponent(
    PROJECT_ID
  )}/databases/${encodeURIComponent(NAMED_DATABASE_ID)}/documents`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer owner' }
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Failed to clear named Firestore emulator DB (${res.status}): ${txt}`);
  }
}

/**
 * Seeds a document directly into La3ib's named Firestore database in the Firestore Emulator
 * using the emulator's owner token (bypasses Firestore rules for test fixtures).
 * Supports native Firestore `timestampValue` entries via `{ __timestampIso: string }`.
 */
function encodeFixtureValue(val: unknown): Record<string, unknown> {
  if (val && typeof val === 'object' && '__timestampIso' in (val as Record<string, unknown>)) {
    return { timestampValue: String((val as Record<string, unknown>).__timestampIso) };
  }
  const encoded = encodeFirestoreFields({ v: val });
  return encoded.v;
}

async function seedNamedFirestoreDoc(
  collectionName: string,
  docId: string,
  data: Record<string, unknown>
): Promise<void> {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    fields[k] = encodeFixtureValue(v);
  }

  const url = `${firestoreEmulatorOrigin}/v1/projects/${encodeURIComponent(
    PROJECT_ID
  )}/databases/${encodeURIComponent(NAMED_DATABASE_ID)}/documents/${encodeURIComponent(
    collectionName
  )}/${encodeURIComponent(docId)}`;

  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer owner',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields })
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Failed to seed ${collectionName}/${docId} in named DB (${res.status}): ${txt}`);
  }
}

describe('Task 5 & 7A (SEC-05): Real Firebase Storage Security Rules (Named Firestore DB)', () => {
  beforeAll(async () => {
    const fsHost = parseHostPort('FIRESTORE_EMULATOR_HOST', 8080);
    const stHost = parseHostPort('FIREBASE_STORAGE_EMULATOR_HOST', 9199);
    firestoreEmulatorOrigin = `http://${fsHost.host}:${fsHost.port}`;

    const firestoreRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const storageRules = fs.readFileSync(path.resolve(process.cwd(), 'storage.rules'), 'utf8');

    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { host: fsHost.host, port: fsHost.port, rules: firestoreRules },
      storage: { host: stHost.host, port: stHost.port, rules: storageRules }
    });
  });

  afterAll(async () => {
    if (testEnv) await testEnv.cleanup();
  });

  beforeEach(async () => {
    await clearNamedFirestoreEmulatorDb();
    await testEnv.clearStorage();

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const pastIso = new Date(nowMs - 60 * 60 * 1000).toISOString();

    // Seed authoritative fixtures into the NAMED Firestore database (`ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d`)
    await seedNamedFirestoreDoc('admins', ADMIN_UID, {
      uid: ADMIN_UID,
      role: 'admin',
      active: true,
      email: 'admin-st@la3ibkw.com',
      grantedAt: nowIso,
      grantedBy: 'bootstrap-test',
      revokedAt: null
    });

    await seedNamedFirestoreDoc('admins', REVOKED_ADMIN_UID, {
      uid: REVOKED_ADMIN_UID,
      role: 'admin',
      active: false,
      email: 'revoked-admin-st@la3ibkw.com',
      grantedAt: pastIso,
      grantedBy: 'bootstrap-test',
      revokedAt: nowIso
    });

    await seedNamedFirestoreDoc('userModeration', BANNED_UID, {
      userId: BANNED_UID,
      isBanned: true,
      isSuspended: false,
      canOrganize: false,
      banReason: 'Rule violation',
      updatedAt: nowIso
    });

    await seedNamedFirestoreDoc('userModeration', EXPIRED_BAN_UID, {
      userId: EXPIRED_BAN_UID,
      isBanned: true,
      isSuspended: false,
      canOrganize: true,
      banExpiresAtTs: { __timestampIso: pastIso },
      updatedAt: nowIso
    });

    await seedNamedFirestoreDoc('userModeration', RESTRICTED_HOST_UID, {
      userId: RESTRICTED_HOST_UID,
      isBanned: false,
      isSuspended: false,
      canOrganize: false,
      hostingRestrictionReason: 'No-show organizer',
      updatedAt: nowIso
    });

    await seedNamedFirestoreDoc('userModeration', EXPIRED_HOST_RESTRICTION_UID, {
      userId: EXPIRED_HOST_RESTRICTION_UID,
      isBanned: false,
      isSuspended: false,
      canOrganize: false,
      hostingRestrictionExpiresAtTs: { __timestampIso: pastIso },
      updatedAt: nowIso
    });

    // Seed canonical `/accountLifecycle/{uid}` tombstones (NOT `deletedAccounts`)
    await seedNamedFirestoreDoc('accountLifecycle', DELETED_BY_ADMIN_UID, {
      uid: DELETED_BY_ADMIN_UID,
      state: 'deleted_by_admin',
      deletionType: 'admin',
      initiatedBy: ADMIN_UID,
      initiatedAt: nowIso,
      updatedAt: nowIso
    });

    await seedNamedFirestoreDoc('accountLifecycle', DELETED_BY_USER_UID, {
      uid: DELETED_BY_USER_UID,
      state: 'deleted_by_user',
      deletionType: 'voluntary',
      initiatedBy: DELETED_BY_USER_UID,
      initiatedAt: nowIso,
      updatedAt: nowIso
    });

    await seedNamedFirestoreDoc('accountLifecycle', DELETION_PENDING_UID, {
      uid: DELETION_PENDING_UID,
      state: 'deletion_pending',
      deletionType: 'voluntary',
      initiatedBy: DELETION_PENDING_UID,
      initiatedAt: nowIso,
      updatedAt: nowIso
    });

    // Seed existing Storage objects for read/delete tests
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const storage = ctx.storage();
      await uploadBytes(ref(storage, `bookings/${ALICE_UID}/existing_receipt.pdf`), makeBytes(512), {
        contentType: 'application/pdf'
      });
      await uploadBytes(ref(storage, `bookings/${DELETED_BY_ADMIN_UID}/stale_receipt.pdf`), makeBytes(512), {
        contentType: 'application/pdf'
      });
      await uploadBytes(ref(storage, `users/${ALICE_UID}/avatar_existing.jpg`), makeBytes(512), {
        contentType: 'image/jpeg'
      });
      await uploadBytes(ref(storage, `supportAttachments/${DELETED_BY_ADMIN_UID}/stale_ticket.png`), makeBytes(512), {
        contentType: 'image/png'
      });
    });
  });

  describe('1. User Avatars & Banners (/users/{userId}/{fileName})', () => {
    it('allows active owner (and user with expired ban) to upload valid JPEG/PNG/WebP avatar & banner within size cap and delete own files', async () => {
      const aliceStorage = testEnv.authenticatedContext(ALICE_UID, { email_verified: true }).storage();
      const expiredBanStorage = testEnv.authenticatedContext(EXPIRED_BAN_UID, { email_verified: true }).storage();

      await assertSucceeds(
        uploadBytes(ref(aliceStorage, `users/${ALICE_UID}/avatar_123.jpg`), makeBytes(1024), {
          contentType: 'image/jpeg'
        })
      );
      await assertSucceeds(
        uploadBytes(ref(aliceStorage, `users/${ALICE_UID}/banner_123.webp`), makeBytes(2048), {
          contentType: 'image/webp'
        })
      );
      await assertSucceeds(deleteObject(ref(aliceStorage, `users/${ALICE_UID}/avatar_existing.jpg`)));

      await assertSucceeds(
        uploadBytes(ref(expiredBanStorage, `users/${EXPIRED_BAN_UID}/avatar_ok.png`), makeBytes(1024), {
          contentType: 'image/png'
        })
      );
    });

    it('denies cross-user uploads/deletes, SVG/HTML uploads, oversized files, banned users, and all deleted accountLifecycle states', async () => {
      const aliceStorage = testEnv.authenticatedContext(ALICE_UID, { email_verified: true }).storage();
      const bobStorage = testEnv.authenticatedContext(BOB_UID, { email_verified: true }).storage();
      const bannedStorage = testEnv.authenticatedContext(BANNED_UID, { email_verified: true }).storage();
      const deletedAdminStorage = testEnv.authenticatedContext(DELETED_BY_ADMIN_UID, { email_verified: true }).storage();
      const deletedUserStorage = testEnv.authenticatedContext(DELETED_BY_USER_UID, { email_verified: true }).storage();
      const deletionPendingStorage = testEnv.authenticatedContext(DELETION_PENDING_UID, { email_verified: true }).storage();

      // Cross-user write & delete denied
      await assertFails(
        uploadBytes(ref(bobStorage, `users/${ALICE_UID}/avatar_hijack.jpg`), makeBytes(512), {
          contentType: 'image/jpeg'
        })
      );
      await assertFails(deleteObject(ref(bobStorage, `users/${ALICE_UID}/avatar_existing.jpg`)));

      // Disguised SVG / HTML denied
      await assertFails(
        uploadBytes(ref(aliceStorage, `users/${ALICE_UID}/avatar_svg.jpg`), makeBytes(512), {
          contentType: 'image/svg+xml'
        })
      );
      await assertFails(
        uploadBytes(ref(aliceStorage, `users/${ALICE_UID}/avatar_html.png`), makeBytes(512), {
          contentType: 'text/html'
        })
      );

      // Oversized avatar (> 5MB) denied
      await assertFails(
        uploadBytes(ref(aliceStorage, `users/${ALICE_UID}/avatar_huge.jpg`), makeBytes(5 * 1024 * 1024 + 10), {
          contentType: 'image/jpeg'
        })
      );

      // Banned and all deleted accountLifecycle states denied
      await assertFails(
        uploadBytes(ref(bannedStorage, `users/${BANNED_UID}/avatar_1.jpg`), makeBytes(512), {
          contentType: 'image/jpeg'
        })
      );
      await assertFails(
        uploadBytes(ref(deletedAdminStorage, `users/${DELETED_BY_ADMIN_UID}/avatar_1.jpg`), makeBytes(512), {
          contentType: 'image/jpeg'
        })
      );
      await assertFails(
        uploadBytes(ref(deletedUserStorage, `users/${DELETED_BY_USER_UID}/avatar_1.jpg`), makeBytes(512), {
          contentType: 'image/jpeg'
        })
      );
      await assertFails(
        uploadBytes(ref(deletionPendingStorage, `users/${DELETION_PENDING_UID}/avatar_1.jpg`), makeBytes(512), {
          contentType: 'image/jpeg'
        })
      );
    });
  });

  describe('2. Venue Photos (/venues/{venueId}/{fileName})', () => {
    it('allows verified active admin to upload/delete raster images <= 10MB and denies regular users, unverified admins, revoked admins, and SVG', async () => {
      const verifiedAdminStorage = testEnv
        .authenticatedContext(ADMIN_UID, { email: 'admin-st@la3ibkw.com', email_verified: true })
        .storage();
      const unverifiedAdminStorage = testEnv
        .authenticatedContext(ADMIN_UID, { email: 'admin-st@la3ibkw.com', email_verified: false })
        .storage();
      const revokedAdminStorage = testEnv
        .authenticatedContext(REVOKED_ADMIN_UID, { email: 'revoked-admin-st@la3ibkw.com', email_verified: true })
        .storage();
      const aliceStorage = testEnv.authenticatedContext(ALICE_UID, { email_verified: true }).storage();

      await assertFails(
        uploadBytes(ref(aliceStorage, 'venues/venue-1/photo_1.jpg'), makeBytes(1024), {
          contentType: 'image/jpeg'
        })
      );
      await assertFails(
        uploadBytes(ref(unverifiedAdminStorage, 'venues/venue-1/photo_unverified.jpg'), makeBytes(1024), {
          contentType: 'image/jpeg'
        })
      );
      await assertFails(
        uploadBytes(ref(revokedAdminStorage, 'venues/venue-1/photo_revoked.jpg'), makeBytes(1024), {
          contentType: 'image/jpeg'
        })
      );
      await assertFails(
        uploadBytes(ref(verifiedAdminStorage, 'venues/venue-1/photo_xss.jpg'), makeBytes(1024), {
          contentType: 'image/svg+xml'
        })
      );
      await assertSucceeds(
        uploadBytes(ref(verifiedAdminStorage, 'venues/venue-1/photo_ok.webp'), makeBytes(1024), {
          contentType: 'image/webp'
        })
      );
      await assertSucceeds(deleteObject(ref(verifiedAdminStorage, 'venues/venue-1/photo_ok.webp')));
    });
  });

  describe('3. Private Booking Confirmations (/bookings/{userId}/{fileName})', () => {
    it('restricts read/delete strictly to non-deleted owner and verified active admin; denies other users, anonymous callers, revoked admins, and deleted owners', async () => {
      const aliceStorage = testEnv.authenticatedContext(ALICE_UID, { email_verified: true }).storage();
      const bobStorage = testEnv.authenticatedContext(BOB_UID, { email_verified: true }).storage();
      const verifiedAdminStorage = testEnv
        .authenticatedContext(ADMIN_UID, { email: 'admin-st@la3ibkw.com', email_verified: true })
        .storage();
      const revokedAdminStorage = testEnv
        .authenticatedContext(REVOKED_ADMIN_UID, { email: 'revoked-admin-st@la3ibkw.com', email_verified: true })
        .storage();
      const deletedAdminStorage = testEnv.authenticatedContext(DELETED_BY_ADMIN_UID, { email_verified: true }).storage();
      const anonStorage = testEnv.unauthenticatedContext().storage();

      await assertSucceeds(getBytes(ref(aliceStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));
      await assertSucceeds(getBytes(ref(verifiedAdminStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));
      await assertFails(getBytes(ref(bobStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));
      await assertFails(getBytes(ref(revokedAdminStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));
      await assertFails(getBytes(ref(anonStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));
      await assertFails(deleteObject(ref(bobStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));

      // Deleted account cannot read or delete even its own previous booking receipt
      await assertFails(getBytes(ref(deletedAdminStorage, `bookings/${DELETED_BY_ADMIN_UID}/stale_receipt.pdf`)));
      await assertFails(deleteObject(ref(deletedAdminStorage, `bookings/${DELETED_BY_ADMIN_UID}/stale_receipt.pdf`)));
      // Verified active admin CAN still clean up deleted user's booking receipt
      await assertSucceeds(deleteObject(ref(verifiedAdminStorage, `bookings/${DELETED_BY_ADMIN_UID}/stale_receipt.pdf`)));
    });

    it('denies booking uploads from banned, hosting-restricted, and deleted accounts while permitting active hosts and expired restrictions', async () => {
      const aliceStorage = testEnv.authenticatedContext(ALICE_UID, { email_verified: true }).storage();
      const expiredHostRestrictionStorage = testEnv
        .authenticatedContext(EXPIRED_HOST_RESTRICTION_UID, { email_verified: true })
        .storage();
      const bannedStorage = testEnv.authenticatedContext(BANNED_UID, { email_verified: true }).storage();
      const restrictedStorage = testEnv.authenticatedContext(RESTRICTED_HOST_UID, { email_verified: true }).storage();
      const deletedAdminStorage = testEnv.authenticatedContext(DELETED_BY_ADMIN_UID, { email_verified: true }).storage();

      await assertSucceeds(
        uploadBytes(ref(aliceStorage, `bookings/${ALICE_UID}/booking_ok.pdf`), makeBytes(1024), {
          contentType: 'application/pdf'
        })
      );
      await assertSucceeds(
        uploadBytes(
          ref(expiredHostRestrictionStorage, `bookings/${EXPIRED_HOST_RESTRICTION_UID}/booking_ok.pdf`),
          makeBytes(1024),
          { contentType: 'application/pdf' }
        )
      );
      await assertFails(
        uploadBytes(ref(bannedStorage, `bookings/${BANNED_UID}/booking_1.pdf`), makeBytes(1024), {
          contentType: 'application/pdf'
        })
      );
      await assertFails(
        uploadBytes(ref(restrictedStorage, `bookings/${RESTRICTED_HOST_UID}/booking_1.pdf`), makeBytes(1024), {
          contentType: 'application/pdf'
        })
      );
      await assertFails(
        uploadBytes(ref(deletedAdminStorage, `bookings/${DELETED_BY_ADMIN_UID}/booking_1.pdf`), makeBytes(1024), {
          contentType: 'application/pdf'
        })
      );
    });
  });

  describe('4. Support Ticket Attachments (/supportAttachments/{userId}/{fileName})', () => {
    it('preserves Task 4 banned-user appeal screenshot upload while denying deleted accounts, cross-user access, and SVG', async () => {
      const bannedStorage = testEnv.authenticatedContext(BANNED_UID, { email_verified: true }).storage();
      const bobStorage = testEnv.authenticatedContext(BOB_UID, { email_verified: true }).storage();
      const deletedAdminStorage = testEnv.authenticatedContext(DELETED_BY_ADMIN_UID, { email_verified: true }).storage();
      const verifiedAdminStorage = testEnv
        .authenticatedContext(ADMIN_UID, { email: 'admin-st@la3ibkw.com', email_verified: true })
        .storage();

      // Banned non-deleted user CAN upload appeal screenshot <= 5MB
      await assertSucceeds(
        uploadBytes(ref(bannedStorage, `supportAttachments/${BANNED_UID}/appeal_1.png`), makeBytes(1024), {
          contentType: 'image/png'
        })
      );
      // Owner and verified admin can read; unrelated user cannot read
      await assertSucceeds(getBytes(ref(bannedStorage, `supportAttachments/${BANNED_UID}/appeal_1.png`)));
      await assertSucceeds(getBytes(ref(verifiedAdminStorage, `supportAttachments/${BANNED_UID}/appeal_1.png`)));
      await assertFails(getBytes(ref(bobStorage, `supportAttachments/${BANNED_UID}/appeal_1.png`)));

      // Deleted user denied upload, read, and delete
      await assertFails(
        uploadBytes(ref(deletedAdminStorage, `supportAttachments/${DELETED_BY_ADMIN_UID}/appeal_1.png`), makeBytes(1024), {
          contentType: 'image/png'
        })
      );
      await assertFails(
        getBytes(ref(deletedAdminStorage, `supportAttachments/${DELETED_BY_ADMIN_UID}/stale_ticket.png`))
      );
      await assertFails(
        deleteObject(ref(deletedAdminStorage, `supportAttachments/${DELETED_BY_ADMIN_UID}/stale_ticket.png`))
      );
      // SVG denied
      await assertFails(
        uploadBytes(ref(bannedStorage, `supportAttachments/${BANNED_UID}/appeal_xss.png`), makeBytes(1024), {
          contentType: 'image/svg+xml'
        })
      );
    });
  });
});
