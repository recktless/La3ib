/**
 * Task 5 (SEC-05, SEC-13, SEC-14, SEC-21) — Storage, Privacy, HTTP Security Headers & Upload Safety Tests
 *
 * Automated unit, integration, static rules invariant, and real Express HTTP verification suite.
 */

import fs from 'fs';
import path from 'path';
import http from 'http';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks for Firebase Auth, Firestore, and Storage SDKs
// ---------------------------------------------------------------------------
const {
  mockStore,
  mockStorageObjects,
  mockAuthState,
  mockUploadBytes,
  mockGetDownloadURL,
  mockGetBlob,
  mockDeleteObject,
  mockUpdateProfile,
  mockSetDoc,
  mockUpdateDoc,
  mockGetDoc
} = vi.hoisted(() => {
  const mockStore = new Map<string, Record<string, any>>();
  const mockStorageObjects = new Map<string, { data: any; metadata: any }>();
  const mockAuthState: { currentUser: any } = { currentUser: null };

  const mockUploadBytes = vi.fn(async (refObj: any, data: any, metadata?: any) => {
    mockStorageObjects.set(refObj.fullPath, { data, metadata });
    return { ref: refObj, metadata };
  });

  const mockGetDownloadURL = vi.fn(async (refObj: any) => {
    return `https://firebasestorage.googleapis.com/v0/b/influential-odyssey-hggh3.firebasestorage.app/o/${encodeURIComponent(
      refObj.fullPath
    )}?alt=media&token=test-token`;
  });

  const mockGetBlob = vi.fn(async (refObj: any) => {
    const stored = mockStorageObjects.get(refObj.fullPath);
    if (!stored) {
      const err: any = new Error('Object not found');
      err.code = 'storage/object-not-found';
      throw err;
    }
    return new Blob(['private-booking-bytes'], {
      type: stored.metadata?.contentType || 'image/jpeg'
    });
  });

  const mockDeleteObject = vi.fn(async (refObj: any) => {
    mockStorageObjects.delete(refObj.fullPath);
  });

  const mockUpdateProfile = vi.fn(async () => undefined);

  const applyFieldUpdates = (existing: Record<string, any>, updates: Record<string, any>) => {
    const next = { ...existing };
    for (const [k, v] of Object.entries(updates)) {
      if (v && typeof v === 'object' && v.__deleteField === true) {
        delete next[k];
      } else {
        next[k] = v;
      }
    }
    return next;
  };

  const mockSetDoc = vi.fn(async (refObj: any, data: any, opts?: any) => {
    const existing = opts?.merge ? (mockStore.get(refObj.path) || {}) : {};
    mockStore.set(refObj.path, applyFieldUpdates(existing, data));
  });

  const mockUpdateDoc = vi.fn(async (refObj: any, data: any) => {
    const existing = mockStore.get(refObj.path) || {};
    mockStore.set(refObj.path, applyFieldUpdates(existing, data));
  });

  const mockGetDoc = vi.fn(async (refObj: any) => {
    const val = mockStore.get(refObj.path);
    return {
      exists: () => val !== undefined,
      id: refObj.id,
      data: () => (val ? { ...val } : undefined)
    };
  });

  return {
    mockStore,
    mockStorageObjects,
    mockAuthState,
    mockUploadBytes,
    mockGetDownloadURL,
    mockGetBlob,
    mockDeleteObject,
    mockUpdateProfile,
    mockSetDoc,
    mockUpdateDoc,
    mockGetDoc
  };
});

vi.mock('firebase/app', () => ({
  initializeApp: vi.fn(() => ({ name: '[DEFAULT]' })),
  getApps: vi.fn(() => []),
  getApp: vi.fn(() => ({ name: '[DEFAULT]' }))
}));

vi.mock('firebase/auth', () => ({
  getAuth: vi.fn(() => mockAuthState),
  GoogleAuthProvider: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  signInWithEmailAndPassword: vi.fn(),
  signInWithPopup: vi.fn(),
  signOut: vi.fn(),
  onAuthStateChanged: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  updateProfile: mockUpdateProfile,
  deleteUser: vi.fn(),
  EmailAuthProvider: { credential: vi.fn() },
  reauthenticateWithCredential: vi.fn(),
  reauthenticateWithPopup: vi.fn()
}));

