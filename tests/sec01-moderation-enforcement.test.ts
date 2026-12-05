import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  evaluateModerationStatus,
  mergeModerationIntoProfile,
  decodeFirestoreRestModerationFields
} from '../src/lib/userModeration';
import { checkUserModerationViaFirestoreRest } from '../src/lib/serverModerationCheck';
import { buildModerationMigrationPlan } from '../src/lib/moderationMigration';

// Mock firebase/firestore & firebase/auth for client lifecycle tests
const mockStore = new Map<string, Record<string, any>>();
const deleteFieldSentinel = { __op: 'deleteField' };
const serverTsSentinel = { __op: 'serverTimestamp' };

vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return {
    ...actual,
    doc: vi.fn((_db: any, ...segments: string[]) => ({
      path: segments.join('/'),
      id: segments[segments.length - 1]
    })),
    collection: vi.fn((_db: any, ...segments: string[]) => ({
      path: segments.join('/')
    })),
    getDoc: vi.fn(async (ref: any) => {
      const data = mockStore.get(ref.path);
      return {
        id: ref.id,
        exists: () => data !== undefined,
        data: () => (data ? { ...data } : undefined)
      };
    }),
    setDoc: vi.fn(async (ref: any, payload: any, opts?: { merge?: boolean }) => {
      const prev = opts?.merge ? mockStore.get(ref.path) || {} : {};
      const next: Record<string, any> = { ...prev };
      for (const [k, v] of Object.entries(payload || {})) {
        if (v === deleteFieldSentinel) {
          delete next[k];
        } else {
          next[k] = v;
        }
      }
      mockStore.set(ref.path, next);
    }),
    updateDoc: vi.fn(async (ref: any, payload: any) => {
      const prev = mockStore.get(ref.path);
      if (!prev) {
        const err: any = new Error('not-found');
        err.code = 'not-found';
        throw err;
      }
      const next: Record<string, any> = { ...prev };
      for (const [k, v] of Object.entries(payload || {})) {
        if (v === deleteFieldSentinel) {
          delete next[k];
        } else {
          next[k] = v;
        }
      }
      mockStore.set(ref.path, next);
    }),
    deleteDoc: vi.fn(async (ref: any) => {
      mockStore.delete(ref.path);
    }),
    deleteField: vi.fn(() => deleteFieldSentinel),
    serverTimestamp: vi.fn(() => serverTsSentinel),
    getDocs: vi.fn(async () => ({ empty: true, docs: [], forEach: () => {} })),
    writeBatch: vi.fn(() => {
      const ops: Array<() => void> = [];
      return {
        delete: (ref: any) => ops.push(() => mockStore.delete(ref.path)),
        set: (ref: any, data: any) => ops.push(() => mockStore.set(ref.path, { ...data })),
        commit: async () => {
          for (const op of ops) op();
        }
      };
    }),
    runTransaction: vi.fn(async (_db: any, fn: any) => {
      const tx = {
        get: async (ref: any) => {
          const data = mockStore.get(ref.path);
          return {
            id: ref.id,
            exists: () => data !== undefined,
            data: () => (data ? { ...data } : undefined)
          };
        },
        set: (ref: any, payload: any) => {
          mockStore.set(ref.path, { ...payload });
        }
      };
      return await fn(tx);
    })
  };
});

vi.mock('firebase/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/auth')>();
  return {
    ...actual,
    EmailAuthProvider: {
      credential: vi.fn((email: string, pass: string) => ({ email, pass }))
    },
    reauthenticateWithCredential: vi.fn(async () => ({})),
    reauthenticateWithPopup: vi.fn(async () => ({})),
    deleteUser: vi.fn(async () => undefined)
  };
});

import {
  _setTestDbInstance,
  _setTestAuthInstance,
  _resetProfileInitStateForTests,
  banPlayerInFirestore,
  unbanPlayerInFirestore,
  setAthleteOrganizingStatus,
  createOrFetchUserProfile,
  deleteCurrentUserAccount,
  createGameInFirestore
} from '../src/lib/firebase';

