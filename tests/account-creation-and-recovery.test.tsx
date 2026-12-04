import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_GUEST_AVATAR } from '../src/types';

// Hoisted Firestore & Auth mocks
const mocks = vi.hoisted(() => ({
  getDoc: vi.fn(),
  setDoc: vi.fn(),
  updateDoc: vi.fn(),
  runTransaction: vi.fn(),
  deleteField: vi.fn(() => ({ _sentinel: 'deleteField' })),
  serverTimestamp: vi.fn(() => ({ _sentinel: 'serverTimestamp' }))
}));

vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return {
    ...actual,
    getDoc: (...args: any[]) => mocks.getDoc(...args),
    setDoc: (...args: any[]) => mocks.setDoc(...args),
    updateDoc: (...args: any[]) => mocks.updateDoc(...args),
    runTransaction: (...args: any[]) => mocks.runTransaction(...args),
    deleteField: () => mocks.deleteField(),
    serverTimestamp: () => mocks.serverTimestamp(),
    doc: (...args: any[]) => {
      const parts = args.slice(1);
      const path = parts.join('/');
      const id = parts[parts.length - 1] || 'mock-doc-id';
      return { _path: path, path, id, type: 'document' };
    },
    collection: (...args: any[]) => {
      const parts = args.slice(1);
      const path = parts.join('/');
      const id = parts[parts.length - 1] || 'mock-col-id';
      return { _path: path, path, id, type: 'collection' };
    }
  };
});

// Mock useApp for AuthModal UI tests
const mockUseApp = vi.hoisted(() => vi.fn());
vi.mock('../src/context/AppContext', () => ({
  useApp: () => mockUseApp()
}));

import {
  createOrFetchUserProfile,
  sanitizeFirestoreData,
  mapFirebaseAuthError,
  logAuthErrorSafely,
  ProfileInitializationError,
  isProfileInitializationError,
  setPendingRegistrationProfile,
  clearPendingRegistrationProfile,
  _resetProfileInitStateForTests,
  _setTestAuthInstance,
  _setTestDbInstance
} from '../src/lib/firebase';
import { AuthModal } from '../src/components/AuthModal';

function makeDocSnap(id: string, exists: boolean, data?: Record<string, any>) {
  return {
    id,
    exists: () => exists,
    data: () => (exists ? { ...(data || {}) } : undefined)
  };
}

/**
 * Recursively asserts that no `undefined` values exist anywhere in a Firestore payload.
 */
function assertNoUndefinedDeep(value: unknown, path = 'root'): void {
  if (value === undefined) {
    throw new Error(`Found unsupported undefined value at ${path}`);
  }
  if (value === null || typeof value !== 'object') return;
  if (value instanceof Date) return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoUndefinedDeep(item, `${path}[${idx}]`));
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) {
      throw new Error(`Found unsupported undefined value at ${path}.${k}`);
    }
    assertNoUndefinedDeep(v, `${path}.${k}`);
  }
}

