// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { UserProfile } from '../src/types';

// Enable React act() environment for jsdom
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// Mock firebase module with controllable auth listener and in-memory Firestore user store
const firebaseMocks = vi.hoisted(() => {
  type AuthCb = (user: any | null) => void | Promise<void>;
  const authListeners = new Set<AuthCb>();
  const userProfilesStore = new Map<string, UserProfile>();
  let currentAuthUser: any | null = null;
  let profileFetchDelayController: {
    promise: Promise<void>;
    resolve: () => void;
  } | null = null;

  const reset = () => {
    authListeners.clear();
    userProfilesStore.clear();
    currentAuthUser = null;
    profileFetchDelayController = null;
  };

  const emitAuthState = async (user: any | null) => {
    currentAuthUser = user;
    for (const cb of Array.from(authListeners)) {
      await cb(user);
    }
  };

  const createDeferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    profileFetchDelayController = { promise, resolve };
    return profileFetchDelayController;
  };

  const buildNewProfile = (user: any, initialInfo?: Partial<UserProfile>): UserProfile => ({
    id: user.uid,
    uid: user.uid,
    name: initialInfo?.name || user.displayName || 'New Athlete',
    username: `user_${user.uid.slice(0, 8)}`,
    email: user.email || '',
    avatar: '',
    area: initialInfo?.area || 'Salmiya',
    bio: 'Sports lover on La3ib Kuwait.',
    favoriteSports: ['Football', 'Padel'],
    skills: { Football: 'Intermediate', Padel: 'Beginner' },
    gamesPlayed: 0,
    gamesHosted: 0,
    attendanceRate: 100,
    isOrganizer: false,
    canOrganize: true,
    isAdmin: false,
    isDemoUser: false,
    onboardingCompleted: false,
    onboardingVersion: 1,
    privacy: { showAge: true, showPhone: false, allowDirectInvites: true }
  });

  const subscribeToAuthState = vi.fn((cb: AuthCb) => {
    authListeners.add(cb);
    return () => {
      authListeners.delete(cb);
    };
  });

  const createOrFetchUserProfile = vi.fn(async (user: any, initialInfo?: Partial<UserProfile>): Promise<UserProfile> => {
    if (profileFetchDelayController) {
      await profileFetchDelayController.promise;
    }
    const existing = userProfilesStore.get(user.uid);
    if (existing) {
      return { ...existing };
    }
    const created = buildNewProfile(user, initialInfo);
    userProfilesStore.set(user.uid, created);
    return { ...created };
  });

  const updateUserProfileInFirestore = vi.fn(async (uid: string, updates: Partial<UserProfile>) => {
    const existing = userProfilesStore.get(uid);
    if (existing) {
      userProfilesStore.set(uid, { ...existing, ...updates });
    }
  });

  const registerWithEmailPassword = vi.fn(async (email: string, _pass: string, displayName: string) => {
    const uid = `email_${email.split('@')[0].replace(/[^a-z0-9]/gi, '_')}`;
    const user = { uid, email, displayName, emailVerified: false };
    currentAuthUser = user;
    // Simulate Firebase firing onAuthStateChanged immediately upon account creation
    queueMicrotask(() => {
      authListeners.forEach((cb) => {
        void cb(user);
      });
    });
    return user;
  });

  const loginWithEmailPassword = vi.fn(async (email: string, _pass: string) => {
    const existingEntry = Array.from(userProfilesStore.values()).find((p) => p.email === email);
    const uid = existingEntry?.uid || `existing_${email.split('@')[0].replace(/[^a-z0-9]/gi, '_')}`;
    const user = { uid, email, displayName: existingEntry?.name || 'Returning Athlete', emailVerified: true };
    currentAuthUser = user;
    queueMicrotask(() => {
      authListeners.forEach((cb) => {
        void cb(user);
      });
    });
    return user;
  });

  let nextGoogleUser: any | null = null;
  const setNextGoogleUser = (user: any) => {
    nextGoogleUser = user;
  };

  const loginWithGoogle = vi.fn(async () => {
    const user = nextGoogleUser || {
      uid: 'google_new_uid_1',
      email: 'new.google@example.com',
      displayName: 'Google Athlete',
      photoURL: 'https://lh3.googleusercontent.com/a/example',
      emailVerified: true
    };
    currentAuthUser = user;
    queueMicrotask(() => {
      authListeners.forEach((cb) => {
        void cb(user);
      });
    });
    return user;
  });

  const logoutUser = vi.fn(async () => {
    currentAuthUser = null;
    queueMicrotask(() => {
      authListeners.forEach((cb) => {
        void cb(null);
      });
    });
  });

  return {
    reset,
    emitAuthState,
    createDeferred,
    userProfilesStore,
    setNextGoogleUser,
    subscribeToAuthState,
    createOrFetchUserProfile,
    updateUserProfileInFirestore,
    registerWithEmailPassword,
    loginWithEmailPassword,
    loginWithGoogle,
    logoutUser,
    getCurrentAuthUser: () => currentAuthUser
  };
});