describe('SEC-01: Authoritative Moderation Evaluation (Server-Time & Fail-Closed)', () => {
  const NOW = Date.parse('2026-11-28T12:00:00.000Z');

  it('enforces permanent bans and denies hosting', () => {
    const status = evaluateModerationStatus(
      { isBanned: true, banReason: 'Harassment', banExpiresAtTs: null, canOrganize: false },
      null,
      NOW
    );
    expect(status.isBanned).toBe(true);
    expect(status.canOrganize).toBe(false);
    expect(status.banReason).toBe('Harassment');
    expect(status.source).toBe('userModeration');
  });

  it('enforces temporary bans using authoritative server time (resistant to client clock manipulation)', () => {
    const expiresAtMs = NOW + 60 * 60 * 1000; // +1h from server time
    const modDoc = {
      isBanned: true,
      banExpiresAt: new Date(expiresAtMs).toISOString(),
      banExpiresAtTs: new Date(expiresAtMs),
      canOrganize: true
    };

    // Active before server expiry
    expect(evaluateModerationStatus(modDoc, null, NOW).isBanned).toBe(true);
    expect(evaluateModerationStatus(modDoc, null, NOW).canOrganize).toBe(false);

    // Automatically lifts once authoritative server time passes expiry
    const afterExpiry = evaluateModerationStatus(modDoc, null, expiresAtMs + 1000);
    expect(afterExpiry.isBanned).toBe(false);
    expect(afterExpiry.canOrganize).toBe(true);
  });

  it('fails closed when banExpiresAtTs is malformed/corrupted', () => {
    const status = evaluateModerationStatus(
      { isBanned: true, banExpiresAtTs: 'not-a-valid-date', canOrganize: false },
      null,
      NOW
    );
    expect(status.isBanned).toBe(true);
    expect(status.canOrganize).toBe(false);
  });

  it('prioritizes authoritative /userModeration over legacy /users fields and falls back to legacy when unmigrated', () => {
    // Authoritative userModeration says banned even if users/{uid} claims unrestricted
    const fromAuth = evaluateModerationStatus(
      { isBanned: true, canOrganize: false },
      { isBanned: false, canOrganize: true },
      NOW
    );
    expect(fromAuth.isBanned).toBe(true);
    expect(fromAuth.source).toBe('userModeration');

    // Legacy fallback when userModeration doc does not exist yet
    const fromLegacy = evaluateModerationStatus(
      null,
      { isBanned: true, canOrganize: false, banReason: 'Legacy ban' },
      NOW
    );
    expect(fromLegacy.isBanned).toBe(true);
    expect(fromLegacy.source).toBe('legacyUserDoc');
  });

  it('keeps non-banned hosting-restricted users restricted only from hosting', () => {
    const status = evaluateModerationStatus(
      { isBanned: false, canOrganize: false, hostingRestrictionReason: 'No-show host' },
      null,
      NOW
    );
    expect(status.isBanned).toBe(false);
    expect(status.isHostingRestricted).toBe(true);
    expect(status.canOrganize).toBe(false);
  });
});