describe('Critical Account Creation Fix & Profile Recovery Verification Suite', () => {
  const mockDb = { type: 'firestore-mock' } as any;
  let store: Map<string, Record<string, any>>;

  beforeEach(() => {
    vi.clearAllMocks();
    _resetProfileInitStateForTests();
    _setTestDbInstance(mockDb);
    store = new Map<string, Record<string, any>>();

    mocks.getDoc.mockImplementation(async (ref: any) => {
      const existing = store.get(ref.path);
      return makeDocSnap(ref.id, Boolean(existing), existing);
    });

    mocks.setDoc.mockImplementation(async (ref: any, data: Record<string, any>, options?: { merge?: boolean }) => {
      // Simulate real Firestore SDK rejection when any field is `undefined`
      assertNoUndefinedDeep(data, ref.path);
      const prev = options?.merge ? (store.get(ref.path) || {}) : {};
      store.set(ref.path, { ...prev, ...data });
    });

    mocks.updateDoc.mockImplementation(async (ref: any, data: Record<string, any>) => {
      const prev = store.get(ref.path) || {};
      const next = { ...prev };
      for (const [k, v] of Object.entries(data)) {
        if ((v as any)?._sentinel === 'deleteField') {
          delete next[k];
        } else {
          next[k] = v;
        }
      }
      store.set(ref.path, next);
    });

    mocks.runTransaction.mockImplementation(async (_db: any, updateFn: any) => {
      const pendingOps: Promise<any>[] = [];
      const tx = {
        get: async (ref: any) => {
          const existing = store.get(ref.path);
          return makeDocSnap(ref.id, Boolean(existing), existing);
        },
        set: (ref: any, data: Record<string, any>, options?: { merge?: boolean }) => {
          const res = mocks.setDoc(ref, data, options);
          if (res && typeof (res as any).then === 'function') {
            pendingOps.push(res);
          }
        },
        update: (ref: any, data: Record<string, any>) => {
          const prev = store.get(ref.path) || {};
          store.set(ref.path, { ...prev, ...data });
        },
        delete: (ref: any) => {
          store.delete(ref.path);
        }
      };
      const result = await updateFn(tx);
      if (pendingOps.length > 0) {
        await Promise.all(pendingOps);
      }
      return result;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1 & 2 & 3. Email/password registration without photoURL + Firestore schema + default avatar', () => {
    it('creates users/{uid}, users/{uid}/private/account, and usernames/{norm} with zero undefined fields and omits photoURL', async () => {
      const uid = 'uid-email-new-001';
      const firebaseUser = {
        uid,
        email: 'faisal.kw@example.com',
        displayName: 'Faisal Al-Sabah',
        photoURL: null,
        emailVerified: false
      } as any;

      _setTestAuthInstance({ currentUser: firebaseUser } as any);

      const profile = await createOrFetchUserProfile(firebaseUser, {
        name: 'Faisal Al-Sabah',
        area: 'Salmiya',
        photoURL: undefined,
        bio: undefined,
        age: undefined
      });

      const writtenPublic = store.get(`users/${uid}`);
      const writtenPrivate = store.get(`users/${uid}/private/account`);

      expect(writtenPublic).toBeDefined();
      expect(writtenPrivate).toBeDefined();

      // Strict check: photoURL must be omitted (not undefined), persisted avatar must be '' (no data: URI in Firestore), UI returns DEFAULT_GUEST_AVATAR
      expect(Object.prototype.hasOwnProperty.call(writtenPublic, 'photoURL')).toBe(false);
      expect(writtenPublic!.avatar).toBe('');
      expect(profile.avatar).toBe(DEFAULT_GUEST_AVATAR);
      expect(profile.photoURL).toBeUndefined();

      // Private email stored only in users/{uid}/private/account, not in public doc
      expect(Object.prototype.hasOwnProperty.call(writtenPublic, 'email')).toBe(false);
      expect(writtenPrivate!.email).toBe('faisal.kw@example.com');
      expect(writtenPrivate!.uid).toBe(uid);

      // Valid username reserved
      expect(writtenPublic!.username).toMatch(/^[a-z0-9_]{3,25}$/);
      const usernameDoc = store.get(`usernames/${writtenPublic!.username}`);
      expect(usernameDoc).toBeDefined();
      expect(usernameDoc!.uid).toBe(uid);

      // Verify zero undefined values anywhere in all setDoc payloads
      for (const [, payload] of mocks.setDoc.mock.calls) {
        assertNoUndefinedDeep(payload);
      }
    });
  });

  describe('4. Refreshing / signing back into newly created account', () => {
    it('returns the persisted profile on subsequent sign-in without overwriting users/{uid}', async () => {
      const uid = 'uid-return-002';
      const firebaseUser = {
        uid,
        email: 'noura@example.com',
        displayName: 'Noura Al-Kandari',
        photoURL: null,
        emailVerified: true
      } as any;

      _setTestAuthInstance({ currentUser: firebaseUser } as any);

      // First registration
      const created = await createOrFetchUserProfile(firebaseUser, {
        name: 'Noura Al-Kandari',
        area: 'Mishref'
      });
      expect(created.name).toBe('Noura Al-Kandari');
      expect(created.area).toBe('Mishref');

      // Reset call counts to observe refresh / re-login behavior
      mocks.setDoc.mockClear();

      const reloaded = await createOrFetchUserProfile(firebaseUser);
      expect(reloaded.id).toBe(uid);
      expect(reloaded.name).toBe('Noura Al-Kandari');
      expect(reloaded.area).toBe('Mishref');
      expect(reloaded.avatar).toBe(DEFAULT_GUEST_AVATAR);
      expect(reloaded.email).toBe('noura@example.com');

      // Existing users/{uid} must NOT be rewritten on refresh/sign-in
      const publicWrites = mocks.setDoc.mock.calls.filter(([ref]) => ref.path === `users/${uid}`);
      expect(publicWrites).toHaveLength(0);
    });
  });

  describe('5. Recovering partially created account (Auth exists, users/{uid} missing)', () => {
    it('recovers missing users/{uid} and private/account while preserving existing username reservation owned by the same UID', async () => {
      const uid = 'uid-partial-003';
      const firebaseUser = {
        uid,
        email: 'hamad.partial@example.com',
        displayName: 'Hamad Al-Mutairi',
        photoURL: null,
        emailVerified: false
      } as any;

      _setTestAuthInstance({ currentUser: firebaseUser } as any);

      // Simulate partial account state from the previous bug:
      // username doc was reserved for this UID, but users/{uid} failed before writing!
      store.set('usernames/hamad_partial', {
        uid,
        username: 'hamad_partial',
        normalized: 'hamad_partial',
        createdAt: '2026-10-01T10:00:00.000Z'
      });

      const recovered = await createOrFetchUserProfile(firebaseUser, {
        name: 'Hamad Al-Mutairi',
        area: 'Jabriya'
      });

      expect(recovered.id).toBe(uid);
      expect(recovered.username).toBe('hamad_partial');
      expect(recovered.area).toBe('Jabriya');
      expect(recovered.avatar).toBe(DEFAULT_GUEST_AVATAR);
      expect(recovered.email).toBe('hamad.partial@example.com');

      expect(store.get(`users/${uid}`)).toBeDefined();
      expect(store.get(`users/${uid}/private/account`)?.email).toBe('hamad.partial@example.com');
    });
  });

  describe('6. Simulated Firestore write failure -> friendly bilingual error + retry succeeds', () => {
    it('throws ProfileInitializationError on write failure, maps to friendly EN/AR copy without leaks, and succeeds on retry', async () => {
      const uid = 'uid-secret-999';
      const firebaseUser = {
        uid,
        email: 'retry.user@example.com',
        displayName: 'Retry Athlete',
        photoURL: null,
        emailVerified: false
      } as any;

      _setTestAuthInstance({ currentUser: firebaseUser } as any);

      // Force users/{uid} setDoc to fail with raw Firestore SDK message on first attempt
      let failOnce = true;
      const defaultSetDocImpl = mocks.setDoc.getMockImplementation()!;
      mocks.setDoc.mockImplementation(async (ref: any, data: Record<string, any>, options?: any) => {
        if (ref.path === `users/${uid}` && failOnce) {
          failOnce = false;
          throw new Error(
            `Function setDoc() called with invalid data. Unsupported field value: undefined (found in field photoURL in document users/${uid})`
          );
        }
        return defaultSetDocImpl(ref, data, options);
      });

      const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      let caughtErr: unknown;
      try {
        await createOrFetchUserProfile(firebaseUser, { name: 'Retry Athlete', area: 'Salmiya' });
      } catch (err) {
        caughtErr = err;
      }

      expect(isProfileInitializationError(caughtErr)).toBe(true);
      expect((caughtErr as ProfileInitializationError).phase).toBe('public_profile');
      expect((caughtErr as ProfileInitializationError).authSucceeded).toBe(true);

      // Friendly EN & AR error mapping — never expose setDoc, photoURL, users/, or UID
      const msgEn = mapFirebaseAuthError(caughtErr, 'en');
      const msgAr = mapFirebaseAuthError(caughtErr, 'ar');
      expect(msgEn).toBe("We couldn't complete your account setup. Please try again.");
      expect(msgAr).toBe('ما قدرنا نكمل تسجيل حسابك. حاول مرة ثانية.');
      expect(msgEn).not.toMatch(/setDoc|photoURL|users\/|uid-secret-999/i);
      expect(msgAr).not.toMatch(/setDoc|photoURL|users\/|uid-secret-999/i);

      // Even if a raw non-Firebase Error containing Firestore internals reaches mapFirebaseAuthError, never echo it!
      const rawLeakAttempt = new Error(
        'Function setDoc() called with invalid data. Unsupported field value: undefined (found in field photoURL in document users/uid-secret-999)'
      );
      const safeRawEn = mapFirebaseAuthError(rawLeakAttempt, 'en');
      const safeRawAr = mapFirebaseAuthError(rawLeakAttempt, 'ar');
      expect(safeRawEn).not.toMatch(/setDoc|photoURL|users\/|uid-secret-999/i);
      expect(safeRawAr).not.toMatch(/setDoc|photoURL|users\/|uid-secret-999/i);

      // Safe logging must never print emails, UIDs, passwords, or raw Firestore paths
      for (const callArgs of consoleErrSpy.mock.calls) {
        const serialized = JSON.stringify(callArgs);
        expect(serialized).not.toContain('uid-secret-999');
        expect(serialized).not.toContain('retry.user@example.com');
        expect(serialized).not.toContain('setDoc()');
      }

      // Retry now succeeds cleanly
      const recovered = await createOrFetchUserProfile(firebaseUser, {
        name: 'Retry Athlete',
        area: 'Salmiya'
      });
      expect(recovered.id).toBe(uid);
      expect(recovered.name).toBe('Retry Athlete');
      expect(store.get(`users/${uid}`)).toBeDefined();
    });

    it('logAuthErrorSafely strips sensitive fields and logs only safe error metadata', () => {
      const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      logAuthErrorSafely('test_context', {
        code: 'permission-denied',
        name: 'FirebaseError',
        message: 'Sensitive email user@secret.com and uid secret-uid-123 and password MyPassword!'
      });

      expect(consoleErrSpy).toHaveBeenCalledTimes(1);
      const serialized = JSON.stringify(consoleErrSpy.mock.calls[0]);
      expect(serialized).toContain('permission-denied');
      expect(serialized).not.toContain('user@secret.com');
      expect(serialized).not.toContain('secret-uid-123');
      expect(serialized).not.toContain('MyPassword!');
    });
  });

  describe('7 & 8. Google Sign-In with and without photoURL', () => {
    it('preserves a valid Google Sign-In photoURL in both avatar and photoURL', async () => {
      const uid = 'uid-google-photo-004';
      const googlePhoto = 'https://lh3.googleusercontent.com/a/valid-google-avatar=s96-c';
      const firebaseUser = {
        uid,
        email: 'google.with.photo@gmail.com',
        displayName: 'Yousef Google',
        photoURL: googlePhoto,
        emailVerified: true
      } as any;

      _setTestAuthInstance({ currentUser: firebaseUser } as any);

      const profile = await createOrFetchUserProfile(firebaseUser);
      const writtenPublic = store.get(`users/${uid}`);

      expect(profile.avatar).toBe(googlePhoto);
      expect(profile.photoURL).toBe(googlePhoto);
      expect(writtenPublic!.avatar).toBe(googlePhoto);
      expect(writtenPublic!.photoURL).toBe(googlePhoto);
    });

    it('handles Google Sign-In without photoURL (empty string or null) by omitting photoURL and using default avatar', async () => {
      const uid = 'uid-google-nophoto-005';
      const firebaseUser = {
        uid,
        email: 'google.no.photo@gmail.com',
        displayName: 'Dalal Google',
        photoURL: '   ',
        emailVerified: true
      } as any;

      _setTestAuthInstance({ currentUser: firebaseUser } as any);

      const profile = await createOrFetchUserProfile(firebaseUser);
      const writtenPublic = store.get(`users/${uid}`);

      expect(profile.avatar).toBe(DEFAULT_GUEST_AVATAR);
      expect(profile.photoURL).toBeUndefined();
      expect(writtenPublic!.avatar).toBe('');
      expect(Object.prototype.hasOwnProperty.call(writtenPublic, 'photoURL')).toBe(false);
    });
  });

  describe('9. Existing user profiles are never overwritten and missing optional fields normalize safely', () => {
    it('never overwrites an existing profile if getDoc throws a transient error', async () => {
      const uid = 'uid-existing-transient-006';
      const firebaseUser = {
        uid,
        email: 'veteran@example.com',
        displayName: 'Veteran Player',
        photoURL: null,
        emailVerified: true
      } as any;

      _setTestAuthInstance({ currentUser: firebaseUser } as any);

      const defaultGetDoc = mocks.getDoc.getMockImplementation()!;
      mocks.getDoc.mockImplementation(async (ref: any) => {
        if (ref.path === `users/${uid}`) {
          throw Object.assign(new Error('Client is offline'), { code: 'unavailable' });
        }
        return defaultGetDoc(ref);
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(createOrFetchUserProfile(firebaseUser)).rejects.toBeInstanceOf(ProfileInitializationError);

      // Critically: setDoc MUST NOT have been called on users/{uid}
      const publicWrites = mocks.setDoc.mock.calls.filter(([ref]) => ref.path === `users/${uid}`);
      expect(publicWrites).toHaveLength(0);
    });

    it('normalizes an existing profile that is missing optional fields without mutating Firestore', async () => {
      const uid = 'uid-legacy-minimal-007';
      const firebaseUser = {
        uid,
        email: 'minimal@example.com',
        displayName: null,
        photoURL: null,
        emailVerified: true
      } as any;

      _setTestAuthInstance({ currentUser: firebaseUser } as any);

      // Minimal existing doc missing avatar, photoURL, bio, skills, favoriteSports, privacy
      store.set(`users/${uid}`, {
        id: uid,
        name: 'Legacy Athlete',
        username: 'legacy_athlete',
        gamesPlayed: 14,
        gamesHosted: 5
      });
      store.set(`users/${uid}/private/account`, {
        email: 'minimal@example.com',
        uid
      });

      const profile = await createOrFetchUserProfile(firebaseUser);
      expect(profile.name).toBe('Legacy Athlete');
      expect(profile.gamesPlayed).toBe(14);
      expect(profile.gamesHosted).toBe(5);
      expect(profile.avatar).toBe(DEFAULT_GUEST_AVATAR);
      expect(profile.photoURL).toBeUndefined();
      expect(profile.favoriteSports).toEqual(['Football', 'Padel']);
      expect(profile.privacy.allowDirectInvites).toBe(true);

      const publicWrites = mocks.setDoc.mock.calls.filter(([ref]) => ref.path === `users/${uid}`);
      expect(publicWrites).toHaveLength(0);
    });
  });

  describe('10. Concurrent / duplicate registration calls deduplicate cleanly', () => {
    it('deduplicates simultaneous registerWithEmail + onAuthStateChanged calls into a single Firestore write preserving name & area', async () => {
      const uid = 'uid-concurrent-008';
      const email = 'salman.race@example.com';
      const firebaseUser = {
        uid,
        email,
        displayName: null,
        photoURL: null,
        emailVerified: false
      } as any;

      _setTestAuthInstance({ currentUser: firebaseUser } as any);

      // Mimic registerWithEmail setting pending registration info before onAuthStateChanged fires
      setPendingRegistrationProfile(email, { name: 'Salman Al-Mutairi', area: 'Mishref' });

      // Fire both calls concurrently (first from onAuthStateChanged without initialInfo, second from registerWithEmail)
      const [fromListener, fromRegister] = await Promise.all([
        createOrFetchUserProfile(firebaseUser),
        createOrFetchUserProfile(firebaseUser, { name: 'Salman Al-Mutairi', area: 'Mishref' })
      ]);

      expect(fromListener.name).toBe('Salman Al-Mutairi');
      expect(fromListener.area).toBe('Mishref');
      expect(fromRegister).toEqual(fromListener);

      // Must only write users/{uid} ONCE
      const publicWrites = mocks.setDoc.mock.calls.filter(([ref]) => ref.path === `users/${uid}`);
      expect(publicWrites).toHaveLength(1);

      // Pending info cleared after completion
      clearPendingRegistrationProfile(email);
    });
  });

  describe('11. New regular accounts always receive non-admin permissions & sanitizeFirestoreData strips nested undefined', () => {
    it('enforces role: player, isAdmin: false, canOrganize: true even if initialInfo attempts escalation', async () => {
      const uid = 'uid-regular-escalation-009';
      const firebaseUser = {
        uid,
        email: 'normal.player@example.com',
        displayName: 'Normal Player',
        photoURL: null,
        emailVerified: true
      } as any;

      _setTestAuthInstance({ currentUser: firebaseUser } as any);

      const profile = await createOrFetchUserProfile(firebaseUser, {
        name: 'Normal Player',
        isAdmin: true,
        role: 'admin',
        canOrganize: false
      } as any);

      const writtenPublic = store.get(`users/${uid}`);
      expect(profile.isAdmin).toBe(false);
      expect(profile.canOrganize).toBe(true);
      expect(writtenPublic!.isAdmin).toBeUndefined();
      expect(writtenPublic!.role).toBeUndefined();
      expect(writtenPublic!.canOrganize).toBeUndefined();
    });

    it('sanitizeFirestoreData recursively removes undefined keys & array entries while preserving null, Date, and sentinel instances', () => {
      class MockSentinel {
        readonly type = 'serverTimestamp';
      }
      const sentinel = new MockSentinel();
      const now = new Date('2026-11-01T12:00:00.000Z');

      const input = {
        name: 'Test',
        photoURL: undefined,
        nullableField: null,
        createdAt: now,
        serverTs: sentinel,
        nested: {
          keep: 'yes',
          drop: undefined,
          deep: {
            dropToo: undefined,
            ok: 42
          }
        },
        tags: ['football', undefined, 'padel']
      };

      const cleaned = sanitizeFirestoreData(input);
      assertNoUndefinedDeep(cleaned);
      expect(Object.prototype.hasOwnProperty.call(cleaned, 'photoURL')).toBe(false);
      expect(cleaned.nullableField).toBeNull();
      expect(cleaned.createdAt).toBe(now);
      expect(cleaned.serverTs).toBe(sentinel);
      expect(cleaned.nested).toEqual({ keep: 'yes', deep: { ok: 42 } });
      expect(cleaned.tags).toEqual(['football', 'padel']);
    });
  });

  describe('12. AuthModal mobile layout, single-line divider, RTL support, error wrapping, and recovery mode', () => {
    const baseAppContext = (overrides: Record<string, any> = {}) => ({
      authModalOpen: true,
      setAuthModalOpen: vi.fn(),
      authModalMode: 'register' as const,
      setAuthModalMode: vi.fn(),
      loginWithEmail: vi.fn(),
      registerWithEmail: vi.fn(),
      loginWithGoogleAuth: vi.fn(),
      sendPasswordResetEmailAction: vi.fn(),
      firebaseUser: null,
      needsProfileRecovery: false,
      profileRecoveryError: null,
      completeProfileRecovery: vi.fn(),
      logout: vi.fn(),
      language: 'en' as const,
      t: (en: string, ar: string) => (overrides.language === 'ar' ? ar : en),
      ...overrides
    });

    it('renders mobile-scrollable Create Account modal with single-line "Or with email" divider and RTL-safe logical inputs in EN', () => {
      mockUseApp.mockReturnValue(baseAppContext());

      const html = renderToStaticMarkup(<AuthModal />);

      // Verify internal scrolling container and viewport-bounded modal card
      expect(html).toContain('data-testid="auth-modal-backdrop"');
      expect(html).toContain('items-start sm:items-center');
      expect(html).toContain('data-testid="auth-modal-card"');
      expect(html).toContain('max-h-[calc(100dvh-1.25rem)]');
      expect(html).toContain('flex-col');
      expect(html).toContain('dir="ltr"');

      expect(html).toContain('data-testid="auth-modal-scroll-container"');
      expect(html).toContain('overflow-y-auto');
      expect(html).toContain('overscroll-contain');
      expect(html).toContain('flex-1 min-h-0');

      // Verify single-line divider label ("Or with email")
      expect(html).toContain('data-testid="auth-email-divider-label"');
      expect(html).toContain('whitespace-nowrap');
      expect(html).toContain('shrink-0');
      expect(html).toContain('Or with email');

      // Verify RTL-safe logical icon & input positioning + mobile keyboard scroll margin
      expect(html).toContain('start-3');
      expect(html).toContain('ps-9 pe-3');
      expect(html).toContain('scroll-mb-20');

      // Verify submit CTA is present inside scrollable form
      expect(html).toContain('Create Athlete Profile');
    });

    it('renders Arabic (RTL) Create Account modal with single-line Arabic divider and dir="rtl"', () => {
      mockUseApp.mockReturnValue(baseAppContext({ language: 'ar' }));

      const html = renderToStaticMarkup(<AuthModal />);

      expect(html).toContain('dir="rtl"');
      expect(html).toContain('data-testid="auth-email-divider-label"');
      expect(html).toContain('whitespace-nowrap');
      expect(html).toContain('أو بالبريد الإلكتروني');
      expect(html).toContain('إنشاء الحساب');
    });

    it('automatically renders Profile Recovery UI when needsProfileRecovery is active (even when authModalOpen is false)', () => {
      mockUseApp.mockReturnValue(
        baseAppContext({
          authModalOpen: false,
          needsProfileRecovery: true,
          profileRecoveryError: "We couldn't complete your account setup. Please try again.",
          firebaseUser: {
            uid: 'uid-recovery-ui',
            email: 'stuck@example.com',
            displayName: 'Stuck Athlete'
          }
        })
      );

      const html = renderToStaticMarkup(<AuthModal />);

      // Recovery panel must be visible even though authModalOpen is false
      expect(html).toContain('data-testid="profile-recovery-panel"');
      expect(html).toContain('Complete Your Account Setup');
      expect(html).toContain('Complete Account Setup');
      expect(html).toContain('Sign Out');

      // Close button must be hidden during mandatory recovery
      expect(html).not.toContain('aria-label="Close"');
    });

    it('renders Arabic Profile Recovery UI cleanly when language is ar', () => {
      mockUseApp.mockReturnValue(
        baseAppContext({
          language: 'ar',
          authModalOpen: false,
          needsProfileRecovery: true,
          profileRecoveryError: 'ما قدرنا نكمل تسجيل حسابك. حاول مرة ثانية.',
          firebaseUser: {
            uid: 'uid-recovery-ar',
            email: 'stuck.ar@example.com',
            displayName: 'لاعب كويتي'
          }
        })
      );

      const html = renderToStaticMarkup(<AuthModal />);

      expect(html).toContain('dir="rtl"');
      expect(html).toContain('data-testid="profile-recovery-panel"');
      expect(html).toContain('إكمال إعداد حسابك');
      expect(html).toContain('إكمال إعداد الحساب');
      expect(html).toContain('تسجيل الخروج');
    });
  });
});
