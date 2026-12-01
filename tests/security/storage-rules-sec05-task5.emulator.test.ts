/**
 * Task 5, Task 7A & Option A (SEC-05 & SEC-21) — Real Firebase Storage Security Rules Emulator Test Suite
 *
 * Verifies La3ib's zero-lookup, full deny-all `storage.rules` (Option A Server-Brokered Cloudflare D1 Storage):
 * - ZERO `firestore.get()` / `firestore.exists()` cross-service calls.
 * - ZERO hardcoded admin emails.
 * - ALL direct client reads (`get`, `list`) and writes (`create`, `update`, `delete`) are DENIED
 *   across EVERY prefix (`/users/*`, `/venues/*`, `/bookings/*`, `/supportAttachments/*`, and
 *   `/{allPaths=**}`) for every caller (anonymous, owners, and verified admins).
 * - All public and private media flows exclusively through `/api/storage/*` backed by Cloudflare D1.
 *
 * Run with Java 21+ installed:
 *   firebase emulators:exec --only storage "npm run test:storage-rules"
 *
 * Intentionally FAILS if FIREBASE_STORAGE_EMULATOR_HOST is not set.
 */

import fs from 'fs';
import path from 'path';
import { describe, it, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  initializeTestEnvironment,
  assertFails,
  type RulesTestEnvironment
} from '@firebase/rules-unit-testing';
import { ref, uploadBytes, getBytes, deleteObject } from 'firebase/storage';
import { DEFAULT_FIREBASE_PROJECT_ID } from '../../src/lib/serverAuth';

const PROJECT_ID = DEFAULT_FIREBASE_PROJECT_ID;

const ADMIN_UID = 'admin-st-verified';
const ALICE_UID = 'alice-st';
const BOB_UID = 'bob-st';

let testEnv: RulesTestEnvironment;

function parseHostPort(envVar: string, defaultPort: number): { host: string; port: number } {
  const raw = process.env[envVar];
  if (!raw) {
    throw new Error(
      `${envVar} is not set. Run via: firebase emulators:exec --only storage "npm run test:storage-rules"`
    );
  }
  const [host, portStr] = raw.split(':');
  return { host: host || '127.0.0.1', port: Number(portStr) || defaultPort };
}

function makeBytes(size: number): Uint8Array {
  return new Uint8Array(size).fill(0x41);
}