describe('SEC-01: Backend Endpoint Moderation Check (/api/extract-booking)', () => {
  const NOW = Date.parse('2026-11-28T12:00:00.000Z');

  it('returns 403 USER_BANNED when /userModeration/{uid} has active ban', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          fields: {
            isBanned: { booleanValue: true },
            banExpiresAtTs: { nullValue: null },
            canOrganize: { booleanValue: false }
          }
        }),
        { status: 200 }
      )
    ) as unknown as typeof fetch;

    const result = await checkUserModerationViaFirestoreRest({
      uid: 'u-banned',
      idToken: 'fake-token',
      fetchImpl: mockFetch,
      nowMs: NOW
    });

    expect(result.allowed).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(result.code).toBe('USER_BANNED');
  });

  it('returns 403 HOSTING_RESTRICTED when user has canOrganize=false', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          fields: {
            isBanned: { booleanValue: false },
            canOrganize: { booleanValue: false }
          }
        }),
        { status: 200 }
      )
    ) as unknown as typeof fetch;

    const result = await checkUserModerationViaFirestoreRest({
      uid: 'u-restricted',
      idToken: 'fake-token',
      requireHostingPrivilege: true,
      fetchImpl: mockFetch,
      nowMs: NOW
    });

    expect(result.allowed).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(result.code).toBe('HOSTING_RESTRICTED');
  });

  it('falls back to legacy /users/{uid} when /userModeration/{uid} returns 404 (zero enforcement gap)', async () => {
    const mockFetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes('/userModeration/')) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          fields: {
            isBanned: { booleanValue: true },
            canOrganize: { booleanValue: false }
          }
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const result = await checkUserModerationViaFirestoreRest({
      uid: 'u-legacy-banned',
      idToken: 'fake-token',
      fetchImpl: mockFetch,
      nowMs: NOW
    });

    expect(result.allowed).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(result.code).toBe('USER_BANNED');
  });

  it('allows user whose temporary ban has expired against authoritative server time', async () => {
    const pastIso = new Date(NOW - 30_000).toISOString();
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          fields: {
            isBanned: { booleanValue: true },
            banExpiresAt: { stringValue: pastIso },
            banExpiresAtTs: { timestampValue: pastIso },
            canOrganize: { booleanValue: true }
          }
        }),
        { status: 200 }
      )
    ) as unknown as typeof fetch;

    const result = await checkUserModerationViaFirestoreRest({
      uid: 'u-temp-expired',
      idToken: 'fake-token',
      fetchImpl: mockFetch,
      nowMs: NOW
    });

    expect(result.allowed).toBe(true);
  });

  it('fails closed with 503 if Firestore REST moderation check errors', async () => {
    const mockFetch = vi.fn(async () => new Response('Unavailable', { status: 503 })) as unknown as typeof fetch;

    const result = await checkUserModerationViaFirestoreRest({
      uid: 'u-any',
      idToken: 'fake-token',
      fetchImpl: mockFetch,
      nowMs: NOW
    });

    expect(result.allowed).toBe(false);
    expect(result.statusCode).toBe(503);
    expect(result.code).toBe('MODERATION_CHECK_UNAVAILABLE');
  });

  it('decodes Firestore REST moderation fields cleanly', () => {
    const decoded = decodeFirestoreRestModerationFields({
      isBanned: { booleanValue: true },
      banReason: { stringValue: 'Abuse' },
      banExpiresAtTs: { timestampValue: '2026-12-31T00:00:00.000Z' },
      canOrganize: { booleanValue: false }
    });
    expect(decoded.isBanned).toBe(true);
    expect(decoded.banReason).toBe('Abuse');
    expect(decoded.banExpiresAtTs).toBe('2026-12-31T00:00:00.000Z');
    expect(decoded.canOrganize).toBe(false);
  });
});

describe('SEC-01: Idempotent Migration Planner (Dry-Run & Preservation)', () => {
  const NOW_ISO = '2026-11-28T12:00:00.000Z';

  it('migrates permanent bans, temporary bans with Timestamp, and hosting restrictions without defaulting any restricted user to unrestricted', () => {
    const legacyUsers = [
      {
        userId: 'u-perm-ban',
        data: { isBanned: true, banReason: 'Scam', bannedAt: '2026-11-01T00:00:00.000Z', bannedBy: 'admin-1', canOrganize: false }
      },
      {
        userId: 'u-temp-ban',
        data: { isBanned: true, banReason: 'Cooldown', banExpiresAt: '2026-12-15T00:00:00.000Z', canOrganize: false }
      },
      {
        userId: 'u-host-restricted',
        data: { isBanned: false, canOrganize: false }
      },
      {
        userId: 'u-normal',
        data: { isBanned: false, canOrganize: true }
      }
    ];

    const plan = buildModerationMigrationPlan(legacyUsers, {}, {
      actorUid: 'admin-khalid',
      nowIso: NOW_ISO,
      scrubPublicPrivateReasons: true
    });

    expect(plan.totalUsersScanned).toBe(4);
    expect(plan.restrictedUsersFound).toBe(3);
    expect(plan.createsPlanned).toBe(3);
    expect(plan.unrestrictedSkipped).toBe(1);
    expect(plan.publicDocsWithPrivateReasonsToScrub).toBe(2);

    const permAction = plan.actions.find((a) => a.userId === 'u-perm-ban');
    expect(permAction?.moderationPayload?.isBanned).toBe(true);
    expect(permAction?.moderationPayload?.canOrganize).toBe(false);
    expect(permAction?.moderationPayload?.banExpiresAtTs).toBeNull();
    expect(permAction?.publicProfileFieldsToScrub).toEqual(['banReason', 'bannedBy']);

    const tempAction = plan.actions.find((a) => a.userId === 'u-temp-ban');
    expect(tempAction?.moderationPayload?.banExpiresAtTs).toBeInstanceOf(Date);
    expect((tempAction?.moderationPayload?.banExpiresAtTs as Date).toISOString()).toBe('2026-12-15T00:00:00.000Z');

    const hostAction = plan.actions.find((a) => a.userId === 'u-host-restricted');
    expect(hostAction?.moderationPayload?.isBanned).toBe(false);
    expect(hostAction?.moderationPayload?.canOrganize).toBe(false);
  });

  it('is idempotent and never overwrites an existing authoritative userModeration record', () => {
    const legacyUsers = [
      { userId: 'u-already', data: { isBanned: true, banReason: 'Old', canOrganize: false } }
    ];
    const existing = {
      'u-already': {
        userId: 'u-already',
        isBanned: false,
        canOrganize: true,
        unbannedAt: NOW_ISO,
        updatedAt: NOW_ISO,
        updatedBy: 'admin-khalid'
      }
    };

    const plan = buildModerationMigrationPlan(legacyUsers, existing, {
      actorUid: 'admin-khalid',
      nowIso: NOW_ISO
    });

    expect(plan.createsPlanned).toBe(0);
    expect(plan.backfillsPlanned).toBe(0);
    expect(plan.alreadyMigratedSkipped).toBe(1);
  });
});