vi.mock('firebase/firestore', () => ({
  getFirestore: vi.fn(() => ({ _mockDb: true })),
  initializeFirestore: vi.fn(() => ({ _mockDb: true })),
  collection: vi.fn((_db: any, ...segments: string[]) => ({
    path: segments.join('/')
  })),
  doc: vi.fn((_db: any, ...segments: string[]) => ({
    path: segments.join('/'),
    id: segments[segments.length - 1]
  })),
  getDoc: mockGetDoc,
  getDocs: vi.fn(async () => ({ docs: [], empty: true })),
  setDoc: mockSetDoc,
  updateDoc: mockUpdateDoc,
  deleteDoc: vi.fn(async (refObj: any) => {
    mockStore.delete(refObj.path);
  }),
  addDoc: vi.fn(),
  onSnapshot: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  serverTimestamp: vi.fn(() => ({ __serverTimestamp: true })),
  Timestamp: {
    fromDate: (d: Date) => d,
    now: () => new Date()
  },
  arrayUnion: vi.fn((...args: any[]) => ({ __arrayUnion: args })),
  arrayRemove: vi.fn((...args: any[]) => ({ __arrayRemove: args })),
  increment: vi.fn((n: number) => ({ __increment: n })),
  deleteField: vi.fn(() => ({ __deleteField: true })),
  runTransaction: vi.fn(),
  writeBatch: vi.fn(() => ({
    set: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    commit: vi.fn(async () => undefined)
  }))
}));

vi.mock('firebase/storage', () => ({
  getStorage: vi.fn(() => ({ _mockStorage: true })),
  ref: vi.fn((_storage: any, fullPath: string) => ({ fullPath })),
  uploadBytes: mockUploadBytes,
  getDownloadURL: mockGetDownloadURL,
  getBlob: mockGetBlob,
  deleteObject: mockDeleteObject
}));

import {
  validateUploadFile,
  isSafeProfileImageUrl,
  isSafeBannerImageUrl,
  isSafeVenueImageUrl,
  isSafeBookingPreviewUrl,
  isValidBookingStoragePath,
  buildVenuePhotoStoragePath,
  sanitizeRenderableImageUrl
} from '../src/lib/storageSecurity';
import {
  uploadUserProfilePicture,
  uploadUserBanner,
  uploadVenuePhoto,
  uploadBookingConfirmation,
  fetchPrivateBookingConfirmationBlob,
  mapDocToPublicProfile,
  updateUserProfileInFirestore
} from '../src/lib/firebase';
import {
  planSingleUserPrivacyMigration,
  planUserPrivacyMigration
} from '../src/lib/userPrivacyMigration';
import {
  buildSecurityHeaders,
  buildPageContentSecurityPolicy,
  API_CONTENT_SECURITY_POLICY
} from '../src/lib/securityHeaders';
import { buildCorsHeaders } from '../src/lib/serverCors';
import { DEFAULT_GUEST_AVATAR, resolvePlayerAvatar } from '../src/types';

function makeMockFile(name: string, type: string, sizeBytes = 1024): File {
  const bytes = new Uint8Array(Math.min(sizeBytes, 64));
  const f = new File([bytes], name, { type });
  if (sizeBytes !== bytes.length) {
    Object.defineProperty(f, 'size', { value: sizeBytes, configurable: true });
  }
  return f;
}