vi.mock('../src/lib/firebase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/firebase')>();
  const noopUnsub = () => () => {};
  return {
    ...actual,
    isFirebaseConfigured: true,
    subscribeToAuthState: firebaseMocks.subscribeToAuthState,
    createOrFetchUserProfile: firebaseMocks.createOrFetchUserProfile,
    updateUserProfileInFirestore: firebaseMocks.updateUserProfileInFirestore,
    registerWithEmailPassword: firebaseMocks.registerWithEmailPassword,
    loginWithEmailPassword: firebaseMocks.loginWithEmailPassword,
    loginWithGoogle: firebaseMocks.loginWithGoogle,
    logoutUser: firebaseMocks.logoutUser,
    setPendingRegistrationProfile: vi.fn(),
    clearPendingRegistrationProfile: vi.fn(),
    extractAuthActionParams: vi.fn(() => ({ mode: null, oobCode: null, apiKey: null })),
    subscribeToDiscoverGames: vi.fn(noopUnsub),
    subscribeToMyGames: vi.fn(noopUnsub),
    subscribeToPublicPlayers: vi.fn(noopUnsub),
    subscribeToUserFollowing: vi.fn(noopUnsub),
    subscribeToUserFollowers: vi.fn(noopUnsub),
    subscribeToUserFriends: vi.fn(noopUnsub),
    subscribeToIncomingFriendRequests: vi.fn(noopUnsub),
    subscribeToOutgoingFriendRequests: vi.fn(noopUnsub),
    subscribeToIncomingGameInvites: vi.fn(noopUnsub),
    subscribeToBlockedPlayers: vi.fn(noopUnsub),
    subscribeToUserNotifications: vi.fn(noopUnsub),
    subscribeToUserHostingLimit: vi.fn(noopUnsub),
    fetchAuthoritativeServerTimeOffset: vi.fn(async () => 0),
    fetchUserBadgesFromFirestore: vi.fn(async () => []),
    checkIsAdminInFirestore: vi.fn(async () => false)
  };
});

vi.mock('../src/lib/supportService', () => ({
  subscribeToUserSupportTickets: vi.fn(() => () => {}),
  subscribeToAllSupportTickets: vi.fn(() => () => {})
}));