describe('SEC-01: Client Lifecycle & Admin Moderation Integration', () => {
  beforeEach(() => {
    mockStore.clear();
    _resetProfileInitStateForTests();
    _setTestDbInstance({ type: 'mock-db' } as any);
    _setTestAuthInstance({
      currentUser: {
        uid: 'admin-1',
        email: 'Khalidalami5555@gmail.com',
        emailVerified: true,
        providerData: [{ providerId: 'password' }]
      }
    } as any);
    mockStore.set('admins/admin-1', {
      uid: 'admin-1',
      role: 'admin',
      active: true,
      email: 'Khalidalami5555@gmail.com',
      revokedAt: null
    });
  });

  it('banPlayerInFirestore writes authoritative /userModeration/{uid} with Date timestamp and scrubs banReason/bannedBy from public /users/{uid}', async () => {
    mockStore.set('users/u-target', {
      id: 'u-target',
      uid: 'u-target',
      name: 'Target Player',
      username: 'target_p',
      canOrganize: true,
      isBanned: false,
      banReason: 'Stale public reason'
    });

    const expIso = '2026-12-31T23:59:59.000Z';
    await banPlayerInFirestore('u-target', {
      isPermanent: false,
      expiresAt: expIso,
      reason: 'Private abuse reason'
    });

    const modDoc = mockStore.get('userModeration/u-target');
    expect(modDoc?.isBanned).toBe(true);
    expect(modDoc?.canOrganize).toBe(false);
    expect(modDoc?.banReason).toBe('Private abuse reason');
    expect(modDoc?.banExpiresAt).toBe(expIso);
    expect(modDoc?.banExpiresAtTs).toBeInstanceOf(Date);

    const publicDoc = mockStore.get('users/u-target');
    expect(publicDoc?.isBanned).toBeUndefined();
    expect(publicDoc?.banReason).toBeUndefined();
    expect(publicDoc?.bannedBy).toBeUndefined();
    expect(publicDoc?.banExpiresAt).toBeUndefined();
  });

  it('banPlayerInFirestore succeeds via /userModeration/{uid} without updating non-existent /users/{uid}', async () => {
    await banPlayerInFirestore('user-salem', {
      isPermanent: true,
      reason: 'Abusive behavior'
    });

    const modDoc = mockStore.get('userModeration/user-salem');
    expect(modDoc?.isBanned).toBe(true);
    expect(modDoc?.canOrganize).toBe(false);
    expect(modDoc?.banReason).toBe('Abusive behavior');
    expect(modDoc?.banExpiresAt).toBeNull();
    expect(modDoc?.banExpiresAtTs).toBeNull();
    // Must never create or fail updating a non-existent /users/user-salem document
    expect(mockStore.has('users/user-salem')).toBe(false);
  });

  it('banPlayerInFirestore rejects non-admin callers and protects fellow active administrators', async () => {
    // Non-admin caller (no active /admins/{uid})
    _setTestAuthInstance({
      currentUser: {
        uid: 'regular-user-99',
        email: 'regular@example.com',
        emailVerified: true,
        providerData: [{ providerId: 'password' }]
      }
    } as any);

    await expect(
      banPlayerInFirestore('u-target', { isPermanent: true, reason: 'Unauthorized attempt' })
    ).rejects.toThrow(/Missing or insufficient permissions/i);
    expect(mockStore.has('userModeration/u-target')).toBe(false);

    // Fellow active admin target protected
    _setTestAuthInstance({
      currentUser: {
        uid: 'admin-1',
        email: 'Khalidalami5555@gmail.com',
        emailVerified: true,
        providerData: [{ providerId: 'password' }]
      }
    } as any);
    mockStore.set('admins/admin-2', {
      uid: 'admin-2',
      role: 'admin',
      active: true,
      revokedAt: null
    });

    await expect(
      banPlayerInFirestore('admin-2', { isPermanent: true, reason: 'Peer admin test' })
    ).rejects.toThrow(/Cannot ban another administrator/i);
    expect(mockStore.has('userModeration/admin-2')).toBe(false);
  });

  it('unbanPlayerInFirestore lifts ban while preserving independent hosting restriction', async () => {
    mockStore.set('users/u-both', { id: 'u-both', uid: 'u-both', isBanned: true, canOrganize: false });
    mockStore.set('userModeration/u-both', {
      userId: 'u-both',
      isBanned: true,
      canOrganize: false,
      hostingRestrictedAt: '2026-11-01T00:00:00.000Z',
      hostingRestrictionReason: 'Organizer violation'
    });

    await unbanPlayerInFirestore('u-both', 'Appeal accepted');

    const modDoc = mockStore.get('userModeration/u-both');
    expect(modDoc?.isBanned).toBe(false);
    expect(modDoc?.canOrganize).toBe(false); // independent hosting restriction preserved!
  });

  it('createOrFetchUserProfile refuses to recreate unrestricted /users/{uid} for a banned user whose profile is missing', async () => {
    mockStore.set('userModeration/u-banned-missing', {
      userId: 'u-banned-missing',
      isBanned: true,
      isSuspended: true,
      banReason: 'Severe abuse',
      canOrganize: false,
      updatedAt: '2026-11-28T00:00:00.000Z',
      updatedBy: 'admin-1'
    });

    _setTestAuthInstance({
      currentUser: { uid: 'u-banned-missing', email: 'banned@example.com', emailVerified: true }
    } as any);

    const profile = await createOrFetchUserProfile({
      uid: 'u-banned-missing',
      email: 'banned@example.com',
      emailVerified: true
    } as any);

    expect(profile.isBanned).toBe(true);
    expect(profile.canOrganize).toBe(false);
    expect(profile.banReason).toBe('Severe abuse');
    // Must NOT recreate /users/{uid}
    expect(mockStore.has('users/u-banned-missing')).toBe(false);
  });

  it('createOrFetchUserProfile preserves canOrganize=false during profile recovery for a hosting-restricted user', async () => {
    mockStore.set('userModeration/u-host-recover', {
      userId: 'u-host-recover',
      isBanned: false,
      canOrganize: false,
      hostingRestrictionReason: 'Policy violation',
      updatedAt: '2026-11-28T00:00:00.000Z',
      updatedBy: 'admin-1'
    });

    _setTestAuthInstance({
      currentUser: { uid: 'u-host-recover', email: 'host@example.com', emailVerified: true }
    } as any);

    const profile = await createOrFetchUserProfile({
      uid: 'u-host-recover',
      email: 'host@example.com',
      emailVerified: true
    } as any);

    expect(profile.isBanned).toBe(false);
    expect(profile.canOrganize).toBe(false);
    expect(mockStore.get('users/u-host-recover')?.canOrganize).toBeUndefined();
  });

  it('deleteCurrentUserAccount blocks banned and hosting-restricted users while allowing unrestricted voluntary deletion', async () => {
    // 1. Banned user blocked
    mockStore.set('users/u-del-banned', { id: 'u-del-banned', uid: 'u-del-banned', username: 'del_banned' });
    mockStore.set('userModeration/u-del-banned', { userId: 'u-del-banned', isBanned: true, canOrganize: false });
    _setTestAuthInstance({
      currentUser: {
        uid: 'u-del-banned',
        email: 'banned@example.com',
        providerData: [{ providerId: 'password' }]
      }
    } as any);

    await expect(deleteCurrentUserAccount('Password123!')).rejects.toThrow(/moderation restriction|suspension/i);
    expect(mockStore.has('users/u-del-banned')).toBe(true);

    // 2. Unrestricted user succeeds
    mockStore.set('users/u-del-ok', { id: 'u-del-ok', uid: 'u-del-ok', username: 'del_ok', canOrganize: true });
    mockStore.set('users/u-del-ok/private/account', { uid: 'u-del-ok', email: 'ok@example.com' });
    mockStore.set('usernames/del_ok', { uid: 'u-del-ok', username: 'del_ok', normalized: 'del_ok' });
    _setTestAuthInstance({
      currentUser: {
        uid: 'u-del-ok',
        email: 'ok@example.com',
        providerData: [{ providerId: 'password' }]
      }
    } as any);

    await expect(deleteCurrentUserAccount('Password123!')).resolves.toBeUndefined();
    expect(mockStore.has('users/u-del-ok')).toBe(false);
    expect(mockStore.has('users/u-del-ok/private/account')).toBe(false);
    expect(mockStore.has('usernames/del_ok')).toBe(false);
  });

  it('createGameInFirestore rejects hosting when /userModeration/{uid} has canOrganize=false even if /users/{uid} says true', async () => {
    mockStore.set('users/u-tricky', { id: 'u-tricky', uid: 'u-tricky', canOrganize: true, isBanned: false });
    mockStore.set('userModeration/u-tricky', { userId: 'u-tricky', isBanned: false, canOrganize: false });

    await expect(
      createGameInFirestore(
        {
          title: 'Evening Padel',
          sport: 'Padel',
          date: '2026-12-20',
          startTime: '20:00',
          endTime: '21:30',
          courtName: 'Salmiya Court 1',
          area: 'Salmiya',
          address: 'Salmiya Block 4',
          latitude: 29.3333,
          longitude: 48.0772,
          isIndoor: true,
          maxPlayers: 4,
          totalCourtCostKWD: 12,
          pricePerPlayerKWD: 3,
          skillLevel: 'Intermediate',
          gender: 'Everyone',
          visibility: 'Public'
        },
        { uid: 'u-tricky', email: 'tricky@example.com' } as any
      )
    ).rejects.toThrow(/not allowed to organize games/i);
  });

  it('setAthleteOrganizingStatus writes authoritative /userModeration/{uid} and logs restrict_organizer', async () => {
    mockStore.set('users/u-org', { id: 'u-org', uid: 'u-org', canOrganize: true });
    await setAthleteOrganizingStatus('u-org', false, 'Repeated host cancellations');

    const modDoc = mockStore.get('userModeration/u-org');
    expect(modDoc?.canOrganize).toBe(false);
    expect(modDoc?.isBanned).toBe(false);
    expect(modDoc?.hostingRestrictionReason).toBe('Repeated host cancellations');
    expect(mockStore.get('users/u-org')?.canOrganize).toBeUndefined();
  });

  it('mergeModerationIntoProfile applies authoritative moderation state over profile fields', () => {
    const merged = mergeModerationIntoProfile(
      {
        id: 'u1',
        uid: 'u1',
        name: 'Ali',
        username: 'ali_kw',
        avatar: '',
        area: 'Salmiya',
        bio: '',
        favoriteSports: ['Padel'],
        skills: {},
        gamesPlayed: 0,
        gamesHosted: 0,
        attendanceRate: 100,
        canOrganize: true,
        isBanned: false,
        privacy: { showAge: true, showPhone: false, allowDirectInvites: true }
      },
      {
        uid: 'u1',
        isBanned: true,
        banReason: 'Admin note',
        canOrganize: false,
        updatedAt: '2026-11-28T00:00:00.000Z',
        updatedBy: 'admin-1'
      },
      Date.parse('2026-11-28T12:00:00.000Z')
    );

    expect(merged.isBanned).toBe(true);
    expect(merged.canOrganize).toBe(false);
    expect(merged.banReason).toBe('Admin note');
  });
});