describe('Task 5 (SEC-05 & SEC-21): Storage Authorization, MIME Validation & Data-URL Removal', () => {
  beforeEach(() => {
    mockStore.clear();
    mockStorageObjects.clear();
    vi.clearAllMocks();
    mockAuthState.currentUser = {
      uid: 'user-alice',
      email: 'alice@la3ibkw.com',
      emailVerified: true
    };
  });

  it('validates MIME strictly by File.type and rejects disguised SVG/HTML/JS and oversized/empty files', () => {
    expect(validateUploadFile(makeMockFile('ok.jpg', 'image/jpeg', 500_000), 'avatar').valid).toBe(true);
    expect(validateUploadFile(makeMockFile('ok.png', 'image/png', 500_000), 'banner').valid).toBe(true);
    expect(validateUploadFile(makeMockFile('ok.webp', 'image/webp', 500_000), 'venue').valid).toBe(true);
    expect(validateUploadFile(makeMockFile('receipt.pdf', 'application/pdf', 500_000), 'booking').valid).toBe(true);

    // SVG renamed to .jpg must be rejected
    expect(validateUploadFile(makeMockFile('evil.jpg', 'image/svg+xml', 1024), 'avatar').valid).toBe(false);
    expect(validateUploadFile(makeMockFile('evil.png', 'text/html', 1024), 'venue').valid).toBe(false);
    expect(validateUploadFile(makeMockFile('evil.jpg', 'application/javascript', 1024), 'booking').valid).toBe(false);
    // PDF forbidden for avatar/banner/venue/support
    expect(validateUploadFile(makeMockFile('doc.pdf', 'application/pdf', 1024), 'avatar').valid).toBe(false);
    expect(validateUploadFile(makeMockFile('doc.pdf', 'application/pdf', 1024), 'venue').valid).toBe(false);
    expect(validateUploadFile(makeMockFile('doc.pdf', 'application/pdf', 1024), 'support').valid).toBe(false);
    // Empty file and missing MIME rejected
    expect(validateUploadFile(makeMockFile('empty.jpg', 'image/jpeg', 0), 'avatar').valid).toBe(false);
    expect(validateUploadFile(makeMockFile('no-mime.jpg', '', 1024), 'avatar').valid).toBe(false);
    // Oversized files rejected
    expect(validateUploadFile(makeMockFile('huge.jpg', 'image/jpeg', 11 * 1024 * 1024), 'avatar').valid).toBe(false);
    expect(validateUploadFile(makeMockFile('huge.jpg', 'image/jpeg', 16 * 1024 * 1024), 'banner').valid).toBe(false);
    expect(validateUploadFile(makeMockFile('huge.jpg', 'image/jpeg', 6 * 1024 * 1024), 'support').valid).toBe(false);
  });

  it('uploadUserProfilePicture rejects cross-user upload, invalid MIME, and NEVER falls back to base64 on Storage failure', async () => {
    // Disguised SVG rejected
    await expect(
      uploadUserProfilePicture(makeMockFile('avatar.jpg', 'image/svg+xml', 1024), 'user-alice')
    ).rejects.toThrow(/Invalid file type|Only JPEG/i);

    // Cross-user upload rejected
    await expect(
      uploadUserProfilePicture(makeMockFile('avatar.jpg', 'image/jpeg', 1024), 'user-bob')
    ).rejects.toThrow(/Unauthorized/i);

    // Storage upload failure must throw (no base64 data URL fallback, no Auth updateProfile with data:)
    mockUploadBytes.mockRejectedValueOnce(new Error('storage/unauthorized'));
    await expect(
      uploadUserProfilePicture(makeMockFile('avatar.jpg', 'image/jpeg', 1024), 'user-alice')
    ).rejects.toThrow(/Could not upload|Failed to upload/i);

    expect(mockUpdateProfile).not.toHaveBeenCalled();
  });

  it('uploadUserBanner cleans up orphaned Storage object if Firestore update fails and never writes base64', async () => {
    mockStore.set('users/user-alice', {
      id: 'user-alice',
      uid: 'user-alice',
      bannerUrl: 'https://images.unsplash.com/photo-existing-banner'
    });

    // Storage failure throws without mutating Firestore
    mockUploadBytes.mockRejectedValueOnce(new Error('storage/quota-exceeded'));
    await expect(
      uploadUserBanner(makeMockFile('banner.jpg', 'image/jpeg', 2048), 'user-alice')
    ).rejects.toThrow(/Could not upload|Failed to upload/i);
    expect(mockStore.get('users/user-alice')?.bannerUrl).toBe('https://images.unsplash.com/photo-existing-banner');

    // Firestore update failure after successful Storage upload must delete the newly uploaded orphan
    mockUpdateDoc.mockRejectedValueOnce(new Error('permission-denied'));
    await expect(
      uploadUserBanner(makeMockFile('banner.jpg', 'image/jpeg', 2048), 'user-alice')
    ).rejects.toThrow();
    expect(mockDeleteObject).toHaveBeenCalledTimes(1);
    expect(mockStore.get('users/user-alice')?.bannerUrl).toBe('https://images.unsplash.com/photo-existing-banner');
  });

  it('uploadVenuePhoto enforces admin verification, safe venueId (no path traversal), and MIME-derived extension', async () => {
    // Non-admin user rejected
    await expect(
      uploadVenuePhoto(makeMockFile('court.jpg', 'image/jpeg', 1024), 'venue-1')
    ).rejects.toThrow(/Unauthorized:.*administrator privileges/i);

    // Grant verified active admin record
    mockStore.set('admins/user-alice', { uid: 'user-alice', role: 'admin', active: true });

    // Path traversal venueId rejected
    await expect(
      uploadVenuePhoto(makeMockFile('court.jpg', 'image/jpeg', 1024), '../users/victim')
    ).rejects.toThrow(/Invalid venue identifier/i);

    // SVG rejected
    await expect(
      uploadVenuePhoto(makeMockFile('court.jpg', 'image/svg+xml', 1024), 'venue-1')
    ).rejects.toThrow(/Invalid file type/i);

    // Valid admin upload derives extension strictly from MIME (not malicious filename)
    const url = await uploadVenuePhoto(makeMockFile('shell.html.exe', 'image/png', 2048), 'venue_padel_1');
    expect(url).toContain('venues%2Fvenue_padel_1%2Fphoto_');
    expect(url).toContain('.png');
    expect(url).not.toContain('.html');
    expect(buildVenuePhotoStoragePath('venue_1', 'image/webp', 123)).toMatch(/^venues\/venue_1\/photo_123_[a-z0-9]+\.webp$/);
  });

  it('uploadBookingConfirmation never calls getDownloadURL and fetchPrivateBookingConfirmationBlob uses authenticated getBlob()', async () => {
    const file = makeMockFile('confirmation.pdf', 'application/pdf', 4096);
    const result = await uploadBookingConfirmation(file, 'user-alice');

    expect(mockGetDownloadURL).not.toHaveBeenCalled();
    expect(result.storagePath).toMatch(/^bookings\/user-alice\/booking_\d+_[a-z0-9]+\.pdf$/);
    expect((result as any).downloadUrl).toBeUndefined();
    expect(isValidBookingStoragePath(result.storagePath, 'user-alice')).toBe(true);
    expect(isValidBookingStoragePath(result.storagePath, 'user-bob')).toBe(false);
    expect(isValidBookingStoragePath('bookings/../users/alice/avatar.jpg')).toBe(false);

    // Authenticated getBlob retrieval
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const revokeSpy = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:https://la3ibkw.com/ephemeral-123');
    URL.revokeObjectURL = revokeSpy;

    try {
      const fetched = await fetchPrivateBookingConfirmationBlob(result.storagePath);
      expect(mockGetBlob).toHaveBeenCalledTimes(1);
      expect(fetched.objectUrl).toBe('blob:https://la3ibkw.com/ephemeral-123');
      expect(isSafeBookingPreviewUrl(fetched.objectUrl)).toBe(true);
      fetched.revoke();
      expect(revokeSpy).toHaveBeenCalledWith('blob:https://la3ibkw.com/ephemeral-123');
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }

    // Invalid path rejected before calling Storage
    await expect(fetchPrivateBookingConfirmationBlob('users/user-alice/avatar.jpg')).rejects.toThrow(
      /Invalid.*storage path/i
    );
  });

  it('safe render URL guards reject javascript:, arbitrary data:, untrusted hosts, and private booking token URLs', () => {
    const validUserStorageUrl =
      'https://firebasestorage.googleapis.com/v0/b/influential-odyssey-hggh3.firebasestorage.app/o/users%2Falice%2Favatar_1.jpg?alt=media&token=abc';
    const privateBookingTokenUrl =
      'https://firebasestorage.googleapis.com/v0/b/influential-odyssey-hggh3.firebasestorage.app/o/bookings%2Falice%2Fbooking_1.jpg?alt=media&token=leaked';
    const validVenueStorageUrl =
      'https://firebasestorage.googleapis.com/v0/b/influential-odyssey-hggh3.firebasestorage.app/o/venues%2Fv1%2Fphoto_1.webp?alt=media&token=xyz';

    expect(isSafeProfileImageUrl(validUserStorageUrl)).toBe(true);
    expect(isSafeProfileImageUrl('https://lh3.googleusercontent.com/a/avatar')).toBe(true);
    expect(isSafeProfileImageUrl(DEFAULT_GUEST_AVATAR)).toBe(true);

    expect(isSafeProfileImageUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeProfileImageUrl('data:image/jpeg;base64,/9j/4AAQ')).toBe(false);
    expect(isSafeProfileImageUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBe(false);
    expect(isSafeProfileImageUrl(privateBookingTokenUrl)).toBe(false);
    expect(isSafeProfileImageUrl('https://evil.attacker.example/tracker.png')).toBe(false);

    expect(isSafeBannerImageUrl(validUserStorageUrl)).toBe(true);
    expect(isSafeBannerImageUrl('data:image/jpeg;base64,/9j/4AAQ')).toBe(false);
    expect(isSafeBannerImageUrl(privateBookingTokenUrl)).toBe(false);

    expect(isSafeVenueImageUrl(validVenueStorageUrl)).toBe(true);
    expect(isSafeVenueImageUrl(privateBookingTokenUrl)).toBe(false);
    expect(isSafeVenueImageUrl('javascript:alert(1)')).toBe(false);

    expect(isSafeBookingPreviewUrl('blob:https://la3ibkw.com/abc')).toBe(true);
    expect(isSafeBookingPreviewUrl(privateBookingTokenUrl)).toBe(false);
    expect(isSafeBookingPreviewUrl('data:image/png;base64,AAA')).toBe(false);

    expect(resolvePlayerAvatar({ avatar: 'javascript:alert(1)' })).toBe(DEFAULT_GUEST_AVATAR);
    expect(resolvePlayerAvatar({ avatar: 'data:image/jpeg;base64,AAA' })).toBe(DEFAULT_GUEST_AVATAR);
    expect(resolvePlayerAvatar({ avatar: privateBookingTokenUrl })).toBe(DEFAULT_GUEST_AVATAR);
    expect(sanitizeRenderableImageUrl('data:image/jpeg;base64,AAA', 'banner', '')).toBe('');
  });
});

describe('Task 5 (SEC-14): Private Profile Separation, Directory Privacy & Idempotent Migration', () => {
  beforeEach(() => {
    mockStore.clear();
    vi.clearAllMocks();
    mockAuthState.currentUser = {
      uid: 'user-privacy-1',
      email: 'private@la3ibkw.com',
      emailVerified: true
    };
  });

  it('mapDocToPublicProfile strips PII, admin/moderation metadata, hidden age, and private profile extended details', () => {
    const publicProfile = mapDocToPublicProfile('user-1', {
      id: 'user-1',
      uid: 'user-1',
      name: 'Nasser Al-Mutairi',
      username: 'nasser_kw',
      email: 'secret@example.com',
      phone: '+96599991111',
      age: 29,
      bio: 'Secret bio for friends only',
      favoriteSports: ['Padel', 'Football'],
      skills: { Padel: 'Advanced' },
      isAdmin: true,
      role: 'admin',
      isBanned: true,
      banReason: 'Confidential moderation reason',
      bannedBy: 'admin-uid',
      canOrganize: false,
      avatar: 'data:image/jpeg;base64,BADDATA',
      bannerUrl: 'javascript:alert(1)',
      privacy: {
        showAge: false,
        showPhone: false,
        allowDirectInvites: true,
        isPrivateProfile: true
      }
    });

    expect(publicProfile.email).toBeUndefined();
    expect((publicProfile as any).phone).toBeUndefined();
    expect(publicProfile.age).toBeUndefined();
    expect(publicProfile.bio).toBe('');
    expect(publicProfile.favoriteSports).toEqual([]);
    expect(publicProfile.skills).toEqual({});
    expect(publicProfile.isAdmin).toBeUndefined();
    expect((publicProfile as any).role).toBeUndefined();
    expect(publicProfile.isBanned).toBeUndefined();
    expect(publicProfile.banReason).toBeUndefined();
    expect(publicProfile.bannedBy).toBeUndefined();
    expect(publicProfile.canOrganize).toBeUndefined();
    expect(publicProfile.avatar).toBe(DEFAULT_GUEST_AVATAR);
    expect(publicProfile.bannerUrl).toBeUndefined();
  });

  it('updateUserProfileInFirestore routes PII to /private/account, extended details to /profileDetails/details, and enforces showAge & isPrivateProfile on /users/{uid}', async () => {
    mockStore.set('users/user-privacy-1', {
      id: 'user-privacy-1',
      uid: 'user-privacy-1',
      name: 'Dana',
      username: 'dana_kw',
      age: 27,
      bio: 'Padel enthusiast',
      favoriteSports: ['Padel'],
      skills: { Padel: 'Intermediate' },
      privacy: { showAge: true, allowDirectInvites: true, isPrivateProfile: false }
    });

    // Reject base64 avatar write outright
    await expect(
      updateUserProfileInFirestore('user-privacy-1', {
        avatar: 'data:image/jpeg;base64,/9j/4AAQ'
      })
    ).rejects.toThrow(/Invalid profile picture URL/i);

    // Toggle showAge=false and isPrivateProfile=true + update email/phone
    await updateUserProfileInFirestore('user-privacy-1', {
      email: 'dana.private@example.com',
      phone: '+96555554444',
      age: 27,
      bio: 'Private bio',
      favoriteSports: ['Padel', 'Tennis'],
      skills: { Padel: 'Advanced', Tennis: 'Casual' },
      privacy: {
        showAge: false,
        showPhone: false,
        allowDirectInvites: true,
        isPrivateProfile: true
      }
    } as any);

    const publicDoc = mockStore.get('users/user-privacy-1');
    const privateDoc = mockStore.get('users/user-privacy-1/private/account');
    const detailsDoc = mockStore.get('users/user-privacy-1/profileDetails/details');

    // Public doc must NOT contain email, phone, hidden age, or private bio/sports/skills
    expect(publicDoc?.email).toBeUndefined();
    expect(publicDoc?.phone).toBeUndefined();
    expect(publicDoc?.age).toBeUndefined();
    expect(publicDoc?.bio).toBeUndefined();
    expect(publicDoc?.favoriteSports).toBeUndefined();
    expect(publicDoc?.skills).toBeUndefined();
    expect(publicDoc?.privacy).toEqual({
      showAge: false,
      allowDirectInvites: true,
      isPrivateProfile: true
    });

    // Private owner-only doc holds canonical PII & privacy preferences
    expect(privateDoc?.email).toBe('dana.private@example.com');
    expect(privateDoc?.phone).toBe('+96555554444');
    expect(privateDoc?.age).toBe(27);
    expect(privateDoc?.privacy?.isPrivateProfile).toBe(true);

    // Privacy-gated details doc holds bio, favoriteSports, skills for owner/friends/admin
    expect(detailsDoc?.bio).toBe('Private bio');
    expect(detailsDoc?.favoriteSports).toEqual(['Padel', 'Tennis']);
    expect(detailsDoc?.skills).toEqual({ Padel: 'Advanced', Tennis: 'Casual' });

    // Toggling back to public + showAge=true restores safe fields to /users/{uid} from canonical subdocs
    await updateUserProfileInFirestore('user-privacy-1', {
      privacy: {
        showAge: true,
        showPhone: false,
        allowDirectInvites: true,
        isPrivateProfile: false
      }
    });

    const restoredPublic = mockStore.get('users/user-privacy-1');
    expect(restoredPublic?.age).toBe(27);
    expect(restoredPublic?.bio).toBe('Private bio');
    expect(restoredPublic?.favoriteSports).toEqual(['Padel', 'Tennis']);
    expect(restoredPublic?.email).toBeUndefined();
    expect(restoredPublic?.phone).toBeUndefined();
  });

  it('planUserPrivacyMigration plans safe two-phase migration, preserves existing moderation, detects anomalies, and is idempotent', () => {
    const legacyUsers = [
      {
        uid: 'u-legacy-1',
        publicDoc: {
          id: 'u-legacy-1',
          uid: 'u-legacy-1',
          name: 'Legacy User',
          email: 'legacy@example.com',
          phone: '+96566667777',
          age: 24,
          bio: 'My private bio',
          favoriteSports: ['Football'],
          skills: { Football: 'Advanced' },
          isBanned: true,
          banReason: 'Spam',
          canOrganize: false,
          privacy: { showAge: false, showPhone: true, allowDirectInvites: true, isPrivateProfile: true }
        },
        privateAccountDoc: null,
        profileDetailsDoc: null,
        moderationDoc: { userId: 'u-legacy-1', isBanned: false, canOrganize: true }
      },
      {
        uid: 'u-malformed-age',
        publicDoc: {
          id: 'wrong-id',
          uid: 'u-malformed-age',
          age: 999,
          privacy: { showAge: true, allowDirectInvites: true, isPrivateProfile: false }
        },
        privateAccountDoc: null,
        profileDetailsDoc: null,
        moderationDoc: null
      }
    ];

    const summary = planUserPrivacyMigration(legacyUsers, '2026-11-29T12:00:00.000Z');
    expect(summary.totalUsersScanned).toBe(2);
    expect(summary.privateAccountWrites).toBe(2);
    expect(summary.profileDetailsWrites).toBe(1);
    expect(summary.publicScrubs).toBe(2);
    expect(summary.anomalies.length).toBeGreaterThanOrEqual(1);

    const plan1 = summary.steps[0];
    expect(plan1.privateAccountMerge).toMatchObject({
      email: 'legacy@example.com',
      phone: '+96566667777',
      age: 24,
      privacy: { showAge: false, showPhone: true, allowDirectInvites: true, isPrivateProfile: true }
    });
    expect(plan1.profileDetailsMerge).toMatchObject({
      bio: 'My private bio',
      favoriteSports: ['Football'],
      skills: { Football: 'Advanced' }
    });
    // Existing /userModeration/{uid} must NEVER be overwritten!
    expect(plan1.moderationBackfill).toBeNull();
    expect(plan1.publicFieldsToDelete).toEqual(
      expect.arrayContaining(['email', 'phone', 'age', 'bio', 'favoriteSports', 'skills', 'isBanned', 'banReason', 'canOrganize'])
    );

    // Idempotency check: once applied, re-running produces noOp: true
    const alreadyMigrated = planSingleUserPrivacyMigration({
      uid: 'u-legacy-1',
      publicDoc: {
        id: 'u-legacy-1',
        uid: 'u-legacy-1',
        name: 'Legacy User',
        privacy: { showAge: false, allowDirectInvites: true, isPrivateProfile: true }
      },
      privateAccountDoc: plan1.privateAccountMerge,
      profileDetailsDoc: plan1.profileDetailsMerge,
      moderationDoc: { userId: 'u-legacy-1', isBanned: false, canOrganize: true }
    });
    expect(alreadyMigrated.noOp).toBe(true);
    expect(alreadyMigrated.privateAccountMerge).toBeNull();
    expect(alreadyMigrated.profileDetailsMerge).toBeNull();
    expect(alreadyMigrated.publicFieldsToDelete).toEqual([]);
  });
});

describe('Task 5 (SEC-13): HTTP Security Headers (Cloudflare Pages _headers, Functions & Real Express Server)', () => {
  it('public/_headers defines complete non-wildcard security headers for both /* and /api/*', () => {
    const headersFile = fs.readFileSync(path.resolve(process.cwd(), 'public/_headers'), 'utf8');

    // Must cover /* and /api/*
    expect(headersFile).toContain('/*');
    expect(headersFile).toContain('/api/*');
    expect(headersFile).toContain('Strict-Transport-Security: max-age=31536000; includeSubDomains');
    expect(headersFile).toContain('X-Content-Type-Options: nosniff');
    expect(headersFile).toContain('X-Frame-Options: DENY');
    expect(headersFile).toContain('Referrer-Policy: strict-origin-when-cross-origin');
    expect(headersFile).toContain('Permissions-Policy:');
    expect(headersFile).toContain('Content-Security-Policy:');
    expect(headersFile).toContain("frame-ancestors 'none'");
    expect(headersFile).toContain("object-src 'none'");
    expect(headersFile).toContain('https://firestore.googleapis.com');
    expect(headersFile).toContain('https://identitytoolkit.googleapis.com');
    expect(headersFile).toContain('https://firebasestorage.googleapis.com');
    expect(headersFile).toContain('https://maps.googleapis.com');
    expect(headersFile).toContain('https://fonts.googleapis.com');

    // No broad wildcard * or https: in any CSP line
    const cspLines = headersFile
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('Content-Security-Policy:'));
    expect(cspLines.length).toBe(2);
    for (const line of cspLines) {
      expect(line).not.toMatch(/\s\*(?:\s|;|$)/);
      expect(line).not.toMatch(/\shttps:(?:\s|;|$)/);
    }
  });

  it('buildSecurityHeaders & Cloudflare Functions buildCorsHeaders emit tailored CSP and headers cleanly', () => {
    const prodPage = buildSecurityHeaders({ isProduction: true, allowPreviewFraming: false, isHttps: true, isApiRoute: false });
    expect(prodPage['Strict-Transport-Security']).toContain('max-age=31536000');
    expect(prodPage['X-Frame-Options']).toBe('DENY');
    expect(prodPage['Content-Security-Policy']).toContain("frame-ancestors 'none'");
    expect(prodPage['Content-Security-Policy']).toContain('upgrade-insecure-requests');

    const devPreview = buildSecurityHeaders({ isProduction: false, allowPreviewFraming: true, isHttps: false, isApiRoute: false });
    expect(devPreview['Strict-Transport-Security']).toBeUndefined();
    expect(devPreview['X-Frame-Options']).toBeUndefined();
    expect(devPreview['Content-Security-Policy']).toContain('frame-ancestors');

    const mockReq = new Request('https://la3ibkw.com/api/health', {
      headers: { Origin: 'https://la3ibkw.com' }
    });
    const { headers: fnHeaders, originAllowed } = buildCorsHeaders(mockReq, { env: { NODE_ENV: 'production' } });
    expect(originAllowed).toBe(true);
    expect(fnHeaders.get('X-Content-Type-Options')).toBe('nosniff');
    expect(fnHeaders.get('X-Frame-Options')).toBe('DENY');
    expect(fnHeaders.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(fnHeaders.get('Permissions-Policy')).toContain('camera=()');
    expect(fnHeaders.get('Content-Security-Policy')).toBe(API_CONTENT_SECURITY_POLICY);
    expect(fnHeaders.get('Strict-Transport-Security')).toContain('max-age=31536000');
    expect(fnHeaders.get('Access-Control-Allow-Origin')).toBe('https://la3ibkw.com');

    const csp = buildPageContentSecurityPolicy({ isProduction: true, allowPreviewFraming: false });
    expect(csp).not.toMatch(/\s\*(?:\s|;|$)/);
  });

  describe('Real HTTP verification against Express server.ts', () => {
    let server: http.Server | null = null;
    let baseUrl = '';

    afterEach(async () => {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
        server = null;
      }
    });

    it('emits SEC-13 headers over real HTTP on /api/health, /api/time, /game/:id, and CORS preflight without duplicates', async () => {
      const { app } = await import('../server');
      server = await new Promise<http.Server>((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
      });
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind ephemeral port');
      baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1. /api/health over simulated HTTPS proxy
      const healthRes = await fetch(`${baseUrl}/api/health`, {
        headers: {
          'X-Forwarded-Proto': 'https',
          Origin: 'https://la3ibkw.com'
        }
      });
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(healthRes.headers.get('x-frame-options')).toBe('DENY');
      expect(healthRes.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
      expect(healthRes.headers.get('permissions-policy')).toContain('geolocation=(self)');
      expect(healthRes.headers.get('strict-transport-security')).toContain('max-age=31536000');
      expect(healthRes.headers.get('content-security-policy')).toBe(API_CONTENT_SECURITY_POLICY);
      expect(healthRes.headers.get('access-control-allow-origin')).toBe('https://la3ibkw.com');

      // 2. /api/time returns valid JSON + strict headers
      const timeRes = await fetch(`${baseUrl}/api/time`);
      expect(timeRes.status).toBe(200);
      expect(timeRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(timeRes.headers.get('content-security-policy')).toBe(API_CONTENT_SECURITY_POLICY);

      // 3. /game/:gameId crawler HTML returns tailored page CSP (non-API)
      const ogRes = await fetch(`${baseUrl}/game/test-game-123`, {
        headers: {
          'User-Agent': 'WhatsApp/2.23.20.0',
          'X-Forwarded-Proto': 'https'
        }
      });
      expect(ogRes.status).toBe(200);
      const pageCsp = ogRes.headers.get('content-security-policy') || '';
      expect(pageCsp).toContain('https://firestore.googleapis.com');
      expect(pageCsp).toContain('https://maps.googleapis.com');
      expect(ogRes.headers.get('strict-transport-security')).toContain('max-age=31536000');

      // 4. Disallowed origin preflight rejected with 403 while still emitting security headers
      const blockedPreflight = await fetch(`${baseUrl}/api/time`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil-attacker.example' }
      });
      expect(blockedPreflight.status).toBe(403);
      expect(blockedPreflight.headers.get('x-content-type-options')).toBe('nosniff');
      expect(blockedPreflight.headers.get('access-control-allow-origin')).toBeNull();
    });
  });
});

describe('Task 5 Static Invariants: storage.rules & firestore.rules', () => {
  it('storage.rules targets named Firestore DB, removes hardcoded emails, enforces MIME/size/moderation, and preserves appeal uploads', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'storage.rules'), 'utf8');
    expect(rules).toContain('ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d');
    expect(rules).not.toMatch(/Khalidalami5555@gmail\.com/i);
    expect(rules).not.toMatch(/@gmail\.com/i);
    expect(rules).toContain('isAllowedRasterImage()');
    expect(rules).toContain('isAllowedBookingDocument()');
    expect(rules).toContain('isStorageAdmin()');
    expect(rules).toContain('isStorageAccountDeleted()');
    expect(rules).toContain('isStorageUserBanned()');
    expect(rules).toContain('isStorageUserEligibleForHostingDirect()');
    expect(rules).toContain('canStorageUserUploadBooking()');
    expect(rules).toContain('match /users/{userId}/{fileName}');
    expect(rules).toContain('match /venues/{venueId}/{fileName}');
    expect(rules).toContain('match /bookings/{userId}/{fileName}');
    expect(rules).toContain('match /supportAttachments/{userId}/{fileName}');
    // Separate create, update vs delete so delete never inspects request.resource
    expect(rules).toContain('allow create, update:');
    expect(rules).toContain('allow delete:');
  });

  it('firestore.rules enforces SEC-14 private/account, profileDetails/details, hidden age, no base64 media, and no public booking URLs', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    expect(rules).toContain('function hasProhibitedPublicUserFields(');
    expect(rules).toContain('function isValidPublicUserPrivacyAndMedia(');
    expect(rules).toContain('function isSafePublicAvatarValue(');
    expect(rules).toContain('function isSafePublicBannerValue(');
    expect(rules).toContain('function isValidPrivateAccountDoc(');
    expect(rules).toContain('function isValidProfileDetailsDoc(');
    expect(rules).toContain('function isValidBookingStoragePathForUser(');
    expect(rules).toContain('match /private/{docId}');
    expect(rules).toContain('match /profileDetails/{docId}');
    expect(rules).toContain("!('bookingConfirmationUrl' in request.resource.data)");
  });
});