import {
  AppProvider,
  useApp,
  getOnboardingStorageKey,
  shouldAutoStartOnboarding
} from '../src/context/AppContext';
import { OnboardingTutorial } from '../src/components/OnboardingTutorial';

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('La3ib — First-Time Onboarding Tutorial Reliability', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let latestApp: ReturnType<typeof useApp> | null = null;

  const Harness: React.FC<{ onRender?: () => void }> = ({ onRender }) => {
    const app = useApp();
    latestApp = app;
    onRender?.();
    return (
      <div>
        <div data-tutorial="welcome">Welcome Banner</div>
        <div data-testid="auth-status">{app.authStatus}</div>
        <div data-testid="tutorial-open">{String(app.isTutorialOpen)}</div>
        <OnboardingTutorial />
      </div>
    );
  };

  const mountApp = async (onRender?: () => void) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <Harness onRender={onRender} />
        </AppProvider>
      );
    });
    await flushMicrotasks();
  };

  const unmountApp = async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    if (container && container.parentNode) {
      container.parentNode.removeChild(container);
    }
    latestApp = null;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    firebaseMocks.reset();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(async () => {
    await unmountApp();
  });

  it('1. Brand-new email registration opens tutorial automatically once and does not re-trigger on re-renders', async () => {
    await mountApp();
    await act(async () => {
      await firebaseMocks.emitAuthState(null);
    });
    await flushMicrotasks();

    // Guest state: tutorial must NOT open
    expect(latestApp!.authStatus).toBe('unauthenticated');
    expect(latestApp!.isTutorialOpen).toBe(false);

    // Simulate AuthModal open during email registration
    await act(async () => {
      latestApp!.setAuthModalOpen(true);
    });
    await act(async () => {
      await latestApp!.registerWithEmail('brandnew@example.com', 'Sport2026!', 'Faisal Al-Sabah', 'Salmiya');
    });
    await flushMicrotasks();

    // While AuthModal is still open, wait until modal closes
    expect(latestApp!.isTutorialOpen).toBe(false);

    // AuthModal closes upon successful registration
    await act(async () => {
      latestApp!.setAuthModalOpen(false);
    });
    await flushMicrotasks();

    expect(latestApp!.authStatus).toBe('authenticated');
    expect(latestApp!.currentUser.onboardingCompleted).toBe(false);
    expect(latestApp!.isTutorialOpen).toBe(true);
    expect(latestApp!.tutorialStep).toBe(0);
    expect(container.textContent).toContain('Welcome to La3ib!');
    expect(container.textContent).toContain('1 of 6');

    // Advance to step 2 and trigger unrelated React re-renders: tutorial must NOT reset or re-trigger
    await act(async () => {
      latestApp!.setTutorialStep(2);
      latestApp!.setSearchQuery('football');
      latestApp!.setSelectedArea('Salmiya');
    });
    await flushMicrotasks();

    expect(latestApp!.isTutorialOpen).toBe(true);
    expect(latestApp!.tutorialStep).toBe(2);
  });

  it('2. Brand-new Google registration initializes onboardingCompleted: false and opens tutorial automatically', async () => {
    firebaseMocks.setNextGoogleUser({
      uid: 'google_fresh_uid_001',
      email: 'fresh.google@example.com',
      displayName: 'Noura Google',
      photoURL: 'https://lh3.googleusercontent.com/a/noura',
      emailVerified: true
    });

    await mountApp();
    await act(async () => {
      await firebaseMocks.emitAuthState(null);
    });
    await flushMicrotasks();

    await act(async () => {
      latestApp!.setAuthModalOpen(true);
    });
    await act(async () => {
      await latestApp!.loginWithGoogleAuth();
    });
    await act(async () => {
      latestApp!.setAuthModalOpen(false);
    });
    await flushMicrotasks();

    expect(latestApp!.authStatus).toBe('authenticated');
    expect(latestApp!.currentUser.uid).toBe('google_fresh_uid_001');
    expect(latestApp!.currentUser.onboardingCompleted).toBe(false);
    expect(latestApp!.isTutorialOpen).toBe(true);
    expect(container.textContent).toContain('Welcome to La3ib!');
  });

  it('3. Existing account login (completed OR legacy undefined onboardingCompleted) does NOT open tutorial', async () => {
    // Existing user A: explicitly completed
    firebaseMocks.userProfilesStore.set('existing_uid_completed', {
      id: 'existing_uid_completed',
      uid: 'existing_uid_completed',
      name: 'Completed Athlete',
      username: 'completed_kw',
      email: 'completed@example.com',
      avatar: '',
      area: 'Mishref',
      bio: '',
      favoriteSports: ['Football'],
      skills: { Football: 'Advanced' },
      gamesPlayed: 5,
      gamesHosted: 1,
      attendanceRate: 100,
      onboardingCompleted: true,
      onboardingVersion: 1,
      privacy: { showAge: true, showPhone: false, allowDirectInvites: true }
    });

    // Existing user B: legacy account without onboardingCompleted field at all
    firebaseMocks.userProfilesStore.set('existing_uid_legacy', {
      id: 'existing_uid_legacy',
      uid: 'existing_uid_legacy',
      name: 'Legacy Athlete',
      username: 'legacy_kw',
      email: 'legacy@example.com',
      avatar: '',
      area: 'Salmiya',
      bio: '',
      favoriteSports: ['Padel'],
      skills: { Padel: 'Intermediate' },
      gamesPlayed: 12,
      gamesHosted: 4,
      attendanceRate: 98,
      privacy: { showAge: true, showPhone: false, allowDirectInvites: true }
    });

    await mountApp();
    await act(async () => {
      await firebaseMocks.emitAuthState(null);
    });

    // Login completed user
    await act(async () => {
      await latestApp!.loginWithEmail('completed@example.com', 'Password123');
    });
    await flushMicrotasks();
    expect(latestApp!.authStatus).toBe('authenticated');
    expect(latestApp!.isTutorialOpen).toBe(false);

    // Sign out and login legacy existing user (onboardingCompleted === undefined)
    await act(async () => {
      await latestApp!.logout();
    });
    await flushMicrotasks();

    await act(async () => {
      await latestApp!.loginWithEmail('legacy@example.com', 'Password123');
    });
    await flushMicrotasks();
    expect(latestApp!.authStatus).toBe('authenticated');
    expect(latestApp!.currentUser.onboardingCompleted).toBeUndefined();
    expect(latestApp!.isTutorialOpen).toBe(false);
  });

  it('4. Refresh after completing tutorial keeps tutorial closed and persists to Firestore + localStorage', async () => {
    await mountApp();
    await act(async () => {
      await firebaseMocks.emitAuthState(null);
    });

    await act(async () => {
      await latestApp!.registerWithEmail('complete.user@example.com', 'Sport2026!', 'Hamad Complete', 'Mishref');
    });
    await flushMicrotasks();

    const uid = latestApp!.currentUser.uid!;
    expect(latestApp!.isTutorialOpen).toBe(true);

    // Complete the tutorial
    await act(async () => {
      await latestApp!.completeTutorial();
    });
    await flushMicrotasks();

    expect(latestApp!.isTutorialOpen).toBe(false);
    expect(latestApp!.currentUser.onboardingCompleted).toBe(true);
    expect(localStorage.getItem(getOnboardingStorageKey(uid))).toBe('true');
    expect(firebaseMocks.updateUserProfileInFirestore).toHaveBeenCalledWith(uid, {
      onboardingCompleted: true,
      onboardingVersion: 1
    });
    expect(firebaseMocks.userProfilesStore.get(uid)?.onboardingCompleted).toBe(true);

    // Simulate page refresh: unmount and remount AppProvider, emit existing authenticated user
    await unmountApp();
    await mountApp();
    await act(async () => {
      await firebaseMocks.emitAuthState({
        uid,
        email: 'complete.user@example.com',
        displayName: 'Hamad Complete',
        emailVerified: true
      });
    });
    await flushMicrotasks();

    expect(latestApp!.authStatus).toBe('authenticated');
    expect(latestApp!.isTutorialOpen).toBe(false);

    // Also verify staying closed on another device (localStorage cleared, Firestore has onboardingCompleted: true)
    localStorage.clear();
    await unmountApp();
    await mountApp();
    await act(async () => {
      await firebaseMocks.emitAuthState({
        uid,
        email: 'complete.user@example.com',
        displayName: 'Hamad Complete',
        emailVerified: true
      });
    });
    await flushMicrotasks();

    expect(latestApp!.isTutorialOpen).toBe(false);
    expect(localStorage.getItem(getOnboardingStorageKey(uid))).toBe('true');
  });

  it('5. Skipping tutorial persists completion to Firestore + localStorage and stays closed on subsequent visits', async () => {
    await mountApp();
    await act(async () => {
      await firebaseMocks.emitAuthState(null);
    });

    await act(async () => {
      await latestApp!.registerWithEmail('skip.user@example.com', 'Sport2026!', 'Yousef Skip', 'Hawalli');
    });
    await flushMicrotasks();

    const uid = latestApp!.currentUser.uid!;
    expect(latestApp!.isTutorialOpen).toBe(true);

    // Skip tutorial
    await act(async () => {
      await latestApp!.skipTutorial();
    });
    await flushMicrotasks();

    expect(latestApp!.isTutorialOpen).toBe(false);
    expect(latestApp!.currentUser.onboardingCompleted).toBe(true);
    expect(localStorage.getItem(getOnboardingStorageKey(uid))).toBe('true');
    expect(firebaseMocks.updateUserProfileInFirestore).toHaveBeenCalledWith(uid, {
      onboardingCompleted: true,
      onboardingVersion: 1
    });

    // Subsequent visit after full remount
    await unmountApp();
    await mountApp();
    await act(async () => {
      await firebaseMocks.emitAuthState({
        uid,
        email: 'skip.user@example.com',
        displayName: 'Yousef Skip',
        emailVerified: true
      });
    });
    await flushMicrotasks();

    expect(latestApp!.authStatus).toBe('authenticated');
    expect(latestApp!.isTutorialOpen).toBe(false);
  });

  it('6. Authentication and Firestore profile loading delay still opens tutorial once profile is ready', async () => {
    const deferredProfile = firebaseMocks.createDeferred();

    await mountApp();

    // Phase 1: Auth is still loading -> tutorial MUST NOT open yet
    expect(latestApp!.authStatus).toBe('loading');
    expect(latestApp!.isTutorialOpen).toBe(false);

    // Phase 2: Firebase auth emits newly registered user, but Firestore profile fetch is still delayed
    const emitPromise = act(async () => {
      void firebaseMocks.emitAuthState({
        uid: 'delayed_new_uid',
        email: 'delayed@example.com',
        displayName: 'Delayed Athlete',
        emailVerified: true
      });
      await Promise.resolve();
    });
    await emitPromise;
    await flushMicrotasks();

    expect(latestApp!.firebaseUser?.uid).toBe('delayed_new_uid');
    expect(latestApp!.isTutorialOpen).toBe(false);

    // Phase 3: Firestore profile finishes loading with onboardingCompleted: false
    await act(async () => {
      deferredProfile.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(latestApp!.authStatus).toBe('authenticated');
    expect(latestApp!.currentUser.uid).toBe('delayed_new_uid');
    expect(latestApp!.currentUser.onboardingCompleted).toBe(false);
    expect(latestApp!.isTutorialOpen).toBe(true);
    expect(container.textContent).toContain('Welcome to La3ib!');
  });

  it('7. Sign out and sign into another account isolates onboarding state cleanly by UID', async () => {
    await mountApp();
    await act(async () => {
      await firebaseMocks.emitAuthState(null);
    });

    // Account A registers and completes tutorial
    await act(async () => {
      await latestApp!.registerWithEmail('account.a@example.com', 'Sport2026!', 'Athlete A', 'Salmiya');
    });
    await flushMicrotasks();

    const uidA = latestApp!.currentUser.uid!;
    expect(latestApp!.isTutorialOpen).toBe(true);

    await act(async () => {
      await latestApp!.completeTutorial();
    });
    await flushMicrotasks();
    expect(latestApp!.isTutorialOpen).toBe(false);
    expect(localStorage.getItem(getOnboardingStorageKey(uidA))).toBe('true');

    // Sign out Account A
    await act(async () => {
      await latestApp!.logout();
    });
    await flushMicrotasks();
    expect(latestApp!.authStatus).toBe('unauthenticated');
    expect(latestApp!.isTutorialOpen).toBe(false);

    // Sign in brand-new Account B -> tutorial MUST open for B despite A completing it
    firebaseMocks.setNextGoogleUser({
      uid: 'account_b_google_uid',
      email: 'account.b@example.com',
      displayName: 'Athlete B',
      emailVerified: true
    });
    await act(async () => {
      await latestApp!.loginWithGoogleAuth();
    });
    await flushMicrotasks();

    expect(latestApp!.currentUser.uid).toBe('account_b_google_uid');
    expect(localStorage.getItem(getOnboardingStorageKey('account_b_google_uid'))).toBeNull();
    expect(latestApp!.isTutorialOpen).toBe(true);

    // Sign out Account B without completing -> sign back into Account A -> tutorial stays CLOSED for A
    await act(async () => {
      await latestApp!.logout();
    });
    await flushMicrotasks();
    expect(latestApp!.isTutorialOpen).toBe(false);

    await act(async () => {
      await latestApp!.loginWithEmail('account.a@example.com', 'Sport2026!');
    });
    await flushMicrotasks();

    expect(latestApp!.currentUser.uid).toBe(uidA);
    expect(latestApp!.isTutorialOpen).toBe(false);
  });

  it('8. Preserves Settings -> Replay Tutorial for completed returning users without re-triggering automatically', async () => {
    const uid = 'replay_user_uid';
    firebaseMocks.userProfilesStore.set(uid, {
      id: uid,
      uid,
      name: 'Replay Athlete',
      username: 'replay_kw',
      email: 'replay@example.com',
      avatar: '',
      area: 'Salmiya',
      bio: '',
      favoriteSports: ['Football'],
      skills: { Football: 'Intermediate' },
      gamesPlayed: 2,
      gamesHosted: 0,
      attendanceRate: 100,
      onboardingCompleted: true,
      onboardingVersion: 1,
      privacy: { showAge: true, showPhone: false, allowDirectInvites: true }
    });
    localStorage.setItem(getOnboardingStorageKey(uid), 'true');

    await mountApp();
    await act(async () => {
      await firebaseMocks.emitAuthState({
        uid,
        email: 'replay@example.com',
        displayName: 'Replay Athlete',
        emailVerified: true
      });
    });
    await flushMicrotasks();

    expect(latestApp!.isTutorialOpen).toBe(false);

    // Trigger Settings -> Replay Tutorial
    await act(async () => {
      latestApp!.setActiveTab('home');
      latestApp!.startTutorial();
    });
    await flushMicrotasks();

    expect(latestApp!.isTutorialOpen).toBe(true);
    expect(latestApp!.tutorialStep).toBe(0);
    expect(container.textContent).toContain('Welcome to La3ib!');

    // Close replayed tutorial -> stays closed
    await act(async () => {
      await latestApp!.completeTutorial();
    });
    await flushMicrotasks();

    expect(latestApp!.isTutorialOpen).toBe(false);
  });

  it('9. Pure eligibility guard blocks guests, loading, recovery, banned, and already-evaluated sessions', () => {
    const baseUser: UserProfile = {
      id: 'u1',
      uid: 'u1',
      name: 'Test',
      username: 'test_u1',
      avatar: '',
      area: 'Salmiya',
      bio: '',
      favoriteSports: ['Football'],
      skills: {},
      gamesPlayed: 0,
      gamesHosted: 0,
      attendanceRate: 100,
      onboardingCompleted: false,
      privacy: { showAge: true, showPhone: false, allowDirectInvites: true }
    };

    const baseArgs = {
      authStatus: 'authenticated' as const,
      firebaseUid: 'u1',
      loadedProfileUid: 'u1',
      currentUser: baseUser,
      needsProfileRecovery: false,
      isAccountBanned: false,
      authModalOpen: false,
      evaluatedUid: null,
      completedLocally: false
    };

    expect(shouldAutoStartOnboarding(baseArgs)).toBe(true);
    expect(shouldAutoStartOnboarding({ ...baseArgs, authStatus: 'unauthenticated' })).toBe(false);
    expect(shouldAutoStartOnboarding({ ...baseArgs, authStatus: 'loading' })).toBe(false);
    expect(shouldAutoStartOnboarding({ ...baseArgs, authStatus: 'demo' })).toBe(false);
    expect(shouldAutoStartOnboarding({ ...baseArgs, loadedProfileUid: null })).toBe(false);
    expect(shouldAutoStartOnboarding({ ...baseArgs, needsProfileRecovery: true })).toBe(false);
    expect(shouldAutoStartOnboarding({ ...baseArgs, isAccountBanned: true })).toBe(false);
    expect(shouldAutoStartOnboarding({ ...baseArgs, authModalOpen: true })).toBe(false);
    expect(shouldAutoStartOnboarding({ ...baseArgs, evaluatedUid: 'u1' })).toBe(false);
    expect(shouldAutoStartOnboarding({ ...baseArgs, completedLocally: true })).toBe(false);
    expect(
      shouldAutoStartOnboarding({ ...baseArgs, currentUser: { ...baseUser, onboardingCompleted: true } })
    ).toBe(false);
    expect(
      shouldAutoStartOnboarding({ ...baseArgs, currentUser: { ...baseUser, onboardingCompleted: undefined } })
    ).toBe(false);
  });
});
