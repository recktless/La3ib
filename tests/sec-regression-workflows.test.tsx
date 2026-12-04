import fs from 'fs';
import path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DEFAULT_GUEST_AVATAR,
  type SportType,
  type SkillLevel,
  type KuwaitArea
} from '../src/types';

// ---------------------------------------------------------------------------
// Hoisted in-memory Firestore & Auth mocks
// ---------------------------------------------------------------------------
const mocks = vi.hoisted(() => {
  const store = new Map<string, Record<string, any>>();
  const batchCommits: Array<{ ops: Array<{ type: string; path: string; data?: any }> }> = [];

  const getDoc = vi.fn();
  const getDocs = vi.fn();
  const setDoc = vi.fn();
  const updateDoc = vi.fn();
  const deleteDoc = vi.fn();
  const runTransaction = vi.fn();
  const writeBatch = vi.fn();
  const deleteUser = vi.fn();
  const reauthenticateWithCredential = vi.fn();

  return {
    store,
    batchCommits,
    getDoc,
    getDocs,
    setDoc,
    updateDoc,
    deleteDoc,
    runTransaction,
    writeBatch,
    deleteUser,
    reauthenticateWithCredential
  };
});

vi.mock('firebase/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/auth')>();
  return {
    ...actual,
    deleteUser: (...args: any[]) => mocks.deleteUser(...args),
    reauthenticateWithCredential: (...args: any[]) => mocks.reauthenticateWithCredential(...args),
    EmailAuthProvider: {
      credential: vi.fn((email: string, pass: string) => ({ email, pass, providerId: 'password' }))
    }
  };
});

vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  let autoIdSeq = 0;

  return {
    ...actual,
    doc: (...args: any[]) => {
      const first = args[0];
      if (first && typeof first === 'object' && typeof first.path === 'string' && first.type === 'collection') {
        const subId = args[1] || `auto_${++autoIdSeq}`;
        const fullPath = `${first.path}/${subId}`;
        return { path: fullPath, _path: fullPath, id: String(subId), type: 'document' };
      }
      const segments = args.slice(1).map(String);
      const fullPath = segments.join('/');
      const id = segments[segments.length - 1] || `auto_${++autoIdSeq}`;
      return { path: fullPath, _path: fullPath, id, type: 'document' };
    },
    collection: (...args: any[]) => {
      const segments = args.slice(1).map(String);
      const fullPath = segments.join('/');
      return {
        path: fullPath,
        _path: fullPath,
        id: segments[segments.length - 1] || 'col',
        type: 'collection'
      };
    },
    collectionGroup: (_db: any, groupName: string) => ({
      groupName,
      type: 'collectionGroup'
    }),
    query: (target: any, ...filters: any[]) => ({ target, filters, type: 'query' }),
    where: (field: string, op: string, value: any) => ({ field, op, value, type: 'where' }),
    orderBy: vi.fn((field: string, dir?: string) => ({ field, dir, type: 'orderBy' })),
    limit: vi.fn((n: number) => ({ n, type: 'limit' })),
    getDoc: (...args: any[]) => mocks.getDoc(...args),
    getDocs: (...args: any[]) => mocks.getDocs(...args),
    setDoc: (...args: any[]) => mocks.setDoc(...args),
    updateDoc: (...args: any[]) => mocks.updateDoc(...args),
    deleteDoc: (...args: any[]) => mocks.deleteDoc(...args),
    runTransaction: (...args: any[]) => mocks.runTransaction(...args),
    writeBatch: (...args: any[]) => mocks.writeBatch(...args),
    deleteField: () => ({ _sentinel: 'deleteField' }),
    serverTimestamp: () => ({ _sentinel: 'serverTimestamp' })
  };
});

import {
  createOrFetchUserProfile,
  updateUserProfileInFirestore,
  adminModeratePlayerProfileInFirestore,
  adminEditGameInFirestore,
  joinGameInFirestore,
  leaveGameInFirestore,
  sendGameChatMessage,
  sendFriendRequestInFirestore,
  cancelFriendRequestInFirestore,
  sendGameInviteInFirestore,
  cancelGameInviteInFirestore,
  requestPaymentLinkInFirestore,
  blockPlayerInFirestore,
  deleteCurrentUserAccount,
  _resetProfileInitStateForTests,
  _setTestAuthInstance,
  _setTestDbInstance
} from '../src/lib/firebase';
import {
  sanitizePersistedAvatarUrl,
  validateUploadFile,
  isSafeProfileImageUrl
} from '../src/lib/storageSecurity';
import {
  SUPPORTED_SPORTS,
  SUPPORTED_SKILL_LEVELS,
  KUWAIT_AREAS,
  validateCostSharingLimit,
  validateGameForm
} from '../src/lib/gameValidation';
import { resolveGameLocation } from '../src/lib/location';

