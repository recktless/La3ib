import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockStore, mockLogs, mockAuthState } = vi.hoisted(() => ({
  mockStore: new Map<string, Record<string, any>>(),
  mockLogs: [] as Record<string, any>[],
  mockAuthState: { currentUser: null as any }
}));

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
  updateProfile: vi.fn(),
  deleteUser: vi.fn(),
  EmailAuthProvider: { credential: vi.fn() },
  reauthenticateWithCredential: vi.fn(),
  reauthenticateWithPopup: vi.fn(),
  sendEmailVerification: vi.fn(),
  verifyPasswordResetCode: vi.fn(),
  confirmPasswordReset: vi.fn()
}));

vi.mock('firebase/storage', () => ({
  getStorage: vi.fn(() => ({ _mockStorage: true })),
  ref: vi.fn(),
  uploadBytes: vi.fn(),
  getDownloadURL: vi.fn(),
  deleteObject: vi.fn()
}));

vi.mock('firebase/firestore', () => ({
  getFirestore: vi.fn(() => ({ _mockDb: true })),
  initializeFirestore: vi.fn(() => ({ _mockDb: true })),
  collection: vi.fn((_db: any, ...segments: string[]) => ({
    path: segments.join('/')
  })),
  collectionGroup: vi.fn(),
  doc: vi.fn((parent: any, ...segments: string[]) => {
    if (segments.length === 0 && parent && typeof parent.path === 'string') {
      const autoId = `auto_${mockLogs.length + 1}`;
      return {
        path: `${parent.path}/${autoId}`,
        id: autoId
      };
    }
    return {
      path: segments.join('/'),
      id: segments[segments.length - 1]
    };
  }),
  getDoc: vi.fn(async (refObj: any) => {
    const val = mockStore.get(refObj.path);
    return {
      exists: () => val !== undefined,
      id: refObj.id,
      data: () => (val ? { ...val } : undefined)
    };
  }),
  getDocFromServer: vi.fn(async (refObj: any) => {
    const val = mockStore.get(refObj.path);
    return {
      exists: () => val !== undefined,
      id: refObj.id,
      data: () => (val ? { ...val } : undefined)
    };
  }),
  getDocs: vi.fn(async (qRef: any) => {
    const prefix = `${qRef.path}/`;
    const docs = Array.from(mockStore.entries())
      .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
      .map(([key, val]) => ({
        id: key.slice(prefix.length),
        data: () => ({ ...val })
      }));
    return {
      docs,
      empty: docs.length === 0,
      forEach: (cb: (docSnap: any) => void) => docs.forEach(cb)
    };
  }),
  setDoc: vi.fn(async (refObj: any, data: any) => {
    if (refObj.path.startsWith('moderationLogs/')) {
      mockLogs.push({ id: refObj.id, ...data });
    }
    mockStore.set(refObj.path, { ...data });
  }),
  updateDoc: vi.fn(),
  deleteDoc: vi.fn(async (refObj: any) => {
    mockStore.delete(refObj.path);
  }),
  addDoc: vi.fn(async (colRef: any, data: any) => {
    if (colRef.path === 'moderationLogs') {
      mockLogs.push({ ...data });
    }
    const id = `log_${mockLogs.length}`;
    mockStore.set(`${colRef.path}/${id}`, { ...data });
    return { id };
  }),
  onSnapshot: vi.fn(),
  query: vi.fn((colRef: any) => colRef),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  serverTimestamp: vi.fn(() => 'SERVER_TIMESTAMP'),
  Timestamp: {
    fromDate: (d: Date) => d,
    now: () => new Date()
  },
  arrayUnion: vi.fn(),
  arrayRemove: vi.fn(),
  increment: vi.fn(),
  deleteField: vi.fn(),
  writeBatch: vi.fn(),
  runTransaction: vi.fn(async (_db: any, updateFn: (tx: any) => Promise<any>) => {
    const stagedWrites: Array<() => void> = [];
    const tx = {
      get: async (refObj: any) => {
        const val = mockStore.get(refObj.path);
        return {
          exists: () => val !== undefined,
          id: refObj.id,
          data: () => (val ? { ...val } : undefined)
        };
      },
      set: (refObj: any, data: any) => {
        stagedWrites.push(() => mockStore.set(refObj.path, { ...data }));
      },
      update: (refObj: any, data: any) => {
        stagedWrites.push(() => {
          const prev = mockStore.get(refObj.path) || {};
          mockStore.set(refObj.path, { ...prev, ...data });
        });
      },
      delete: (refObj: any) => {
        stagedWrites.push(() => mockStore.delete(refObj.path));
      }
    };
    const result = await updateFn(tx);
    for (const apply of stagedWrites) {
      apply();
    }
    return result;
  })
}));