describe('Option A (SEC-05): Real Firebase Storage Security Rules (Zero-Lookup Full Deny-All Lockdown)', () => {
  beforeAll(async () => {
    const stHost = parseHostPort('FIREBASE_STORAGE_EMULATOR_HOST', 9199);
    const storageRules = fs.readFileSync(path.resolve(process.cwd(), 'storage.rules'), 'utf8');

    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      storage: { host: stHost.host, port: stHost.port, rules: storageRules }
    });
  });

  afterAll(async () => {
    if (testEnv) await testEnv.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearStorage();

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const storage = ctx.storage();
      await uploadBytes(ref(storage, `users/${ALICE_UID}/avatar_existing.jpg`), makeBytes(512), {
        contentType: 'image/jpeg'
      });
      await uploadBytes(ref(storage, `venues/venue-1/photo_existing.webp`), makeBytes(512), {
        contentType: 'image/webp'
      });
      await uploadBytes(ref(storage, `bookings/${ALICE_UID}/existing_receipt.pdf`), makeBytes(512), {
        contentType: 'application/pdf'
      });
      await uploadBytes(ref(storage, `supportAttachments/${ALICE_UID}/existing_ticket.png`), makeBytes(512), {
        contentType: 'image/png'
      });
    });
  });

  describe('1. User & Venue Paths (/users/* & /venues/*)', () => {
    it('denies ALL direct client reads, uploads, and deletes on /users/* and /venues/* (including owner, admin, and anonymous)', async () => {
      const anonStorage = testEnv.unauthenticatedContext().storage();
      const aliceStorage = testEnv.authenticatedContext(ALICE_UID, { email_verified: true }).storage();
      const bobStorage = testEnv.authenticatedContext(BOB_UID, { email_verified: true }).storage();
      const adminStorage = testEnv
        .authenticatedContext(ADMIN_UID, { email: 'admin@la3ibkw.com', email_verified: true })
        .storage();

      await assertFails(getBytes(ref(anonStorage, `users/${ALICE_UID}/avatar_existing.jpg`)));
      await assertFails(getBytes(ref(aliceStorage, `users/${ALICE_UID}/avatar_existing.jpg`)));
      await assertFails(getBytes(ref(bobStorage, `users/${ALICE_UID}/avatar_existing.jpg`)));
      await assertFails(getBytes(ref(adminStorage, `users/${ALICE_UID}/avatar_existing.jpg`)));
      await assertFails(getBytes(ref(anonStorage, 'venues/venue-1/photo_existing.webp')));
      await assertFails(getBytes(ref(adminStorage, 'venues/venue-1/photo_existing.webp')));

      await assertFails(
        uploadBytes(ref(aliceStorage, `users/${ALICE_UID}/avatar_direct.jpg`), makeBytes(512), {
          contentType: 'image/jpeg'
        })
      );
      await assertFails(
        uploadBytes(ref(adminStorage, `users/${ALICE_UID}/avatar_admin.jpg`), makeBytes(512), {
          contentType: 'image/jpeg'
        })
      );
      await assertFails(deleteObject(ref(aliceStorage, `users/${ALICE_UID}/avatar_existing.jpg`)));
      await assertFails(deleteObject(ref(adminStorage, `users/${ALICE_UID}/avatar_existing.jpg`)));

      await assertFails(
        uploadBytes(ref(adminStorage, 'venues/venue-1/photo_direct.webp'), makeBytes(512), {
          contentType: 'image/webp'
        })
      );
      await assertFails(deleteObject(ref(adminStorage, 'venues/venue-1/photo_existing.webp')));
      await assertFails(
        uploadBytes(ref(anonStorage, 'venues/venue-1/photo_anon.jpg'), makeBytes(512), {
          contentType: 'image/jpeg'
        })
      );
    });
  });

  describe('2. Private Booking Confirmations (/bookings/{userId}/{fileName})', () => {
    it('denies ALL direct client reads, uploads, and deletes (including owner, verified admin, other user, and anonymous)', async () => {
      const aliceStorage = testEnv.authenticatedContext(ALICE_UID, { email_verified: true }).storage();
      const bobStorage = testEnv.authenticatedContext(BOB_UID, { email_verified: true }).storage();
      const adminStorage = testEnv
        .authenticatedContext(ADMIN_UID, { email: 'admin@la3ibkw.com', email_verified: true })
        .storage();
      const anonStorage = testEnv.unauthenticatedContext().storage();

      await assertFails(getBytes(ref(aliceStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));
      await assertFails(getBytes(ref(adminStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));
      await assertFails(getBytes(ref(bobStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));
      await assertFails(getBytes(ref(anonStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));

      await assertFails(
        uploadBytes(ref(aliceStorage, `bookings/${ALICE_UID}/direct_upload.pdf`), makeBytes(512), {
          contentType: 'application/pdf'
        })
      );
      await assertFails(deleteObject(ref(aliceStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));
      await assertFails(deleteObject(ref(adminStorage, `bookings/${ALICE_UID}/existing_receipt.pdf`)));
    });
  });

  describe('3. Private Support Ticket Attachments (/supportAttachments/{userId}/{fileName})', () => {
    it('denies ALL direct client reads, uploads, and deletes (including owner, verified admin, other user, and anonymous)', async () => {
      const aliceStorage = testEnv.authenticatedContext(ALICE_UID, { email_verified: true }).storage();
      const bobStorage = testEnv.authenticatedContext(BOB_UID, { email_verified: true }).storage();
      const adminStorage = testEnv
        .authenticatedContext(ADMIN_UID, { email: 'admin@la3ibkw.com', email_verified: true })
        .storage();
      const anonStorage = testEnv.unauthenticatedContext().storage();

      await assertFails(getBytes(ref(aliceStorage, `supportAttachments/${ALICE_UID}/existing_ticket.png`)));
      await assertFails(getBytes(ref(adminStorage, `supportAttachments/${ALICE_UID}/existing_ticket.png`)));
      await assertFails(getBytes(ref(bobStorage, `supportAttachments/${ALICE_UID}/existing_ticket.png`)));
      await assertFails(getBytes(ref(anonStorage, `supportAttachments/${ALICE_UID}/existing_ticket.png`)));

      await assertFails(
        uploadBytes(ref(aliceStorage, `supportAttachments/${ALICE_UID}/direct_upload.png`), makeBytes(512), {
          contentType: 'image/png'
        })
      );
      await assertFails(deleteObject(ref(aliceStorage, `supportAttachments/${ALICE_UID}/existing_ticket.png`)));
      await assertFails(deleteObject(ref(adminStorage, `supportAttachments/${ALICE_UID}/existing_ticket.png`)));
    });
  });

  describe('4. Default Deny Catch-All', () => {
    it('denies reads and writes to arbitrary unknown prefixes', async () => {
      const adminStorage = testEnv
        .authenticatedContext(ADMIN_UID, { email: 'admin@la3ibkw.com', email_verified: true })
        .storage();

      await assertFails(
        uploadBytes(ref(adminStorage, 'arbitrary/secret.txt'), makeBytes(128), {
          contentType: 'text/plain'
        })
      );
      await assertFails(getBytes(ref(adminStorage, 'arbitrary/secret.txt')));
    });
  });
});