function makeDocSnap(id: string, exists: boolean, data?: Record<string, any>, ref?: any) {
  return {
    id,
    ref: ref || { path: id, id },
    exists: () => exists,
    data: () => (exists ? { ...(data || {}) } : undefined)
  };
}

function applyMerge(prev: Record<string, any>, incoming: Record<string, any>): Record<string, any> {
  const next = { ...prev };
  for (const [k, v] of Object.entries(incoming)) {
    if (v && typeof v === 'object' && v._sentinel === 'deleteField') {
      delete next[k];
    } else {
      next[k] = v;
    }
  }
  return next;
}

describe('Task 10 — Application Functionality Regression Suite', () => {
  const mockDb = { type: 'firestore-mock' } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    _resetProfileInitStateForTests();
    _setTestDbInstance(mockDb);
    mocks.store.clear();
    mocks.batchCommits.length = 0;

    mocks.deleteUser.mockResolvedValue(undefined);
    mocks.reauthenticateWithCredential.mockResolvedValue({} as any);

    mocks.getDoc.mockImplementation(async (ref: any) => {
      const existing = mocks.store.get(ref.path);
      return makeDocSnap(ref.id, Boolean(existing), existing, ref);
    });

    mocks.setDoc.mockImplementation(async (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
      const prev = opts?.merge ? mocks.store.get(ref.path) || {} : {};
      mocks.store.set(ref.path, applyMerge(prev, data));
    });

    mocks.updateDoc.mockImplementation(async (ref: any, data: Record<string, any>) => {
      const prev = mocks.store.get(ref.path) || {};
      mocks.store.set(ref.path, applyMerge(prev, data));
    });

    mocks.deleteDoc.mockImplementation(async (ref: any) => {
      mocks.store.delete(ref.path);
    });

    mocks.getDocs.mockImplementation(async (q: any) => {
      const target = q?.target || q;
      const docs: any[] = [];

      if (target?.type === 'collection') {
        const prefix = `${target.path}/`;
        for (const [key, val] of mocks.store.entries()) {
          if (key.startsWith(prefix)) {
            const rest = key.slice(prefix.length);
            if (!rest.includes('/')) {
              const docRef = { path: key, _path: key, id: rest, type: 'document' };
              docs.push(makeDocSnap(rest, true, val, docRef));
            }
          }
        }
      } else if (target?.type === 'collectionGroup') {
        const segment = `/${target.groupName}/`;
        const filters = Array.isArray(q?.filters) ? q.filters : [];
        for (const [key, val] of mocks.store.entries()) {
          if (!key.includes(segment)) continue;
          const matches = filters.every((f: any) => {
            if (f.type !== 'where' || f.op !== '==') return true;
            return val?.[f.field] === f.value;
          });
          if (matches) {
            const id = key.split('/').pop() || key;
            const docRef = { path: key, _path: key, id, type: 'document' };
            docs.push(makeDocSnap(id, true, val, docRef));
          }
        }
      }

      return {
        docs,
        empty: docs.length === 0,
        forEach: (cb: (d: any) => void) => docs.forEach(cb)
      };
    });

    mocks.runTransaction.mockImplementation(async (_db: any, fn: any) => {
      const stagedWrites: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => {
          const existing = mocks.store.get(ref.path);
          return makeDocSnap(ref.id, Boolean(existing), existing, ref);
        },
        set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
          stagedWrites.push(() => {
            const prev = opts?.merge ? mocks.store.get(ref.path) || {} : {};
            mocks.store.set(ref.path, applyMerge(prev, data));
          });
        },
        update: (ref: any, data: Record<string, any>) => {
          stagedWrites.push(() => {
            const prev = mocks.store.get(ref.path) || {};
            mocks.store.set(ref.path, applyMerge(prev, data));
          });
        },
        delete: (ref: any) => {
          stagedWrites.push(() => {
            mocks.store.delete(ref.path);
          });
        }
      };
      const res = await fn(tx);
      stagedWrites.forEach((op) => op());
      return res;
    });

    mocks.writeBatch.mockImplementation(() => {
      const ops: Array<{ type: string; path: string; data?: any; opts?: any }> = [];
      return {
        set: (ref: any, data: any, opts?: any) => ops.push({ type: 'set', path: ref.path, data, opts }),
        update: (ref: any, data: any) => ops.push({ type: 'update', path: ref.path, data }),
        delete: (ref: any) => ops.push({ type: 'delete', path: ref.path }),
        commit: vi.fn(async () => {
          mocks.batchCommits.push({ ops: [...ops] });
          for (const op of ops) {
            if (op.type === 'set') {
              const prev = op.opts?.merge ? mocks.store.get(op.path) || {} : {};
              mocks.store.set(op.path, applyMerge(prev, op.data));
            } else if (op.type === 'update') {
              const prev = mocks.store.get(op.path) || {};
              mocks.store.set(op.path, applyMerge(prev, op.data));
            } else if (op.type === 'delete') {
              mocks.store.delete(op.path);
            }
          }
        })
      };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1 & 3. Auth Registration, Profile Pictures & Admin PFP Removal
  // -------------------------------------------------------------------------
  describe('1 & 3. Auth Registration, Profile Picture Persistence & Legacy Scrubbing', () => {
    it('persists empty string (never data: URI) to Firestore on signup without photo while returning DEFAULT_GUEST_AVATAR to UI', async () => {
      const uid = 'reg-user-01';
      const fbUser = {
        uid,
        email: 'salem@example.com',
        displayName: 'Salem Al-Ali',
        photoURL: null,
        emailVerified: true
      } as any;
      _setTestAuthInstance({ currentUser: fbUser } as any);

      const profile = await createOrFetchUserProfile(fbUser, {
        name: 'Salem Al-Ali',
        area: 'Salmiya'
      });

      const persisted = mocks.store.get(`users/${uid}`);
      expect(persisted).toBeDefined();
      expect(persisted?.avatar).toBe('');
      expect(persisted?.photoURL).toBeUndefined();
      expect(profile.avatar).toBe(DEFAULT_GUEST_AVATAR);
      expect(profile.photoURL).toBeUndefined();
    });

    it('updates PFP to broker URL cleanly, scrubs legacy data: URI on unrelated edits, and resets to empty string on removal', async () => {
      const uid = 'pfp-user-02';
      _setTestAuthInstance({
        currentUser: { uid, email: 'pfp@example.com', emailVerified: true }
      } as any);

      // Legacy user doc stored DEFAULT_GUEST_AVATAR directly in Firestore
      mocks.store.set(`users/${uid}`, {
        id: uid,
        uid,
        name: 'Jassim',
        username: 'jassim_kw',
        avatar: DEFAULT_GUEST_AVATAR,
        photoURL: DEFAULT_GUEST_AVATAR,
        privacy: { showAge: true, allowDirectInvites: true, isPrivateProfile: false }
      });

      // Unrelated bio update automatically scrubs legacy data: URI media fields
      await updateUserProfileInFirestore(uid, { bio: 'Padel lover in Kuwait' });
      expect(mocks.store.get(`users/${uid}`)?.avatar).toBe('');
      expect(mocks.store.get(`users/${uid}`)?.photoURL).toBe('');
      expect(mocks.store.get(`users/${uid}`)?.bio).toBe('Padel lover in Kuwait');

      // Setting a valid public broker avatar persists it to both avatar and photoURL
      const brokerUrl = `/api/storage/public/users/${uid}/avatar_123_abc.jpg`;
      await updateUserProfileInFirestore(uid, { avatar: brokerUrl, photoURL: brokerUrl });
      expect(mocks.store.get(`users/${uid}`)?.avatar).toBe(brokerUrl);
      expect(mocks.store.get(`users/${uid}`)?.photoURL).toBe(brokerUrl);

      // Removing avatar writes '' (never DEFAULT_GUEST_AVATAR)
      await updateUserProfileInFirestore(uid, { avatar: '' });
      expect(mocks.store.get(`users/${uid}`)?.avatar).toBe('');
      expect(mocks.store.get(`users/${uid}`)?.photoURL).toBe('');
      expect(sanitizePersistedAvatarUrl(DEFAULT_GUEST_AVATAR)).toBe('');
      expect(isSafeProfileImageUrl(DEFAULT_GUEST_AVATAR)).toBe(true);
    });

    it('adminModeratePlayerProfileInFirestore writes empty string when clearing user avatar', async () => {
      const targetUid = 'mod-target-01';
      mocks.store.set(`users/${targetUid}`, {
        id: targetUid,
        uid: targetUid,
        name: 'Target',
        username: 'target_kw',
        avatar: `/api/storage/public/users/${targetUid}/avatar_old.jpg`
      });

      await adminModeratePlayerProfileInFirestore(targetUid, { avatar: '' }, 'admin-1');
      expect(mocks.store.get(`users/${targetUid}`)?.avatar).toBe('');
      expect(mocks.store.get(`users/${targetUid}`)?.photoURL).toBe('');
    });
  });

  // -------------------------------------------------------------------------
  // 3b. Privacy Preservation on Partial Profile Updates
  // -------------------------------------------------------------------------
  describe('3b. Private Profile Preservation Across Partial Profile Edits', () => {
    it('keeps bio, favoriteSports, skills, and age off public /users/{uid} when editing bio/age on a private profile', async () => {
      const uid = 'priv-user-01';
      mocks.store.set(`users/${uid}`, {
        id: uid,
        uid,
        name: 'Latifa',
        username: 'latifa_kw',
        privacy: { showAge: false, allowDirectInvites: true, isPrivateProfile: true }
      });
      mocks.store.set(`users/${uid}/private/account`, {
        uid,
        email: 'latifa@example.com',
        age: 24,
        privacy: { showAge: false, showPhone: false, allowDirectInvites: true, isPrivateProfile: true }
      });

      await updateUserProfileInFirestore(uid, {
        bio: 'Updated confidential bio',
        age: 26,
        favoriteSports: ['Tennis'],
        skills: { Tennis: 'Advanced' }
      });

      const pub = mocks.store.get(`users/${uid}`);
      const priv = mocks.store.get(`users/${uid}/private/account`);
      const det = mocks.store.get(`users/${uid}/profileDetails/details`);

      expect(pub?.bio).toBeUndefined();
      expect(pub?.age).toBeUndefined();
      expect(pub?.favoriteSports).toBeUndefined();
      expect(pub?.skills).toBeUndefined();

      expect(priv?.age).toBe(26);
      expect(det?.bio).toBe('Updated confidential bio');
      expect(det?.favoriteSports).toEqual(['Tennis']);
      expect(det?.skills).toEqual({ Tennis: 'Advanced' });
    });
  });

  // -------------------------------------------------------------------------
  // 4, 5, 6, 8, 10, 14. Games, Repeat Join/Leave, Chat, Invites & Payment Links
  // -------------------------------------------------------------------------
  describe('4, 5, 6, 8, 10, 14. Match Chat Schema & Unique Event Notifications Across Repeat Flows', () => {
    it('sendGameChatMessage writes senderAvatar (omitting senderPhotoURL and createdAtISO) and clamps notification title <= 100 chars', async () => {
      const uid = 'chat-player-01';
      _setTestAuthInstance({
        currentUser: {
          uid,
          email: 'chat@example.com',
          displayName: 'Ahmad',
          photoURL: null,
          emailVerified: true
        }
      } as any);

      const veryLongTitle = 'A'.repeat(150);
      mocks.store.set('games/game-chat-99', {
        id: 'game-chat-99',
        title: veryLongTitle,
        organizerId: 'host-99',
        participantIds: ['host-99', uid],
        status: 'Open',
        date: '2099-05-01',
        startTime: '19:00',
        endTime: '20:30'
      });

      const msgId = await sendGameChatMessage('game-chat-99', {
        text: 'Bringing extra balls!',
        senderName: 'Ahmad',
        senderPhotoURL: DEFAULT_GUEST_AVATAR
      });

      const msgDoc = mocks.store.get(`games/game-chat-99/messages/${msgId}`);
      expect(msgDoc).toBeDefined();
      expect(msgDoc?.senderAvatar).toBe('');
      expect(Object.prototype.hasOwnProperty.call(msgDoc, 'senderPhotoURL')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(msgDoc, 'createdAtISO')).toBe(false);

      const allowedMsgKeys = new Set([
        'id', 'gameId', 'senderId', 'senderName', 'senderAvatar',
        'text', 'isAnnouncement', 'replyToId', 'replyToText', 'createdAt', 'createdAtTs'
      ]);
      for (const k of Object.keys(msgDoc || {})) {
        expect(allowedMsgKeys.has(k)).toBe(true);
      }

      // Check fanned-out notification respects <= 100 title and omits DEFAULT_GUEST_AVATAR
      const hostNotifs = Array.from(mocks.store.entries())
        .filter(([k]) => k.startsWith('users/host-99/notifications/'))
        .map(([, v]) => v);
      expect(hostNotifs).toHaveLength(1);
      expect(hostNotifs[0].title.length).toBeLessThanOrEqual(100);
      expect(hostNotifs[0].actorPhotoURL).toBeUndefined();
    });

    it('join -> leave -> rejoin -> Full transitions create distinct notification IDs without data: URI actors', async () => {
      const p2 = {
        userId: 'player-2',
        name: 'Khaled',
        username: 'khaled_kw',
        avatar: DEFAULT_GUEST_AVATAR,
        skill: 'Intermediate' as SkillLevel,
        paymentStatus: 'unpaid' as const,
        paidAmountKWD: 0,
        joinedAt: '2026-10-01T10:00:00.000Z',
        paymentMethod: 'KNET' as const,
        attendanceConfirmed: false
      };

      mocks.store.set('games/game-rep-1', {
        id: 'game-rep-1',
        title: '3-Slot Match',
        sport: 'Padel',
        organizerId: 'host-1',
        organizerName: 'Host',
        organizerPhotoURL: '',
        maxPlayers: 3,
        currentPlayers: 1,
        pricePerPlayerKWD: 3,
        status: 'Open',
        date: '2099-06-15',
        startTime: '20:00',
        endTime: '21:30',
        participants: [
          {
            userId: 'host-1',
            name: 'Host',
            username: 'host_kw',
            avatar: '',
            skill: 'Intermediate',
            paymentStatus: 'Paid',
            paidAmountKWD: 3,
            joinedAt: '2026-10-01T09:00:00.000Z',
            paymentMethod: 'KNET',
            attendanceConfirmed: false
          }
        ],
        participantIds: ['host-1']
      });

      // 1st Join -> Almost Full (2/3)
      const afterFirstJoin = await joinGameInFirestore('game-rep-1', p2);
      expect(afterFirstJoin.status).toBe('Almost Full');
      // Leave -> back to Open (1/3)
      const afterLeave = await leaveGameInFirestore('game-rep-1', 'player-2');
      expect(afterLeave.status).toBe('Open');
      // Small delay so timestamp / random suffix differs cleanly
      await new Promise((r) => setTimeout(r, 5));
      // 2nd Join -> Almost Full (2/3) again
      const afterRejoin = await joinGameInFirestore('game-rep-1', p2);
      expect(afterRejoin.status).toBe('Almost Full');

      const hostNotifKeys = Array.from(mocks.store.keys()).filter((k) =>
        k.startsWith('users/host-1/notifications/')
      );
      const joinNotifs = hostNotifKeys.filter((k) => k.includes('/join_'));
      const almostFullNotifs = hostNotifKeys.filter((k) => k.includes('/almost_full_'));
      const leaveNotifs = hostNotifKeys.filter((k) => k.includes('/leave_'));

      expect(joinNotifs.length).toBe(2);
      expect(almostFullNotifs.length).toBe(2);
      expect(leaveNotifs.length).toBe(1);

      for (const key of hostNotifKeys) {
        const docVal = mocks.store.get(key);
        expect(docVal?.actorPhotoURL || '').toBe('');
      }
      // Persisted participant avatar must never be a data: URI
      const gDoc = mocks.store.get('games/game-rep-1');
      for (const participant of gDoc?.participants || []) {
        expect(String(participant.avatar || '')).not.toMatch(/^data:/i);
      }
    });

    it('re-sending friend requests, re-inviting players, and re-requesting payment links emit unique notification IDs', async () => {
      const uid = 'actor-1';
      _setTestAuthInstance({
        currentUser: { uid, email: 'actor@example.com', displayName: 'Actor', emailVerified: true }
      } as any);

      mocks.store.set('users/target-1', { id: 'target-1', uid: 'target-1', name: 'Target' });
      mocks.store.set('games/game-inv-1', {
        id: 'game-inv-1',
        title: 'Evening Padel',
        sport: 'Padel',
        date: '2099-07-01',
        startTime: '20:00',
        endTime: '21:30',
        courtName: 'Yarmouk',
        area: 'Yarmouk',
        maxPlayers: 4,
        status: 'Open',
        organizerId: uid,
        participants: [{ userId: uid, name: 'Actor' }],
        participantIds: [uid],
        costSharing: { enabled: true, methods: ['request_link'], currency: 'KWD' }
      });

      // Friend request -> cancel -> resend
      await sendFriendRequestInFirestore('target-1', { name: 'Actor', avatar: DEFAULT_GUEST_AVATAR });
      await cancelFriendRequestInFirestore('target-1');
      await new Promise((r) => setTimeout(r, 5));
      await sendFriendRequestInFirestore('target-1', { name: 'Actor', avatar: DEFAULT_GUEST_AVATAR });

      const freqKeys = Array.from(mocks.store.keys()).filter((k) => k.includes('/notifications/freq_'));
      expect(freqKeys.length).toBe(2);

      // Invite -> cancel -> reinvite (and also test reinvite after declined invite)
      await sendGameInviteInFirestore('game-inv-1', 'target-1', { name: 'Actor', avatar: DEFAULT_GUEST_AVATAR });
      await cancelGameInviteInFirestore('game-inv-1', 'target-1');
      await new Promise((r) => setTimeout(r, 5));
      await sendGameInviteInFirestore('game-inv-1', 'target-1', { name: 'Actor', avatar: DEFAULT_GUEST_AVATAR });
      // Simulate decline, then reinvite cleanly
      mocks.store.set('games/game-inv-1/invites/target-1', {
        ...mocks.store.get('games/game-inv-1/invites/target-1'),
        status: 'declined'
      });
      await new Promise((r) => setTimeout(r, 5));
      await sendGameInviteInFirestore('game-inv-1', 'target-1', { name: 'Actor', avatar: DEFAULT_GUEST_AVATAR });

      const inviteNotifKeys = Array.from(mocks.store.keys()).filter((k) => k.includes('/notifications/invite_'));
      expect(inviteNotifKeys.length).toBe(3);

      // Target joins game before requesting payment link
      mocks.store.set('games/game-inv-1', {
        ...mocks.store.get('games/game-inv-1'),
        participants: [{ userId: uid, name: 'Actor' }, { userId: 'target-1', name: 'Target' }],
        participantIds: [uid, 'target-1']
      });

      // Payment link request by target-1 -> handled -> re-request
      _setTestAuthInstance({
        currentUser: { uid: 'target-1', email: 'target@example.com', displayName: 'Target', emailVerified: true }
      } as any);
      await requestPaymentLinkInFirestore({
        gameId: 'game-inv-1',
        requesterId: 'target-1',
        requesterName: 'Target',
        requesterAvatar: DEFAULT_GUEST_AVATAR,
        hostId: uid,
        gameTitle: 'Evening Padel'
      });
      // Mark handled manually, then re-request
      mocks.store.set('games/game-inv-1/paymentLinkRequests/target-1', {
        ...mocks.store.get('games/game-inv-1/paymentLinkRequests/target-1'),
        status: 'handled'
      });
      await new Promise((r) => setTimeout(r, 5));
      await requestPaymentLinkInFirestore({
        gameId: 'game-inv-1',
        requesterId: 'target-1',
        requesterName: 'Target',
        requesterAvatar: DEFAULT_GUEST_AVATAR,
        hostId: uid,
        gameTitle: 'Evening Padel'
      });

      const paylinkNotifs = Array.from(mocks.store.keys()).filter((k) => k.includes('/notifications/notif_paylink_'));
      expect(paylinkNotifs.length).toBe(2);
      expect(mocks.store.get('games/game-inv-1/paymentLinkRequests/target-1')?.requesterAvatar).toBe('');
    });
  });

  // -------------------------------------------------------------------------
  // 11. Blocking & Account Deletion Compliance
  // -------------------------------------------------------------------------
  describe('11 & 1. Blocking Social Counter Isolation & Atomic Voluntary Deletion', () => {
    it('blockPlayerInFirestore never writes followingCount onto target user doc and commits batch cleanly', async () => {
      const uid = 'blocker-1';
      const targetUid = 'blocked-2';
      _setTestAuthInstance({
        currentUser: { uid, email: 'blocker@example.com', emailVerified: true }
      } as any);

      mocks.store.set(`users/${uid}`, {
        id: uid,
        uid,
        followingCount: 1,
        followerCount: 1,
        friendCount: 1
      });
      mocks.store.set(`users/${targetUid}`, {
        id: targetUid,
        uid: targetUid,
        followingCount: 1,
        followerCount: 1,
        friendCount: 1
      });
      mocks.store.set(`users/${uid}/following/${targetUid}`, { userId: targetUid });
      mocks.store.set(`users/${targetUid}/followers/${uid}`, { userId: uid });
      mocks.store.set(`users/${targetUid}/following/${uid}`, { userId: uid });
      mocks.store.set(`users/${uid}/followers/${targetUid}`, { userId: targetUid });
      mocks.store.set(`users/${uid}/friends/${targetUid}`, { userId: targetUid });
      mocks.store.set(`users/${targetUid}/friends/${uid}`, { userId: uid });

      await blockPlayerInFirestore(targetUid);

      const targetDoc = mocks.store.get(`users/${targetUid}`);
      expect(targetDoc?.followerCount).toBe(0);
      expect(targetDoc?.friendCount).toBe(0);
      // Target's followingCount MUST remain untouched (not written in batch) per firestore.rules
      expect(targetDoc?.followingCount).toBe(1);
      expect(mocks.store.get(`users/${uid}/blocked/${targetUid}`)).toBeDefined();
    });

    it('deleteCurrentUserAccount updates invites before deletion_pending and atomically deletes reciprocal follower/friend edges with counters before /users/{uid}', async () => {
      const uid = 'del-user-1';
      const targetUid = 'peer-user-2';
      _setTestAuthInstance({
        currentUser: {
          uid,
          email: 'delete.me@example.com',
          emailVerified: true,
          providerData: [{ providerId: 'password' }]
        }
      } as any);

      mocks.store.set(`users/${uid}`, { id: uid, uid, username: 'deluser_kw' });
      mocks.store.set('usernames/deluser_kw', { uid, username: 'deluser_kw', normalized: 'deluser_kw' });
      mocks.store.set(`users/${uid}/private/account`, { uid, email: 'delete.me@example.com' });
      mocks.store.set(`users/${uid}/profileDetails/details`, { uid, bio: 'bye' });
      mocks.store.set(`users/${uid}/following/${targetUid}`, { userId: targetUid });
      mocks.store.set(`users/${targetUid}`, { id: targetUid, uid: targetUid, followerCount: 2, friendCount: 1 });
      mocks.store.set(`users/${targetUid}/followers/${uid}`, { userId: uid });
      mocks.store.set(`users/${uid}/friends/${targetUid}`, { userId: targetUid });
      mocks.store.set(`users/${targetUid}/friends/${uid}`, { userId: uid });
      mocks.store.set('games/g-inv-pending/invites/del-user-1', {
        id: uid,
        gameId: 'g-inv-pending',
        inviterId: targetUid,
        inviteeId: uid,
        status: 'pending'
      });

      const events: string[] = [];
      const origSetDoc = mocks.setDoc.getMockImplementation()!;
      const origUpdateDoc = mocks.updateDoc.getMockImplementation()!;
      const origWriteBatch = mocks.writeBatch.getMockImplementation()!;

      mocks.updateDoc.mockImplementation(async (ref: any, data: any) => {
        events.push(`updateDoc:${ref.path}`);
        return origUpdateDoc(ref, data);
      });
      mocks.setDoc.mockImplementation(async (ref: any, data: any, opts?: any) => {
        events.push(`setDoc:${ref.path}:${data?.state || ''}`);
        return origSetDoc(ref, data, opts);
      });
      mocks.writeBatch.mockImplementation(() => {
        const b = origWriteBatch();
        const origCommit = b.commit;
        b.commit = vi.fn(async () => {
          const opsSnapshot = mocks.batchCommits.length;
          await origCommit();
          const committed = mocks.batchCommits[opsSnapshot]?.ops || [];
          events.push(`batch:[${committed.map((o) => `${o.type}:${o.path}`).join(',')}]`);
        });
        return b;
      });

      await deleteCurrentUserAccount('ValidPass123!');

      const inviteUpdateIdx = events.findIndex((e) => e.startsWith('updateDoc:games/g-inv-pending/invites/'));
      const pendingIdx = events.findIndex((e) => e.startsWith(`setDoc:accountLifecycle/${uid}:deletion_pending`));
      const followerPeerBatchIdx = events.findIndex((e) =>
        e.includes(`delete:users/${targetUid}/followers/${uid}`) && e.includes(`update:users/${targetUid}`)
      );
      const friendPeerBatchIdx = events.findIndex((e) =>
        e.includes(`delete:users/${targetUid}/friends/${uid}`) && e.includes(`update:users/${targetUid}`)
      );
      const rootDeleteIdx = events.findIndex((e) => e.includes(`delete:users/${uid},`) || e.includes(`delete:users/${uid}]`));

      expect(inviteUpdateIdx).toBeGreaterThanOrEqual(0);
      expect(pendingIdx).toBeGreaterThan(inviteUpdateIdx);
      expect(followerPeerBatchIdx).toBeGreaterThan(pendingIdx);
      expect(friendPeerBatchIdx).toBeGreaterThan(pendingIdx);
      expect(rootDeleteIdx).toBeGreaterThan(followerPeerBatchIdx);
      expect(rootDeleteIdx).toBeGreaterThan(friendPeerBatchIdx);

      expect(mocks.store.get(`users/${targetUid}`)?.followerCount).toBe(1);
      expect(mocks.store.get(`users/${targetUid}`)?.friendCount).toBe(0);
      expect(mocks.store.get(`users/${uid}`)).toBeUndefined();
      expect(mocks.store.get(`usernames/deluser_kw`)).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // 7, 9, 12, 13. Admin Game Edit, Canonical Select Options, Maps, Cost Limits & Bookings
  // -------------------------------------------------------------------------
  describe('7, 9, 12, 13. Admin Game Edits, Discovery Locations, Cost Limits & 5MB Booking Uploads', () => {
    it('adminEditGameInFirestore recomputes canonical endAt when schedule changes and preserves costSharing.totalAmountKWD', async () => {
      mocks.store.set('games/game-admin-1', {
        id: 'game-admin-1',
        title: 'Salmiya Football',
        sport: 'Football',
        date: '2099-08-01',
        startTime: '18:00',
        endTime: '19:30',
        courtName: 'Salmiya Pitch',
        area: 'Salmiya',
        maxPlayers: 10,
        status: 'Open',
        organizerId: 'org-1',
        participants: [{ userId: 'org-1', name: 'Org' }]
      });

      await adminEditGameInFirestore(
        'game-admin-1',
        {
          date: '2099-08-02',
          startTime: '23:00',
          endTime: '01:00',
          totalCourtCostKWD: 30,
          pricePerPlayerKWD: 3,
          costSharing: {
            enabled: true,
            methods: ['wamd', 'cash'],
            totalAmountKWD: 30,
            estimatedShare: 3,
            currency: 'KWD'
          }
        },
        'admin-uid'
      );

      const saved = mocks.store.get('games/game-admin-1');
      // Midnight crossing in Kuwait (UTC+3): 2099-08-03 01:00 KWD = 2099-08-02T22:00:00.000Z
      expect(saved?.endAt instanceof Date).toBe(true);
      expect((saved?.endAt as Date).toISOString()).toBe('2099-08-02T22:00:00.000Z');
      expect(saved?.costSharing?.totalAmountKWD).toBe(30);
    });

    it('AdminPanelModal dropdowns use canonical SUPPORTED_SPORTS, SUPPORTED_SKILL_LEVELS, KUWAIT_AREAS without legacy invalid entries', () => {
      const adminSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/AdminPanelModal.tsx'), 'utf8');
      expect(adminSrc).toContain('SUPPORTED_SPORTS.map');
      expect(adminSrc).toContain('SUPPORTED_SKILL_LEVELS.map');
      expect(adminSrc).toContain('KUWAIT_AREAS.map');
      expect(adminSrc).not.toContain('<option value="Cricket">');
      expect(adminSrc).not.toContain('<option value="All Levels">');
      expect(adminSrc).not.toContain('<option value="Bayan">');
      expect(KUWAIT_AREAS).toHaveLength(12);
      expect(SUPPORTED_SPORTS).toContain('Badminton');
      expect(SUPPORTED_SKILL_LEVELS).toContain('Any level');
    });

    it('CreateGameModal enforces 5MB booking limit and aborts submission if booking upload fails', () => {
      const createSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CreateGameModal.tsx'), 'utf8');
      expect(createSrc).toContain("validateUploadFile(file, 'booking')");
      expect(createSrc).toContain('Max 5MB');
      expect(createSrc).not.toContain('Max 10MB');
      expect(createSrc).toContain('setSubmitting(false);');

      const oversizedPdf = new File([new Uint8Array(16)], 'receipt.pdf', { type: 'application/pdf' });
      Object.defineProperty(oversizedPdf, 'size', { value: 6 * 1024 * 1024 });
      expect(validateUploadFile(oversizedPdf, 'booking').valid).toBe(false);

      const validPdf = new File([new Uint8Array(16)], 'receipt.pdf', { type: 'application/pdf' });
      Object.defineProperty(validPdf, 'size', { value: 2 * 1024 * 1024 });
      expect(validateUploadFile(validPdf, 'booking').valid).toBe(true);
    });

    it('resolves Kuwait game locations, enforces cost-sharing ceiling, and validates support image attachments', () => {
      const loc = resolveGameLocation({ area: 'Mishref' as KuwaitArea, courtName: 'Mishref Stadium' });
      expect(loc.latitude).toBeGreaterThan(28.5);
      expect(loc.longitude).toBeGreaterThan(46.5);

      const overLimit = validateCostSharingLimit({
        confirmedVenueCostKWD: 25,
        totalCourtCostKWD: 30,
        pricePerPlayerKWD: 3,
        maxPlayers: 10
      });
      expect(overLimit.valid).toBe(false);

      const withinLimit = validateGameForm({
        title: 'Salmiya 7v7',
        sport: 'Football' as SportType,
        skillLevel: 'Intermediate' as SkillLevel,
        date: '2099-09-01',
        startTime: '19:00',
        endTime: '20:30',
        courtName: 'Salmiya Courts',
        area: 'Salmiya',
        hasSelectedLocation: true,
        latitude: 29.3333,
        longitude: 48.0772,
        maxPlayers: 14,
        totalCourtCostKWD: 25,
        confirmedVenueCostKWD: 25,
        costSharingEnabled: true,
        costSharingMethods: ['cash']
      });
      expect(withinLimit.valid).toBe(true);

      const badSupportFile = new File([new Uint8Array(8)], 'notes.pdf', { type: 'application/pdf' });
      Object.defineProperty(badSupportFile, 'size', { value: 1024 });
      expect(validateUploadFile(badSupportFile, 'support').valid).toBe(false);
    });
  });
});