import {
  _setTestAuthInstance,
  _setTestDbInstance,
  awardUserBadgeInFirestore,
  revokeUserBadgeInFirestore,
  fetchUserBadgesFromFirestore
} from '../src/lib/firebase';
import { BUG_TESTER_BADGE_ID, BUG_TESTER_ICON_PATH } from '../src/config/badges';

describe('Profile Badges Service Layer (Atomic Transaction & Audit History)', () => {
  const adminUid = 'admin-uid-verified';
  const targetUid = 'player-uid-target';

  beforeEach(() => {
    mockStore.clear();
    mockLogs.length = 0;
    _setTestDbInstance({ _mockDb: true } as any);

    mockStore.set(`admins/${adminUid}`, {
      uid: adminUid,
      active: true,
      role: 'admin'
    });
    mockStore.set(`users/${targetUid}`, {
      id: targetUid,
      uid: targetUid,
      name: 'Nasser',
      username: 'nasser_kw'
    });
    mockAuthState.currentUser = {
      uid: adminUid,
      email: 'admin@la3ibkw.com',
      emailVerified: true,
      displayName: 'Khalid Admin'
    };
    _setTestAuthInstance(mockAuthState as any);
  });

  it('awards Bug Tester atomically, prevents duplicates, persists across fetch, and logs audit trail', async () => {
    const awarded = await awardUserBadgeInFirestore(
      {
        targetUserId: targetUid,
        badgeId: BUG_TESTER_BADGE_ID,
        reason: 'Confirmed reproducible timezone bug report'
      },
      'Khalid Admin'
    );

    expect(awarded.badgeId).toBe(BUG_TESTER_BADGE_ID);
    expect(awarded.iconUrl).toBe(BUG_TESTER_ICON_PATH);
    expect(awarded.awardedByUid).toBe(adminUid);
    expect(awarded.reason).toBe('Confirmed reproducible timezone bug report');

    const storedDoc = mockStore.get(`users/${targetUid}/badges/${BUG_TESTER_BADGE_ID}`);
    expect(storedDoc).toBeDefined();
    expect(storedDoc?.awardedByUid).toBe(adminUid);

    const fetched = await fetchUserBadgesFromFirestore(targetUid);
    expect(fetched).toHaveLength(1);
    expect(fetched[0].badgeId).toBe(BUG_TESTER_BADGE_ID);
    expect(fetched[0].iconUrl).toBe(BUG_TESTER_ICON_PATH);

    expect(mockLogs).toHaveLength(1);
    expect(mockLogs[0].action).toBe('award_badge');
    expect(mockLogs[0].targetId).toBe(targetUid);

    await expect(
      awardUserBadgeInFirestore({
        targetUserId: targetUid,
        badgeId: BUG_TESTER_BADGE_ID,
        reason: 'Second attempt'
      })
    ).rejects.toThrow(/Duplicate award blocked/i);

    expect(mockLogs).toHaveLength(1);
  });

  it('revokes an awarded badge atomically, removes it from user fetch, and writes revoke_badge audit log', async () => {
    await awardUserBadgeInFirestore({
      targetUserId: targetUid,
      badgeId: BUG_TESTER_BADGE_ID,
      reason: 'Initial award'
    });

    await revokeUserBadgeInFirestore({
      targetUserId: targetUid,
      badgeId: BUG_TESTER_BADGE_ID,
      reason: 'Awarded to wrong account'
    });

    expect(mockStore.get(`users/${targetUid}/badges/${BUG_TESTER_BADGE_ID}`)).toBeUndefined();
    const afterRevoke = await fetchUserBadgesFromFirestore(targetUid);
    expect(afterRevoke).toHaveLength(0);

    expect(mockLogs).toHaveLength(2);
    expect(mockLogs[1].action).toBe('revoke_badge');
    expect(mockLogs[1].targetId).toBe(targetUid);
    expect(mockLogs[1].reason).toBe('Awarded to wrong account');
  });

  it('blocks non-admin and unverified-email accounts from awarding or revoking badges', async () => {
    mockAuthState.currentUser = {
      uid: 'ordinary-user-uid',
      email: 'ordinary@example.com',
      emailVerified: true
    };
    _setTestAuthInstance(mockAuthState as any);

    await expect(
      awardUserBadgeInFirestore({
        targetUserId: targetUid,
        badgeId: BUG_TESTER_BADGE_ID
      })
    ).rejects.toThrow(/Unauthorized/i);

    mockAuthState.currentUser = {
      uid: adminUid,
      email: 'admin@la3ibkw.com',
      emailVerified: false
    };
    _setTestAuthInstance(mockAuthState as any);

    await expect(
      revokeUserBadgeInFirestore({
        targetUserId: targetUid,
        badgeId: BUG_TESTER_BADGE_ID
      })
    ).rejects.toThrow(/Unauthorized/i);

    expect(mockLogs).toHaveLength(0);
  });
});
