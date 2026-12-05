import { describe, it, expect, vi, beforeEach } from 'vitest';

const { store, mockFirestoreFns } = vi.hoisted(() => {
  const store = new Map<string, Record<string, any>>();
  const makeRef = (path: string) => ({ path });

  const mockFirestoreFns = {
    doc: vi.fn((_db: any, ...segments: string[]) => makeRef(segments.join('/'))),
    getDoc: vi.fn(async (ref: { path: string }) => {
      const data = store.get(ref.path);
      return {
        exists: () => data !== undefined,
        data: () => (data ? { ...data } : undefined)
      };
    }),
    setDoc: vi.fn(async (ref: { path: string }, payload: Record<string, any>, options?: { merge?: boolean }) => {
      const prev = options?.merge ? store.get(ref.path) || {} : {};
      store.set(ref.path, { ...prev, ...payload });
    }),
    updateDoc: vi.fn(async (ref: { path: string }, payload: Record<string, any>) => {
      const prev = store.get(ref.path) || {};
      store.set(ref.path, { ...prev, ...payload });
    }),
    deleteField: vi.fn(() => ({ __deleted: true }))
  };

  return { store, mockFirestoreFns };
});

vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return {
    ...actual,
    doc: mockFirestoreFns.doc,
    getDoc: mockFirestoreFns.getDoc,
    setDoc: mockFirestoreFns.setDoc,
    updateDoc: mockFirestoreFns.updateDoc,
    deleteField: mockFirestoreFns.deleteField
  };
});

import {
  createOrFetchUserProfile,
  _resetProfileInitStateForTests,
  _setTestAuthInstance
} from '../src/lib/firebase';

describe('createOrFetchUserProfile — Onboarding Initialization', () => {
  beforeEach(() => {
    store.clear();
    vi.clearAllMocks();
    _resetProfileInitStateForTests();
  });

  it('initializes brand-new email and Google profiles with onboardingCompleted: false in Firestore', async () => {
    const emailUser = {
      uid: 'uid-new-email-1',
      email: 'new.email@example.com',
      displayName: 'Salman Al-Azmi',
      photoURL: null,
      emailVerified: false
    } as any;
    _setTestAuthInstance({ currentUser: emailUser } as any);

    const emailProfile = await createOrFetchUserProfile(emailUser, {
      name: 'Salman Al-Azmi',
      area: 'Salmiya'
    });

    expect(emailProfile.onboardingCompleted).toBe(false);
    expect(emailProfile.onboardingVersion).toBe(1);
    expect(store.get('users/uid-new-email-1')?.onboardingCompleted).toBe(false);
    expect(store.get('users/uid-new-email-1')?.onboardingVersion).toBe(1);

    const googleUser = {
      uid: 'uid-new-google-2',
      email: 'new.google@example.com',
      displayName: 'Dalal Al-Rashed',
      photoURL: 'https://lh3.googleusercontent.com/a/dalal',
      emailVerified: true
    } as any;
    _setTestAuthInstance({ currentUser: googleUser } as any);

    const googleProfile = await createOrFetchUserProfile(googleUser);

    expect(googleProfile.onboardingCompleted).toBe(false);
    expect(googleProfile.onboardingVersion).toBe(1);
    expect(store.get('users/uid-new-google-2')?.onboardingCompleted).toBe(false);
  });

  it('preserves existing user profiles without resetting onboardingCompleted (both true and legacy undefined)', async () => {
    // Existing completed user
    store.set('users/uid-existing-completed', {
      id: 'uid-existing-completed',
      uid: 'uid-existing-completed',
      name: 'Completed User',
      username: 'completed_user',
      avatar: '',
      area: 'Mishref',
      onboardingCompleted: true,
      onboardingVersion: 1
    });

    // Legacy existing user without onboardingCompleted field
    store.set('users/uid-existing-legacy', {
      id: 'uid-existing-legacy',
      uid: 'uid-existing-legacy',
      name: 'Legacy User',
      username: 'legacy_user',
      avatar: '',
      area: 'Hawalli'
    });

    const completedAuth = {
      uid: 'uid-existing-completed',
      email: 'completed@example.com',
      emailVerified: true
    } as any;
    _setTestAuthInstance({ currentUser: completedAuth } as any);
    const completedProfile = await createOrFetchUserProfile(completedAuth);
    expect(completedProfile.onboardingCompleted).toBe(true);

    const legacyAuth = {
      uid: 'uid-existing-legacy',
      email: 'legacy@example.com',
      emailVerified: true
    } as any;
    _setTestAuthInstance({ currentUser: legacyAuth } as any);
    const legacyProfile = await createOrFetchUserProfile(legacyAuth);
    expect(legacyProfile.onboardingCompleted).toBeUndefined();
  });
});
