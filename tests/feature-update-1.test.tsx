import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'fs';
import path from 'path';
import {
  DEFAULT_GUEST_AVATAR,
  isSafeRenderableAvatarCandidate,
  resolvePlayerAvatar,
  resolveLivePlayerAvatar,
  type Game,
  type UserProfile
} from '../src/types';
import {
  parseConfirmedVenueCostKWD,
  validateRequiredGameDetails,
  validateCostSharingAgainstVenueCost
} from '../src/lib/gameValidation';
import {
  uploadUserProfilePicture,
  deleteUserStorageObject,
  updateUserProfileInFirestore,
  createOrFetchUserProfile,
  createGameInFirestore,
  updateGameInFirestore,
  _setTestDbInstance,
  _setTestAuthInstance
} from '../src/lib/firebase';
import { CreateGameModal } from '../src/components/CreateGameModal';
import { GameCard } from '../src/components/GameCard';
import { GameDetailModal } from '../src/components/GameDetailModal';
import { Header } from '../src/components/Header';
import { PlayerProfileModal } from '../src/components/PlayerProfileModal';
import { ProfileTab } from '../src/components/ProfileTab';
import { MapLocationPicker } from '../src/components/MapLocationPicker';
import { CURRENT_USER, INITIAL_GAMES } from '../src/data/mockData';

const { mockAppContextValue, mockFirestoreState, mockAuthUpdateProfile } = vi.hoisted(() => ({
  mockAppContextValue: { current: {} as any },
  mockFirestoreState: {
    docs: new Map<string, any>(),
    lastSetCalls: [] as Array<{ path: string; data: any; options?: any }>,
    lastUpdateCalls: [] as Array<{ path: string; data: any }>,
    lastTxSetCalls: [] as Array<{ path: string; data: any }>,
    lastTxUpdateCalls: [] as Array<{ path: string; data: any }>,
  },
  mockAuthUpdateProfile: vi.fn(async () => {})
}));

vi.mock('canvas-confetti', () => ({
  default: vi.fn()
}));

vi.mock('../src/context/AppContext', () => ({
  useApp: () => mockAppContextValue.current
}));

vi.mock('@vis.gl/react-google-maps', () => ({
  APIProvider: ({ children }: any) => <div data-testid="google-maps-provider">{children}</div>,
  Map: ({ children }: any) => <div data-testid="google-map-canvas">{children}</div>,
  Marker: (props: any) => <div data-testid="google-map-marker" data-title={props.title} />,
  useMap: () => ({ panTo: vi.fn(), setZoom: vi.fn() }),
  useMapsLibrary: () => null
}));

vi.mock('firebase/auth', () => ({
  getAuth: vi.fn(),
  signInWithEmailAndPassword: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  signInWithPopup: vi.fn(),
  GoogleAuthProvider: vi.fn(),
  signOut: vi.fn(),
  onAuthStateChanged: vi.fn(),
  updateProfile: mockAuthUpdateProfile,
  sendPasswordResetEmail: vi.fn(),
  verifyPasswordResetCode: vi.fn(),
  confirmPasswordReset: vi.fn(),
  deleteUser: vi.fn(),
  reauthenticateWithCredential: vi.fn(),
  reauthenticateWithPopup: vi.fn(),
  EmailAuthProvider: {},
  sendEmailVerification: vi.fn(),
}));

vi.mock('firebase/firestore', () => {
  const makeRef = (...segments: string[]) => {
    const clean = segments.filter(Boolean);
    const fullPath = clean.join('/');
    return {
      path: fullPath,
      id: clean[clean.length - 1] || `auto-${Math.random().toString(36).slice(2, 8)}`
    };
  };

  return {
    getFirestore: vi.fn(),
    doc: vi.fn((_dbOrCol: any, ...rest: string[]) => {
      if (_dbOrCol && typeof _dbOrCol === 'object' && _dbOrCol.__isCollection) {
        const id = rest[0] || `auto-game-${Math.random().toString(36).slice(2, 8)}`;
        return makeRef(_dbOrCol.path, id);
      }
      return makeRef(...rest);
    }),
    collection: vi.fn((_db: any, ...rest: string[]) => ({
      __isCollection: true,
      path: rest.filter(Boolean).join('/')
    })),
    query: vi.fn(),
    where: vi.fn(),
    orderBy: vi.fn(),
    limit: vi.fn(),
    onSnapshot: vi.fn(() => () => {}),
    getDocFromServer: vi.fn(async (ref: any) => {
      const data = mockFirestoreState.docs.get(ref.path);
      return {
        exists: () => data !== undefined,
        id: ref.id,
        data: () => data
      };
    }),
    getDoc: vi.fn(async (ref: any) => {
      const data = mockFirestoreState.docs.get(ref.path);
      return {
        exists: () => data !== undefined,
        id: ref.id,
        data: () => data
      };
    }),
    getDocs: vi.fn(async () => ({ docs: [], empty: true, forEach: () => {} })),
    setDoc: vi.fn(async (ref: any, data: any, options?: any) => {
      mockFirestoreState.lastSetCalls.push({ path: ref.path, data, options });
      const prev = mockFirestoreState.docs.get(ref.path) || {};
      mockFirestoreState.docs.set(ref.path, options?.merge ? { ...prev, ...data } : data);
    }),
    updateDoc: vi.fn(async (ref: any, data: any) => {
      mockFirestoreState.lastUpdateCalls.push({ path: ref.path, data });
      const prev = mockFirestoreState.docs.get(ref.path) || {};
      mockFirestoreState.docs.set(ref.path, { ...prev, ...data });
    }),
    deleteDoc: vi.fn(async (ref: any) => {
      mockFirestoreState.docs.delete(ref.path);
    }),
    deleteField: vi.fn(() => '__DELETE_FIELD__'),
    serverTimestamp: vi.fn(() => 'SERVER_TIMESTAMP'),
    increment: vi.fn((n: number) => n),
    writeBatch: vi.fn(() => ({
      set: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      commit: vi.fn(async () => {})
    })),
    collectionGroup: vi.fn(),
    runTransaction: vi.fn(async (_db: any, callback: any) => {
      const tx = {
        get: vi.fn(async (ref: any) => {
          const data = mockFirestoreState.docs.get(ref.path);
          return {
            exists: () => data !== undefined,
            id: ref.id,
            data: () => data
          };
        }),
        set: vi.fn((ref: any, data: any, options?: any) => {
          mockFirestoreState.lastTxSetCalls.push({ path: ref.path, data });
          const prev = mockFirestoreState.docs.get(ref.path) || {};
          mockFirestoreState.docs.set(ref.path, options?.merge ? { ...prev, ...data } : data);
        }),
        update: vi.fn((ref: any, data: any) => {
          mockFirestoreState.lastTxUpdateCalls.push({ path: ref.path, data });
          const prev = mockFirestoreState.docs.get(ref.path) || {};
          mockFirestoreState.docs.set(ref.path, { ...prev, ...data });
        }),
        delete: vi.fn((ref: any) => {
          mockFirestoreState.docs.delete(ref.path);
        })
      };
      return callback(tx);
    })
  };
});

describe('La3ib — Feature Update 1: Profile Pictures, Required Game Details & Cost-Sharing Limits', () => {
  const tHelper = (en: string, _ar?: string) => en;
  const mockDb = { type: 'mock-firestore' } as any;
  const mockUserUid = 'uid_player_123';
  const validD1AvatarUrl = `/api/storage/public/users/${mockUserUid}/1760000000000_profile.jpg`;
  const replacementD1AvatarUrl = `/api/storage/public/users/${mockUserUid}/1760000099999_new_profile.webp`;

  beforeEach(() => {
    vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', 'test-google-maps-key-only');
    mockFirestoreState.docs.clear();
    mockFirestoreState.lastSetCalls.length = 0;
    mockFirestoreState.lastUpdateCalls.length = 0;
    mockFirestoreState.lastTxSetCalls.length = 0;
    mockFirestoreState.lastTxUpdateCalls.length = 0;
    mockAuthUpdateProfile.mockClear();

    _setTestDbInstance(mockDb);
    _setTestAuthInstance({
      currentUser: {
        uid: mockUserUid,
        email: 'player@la3ibkw.com',
        displayName: 'Fahad Al-Mutairi',
        photoURL: null,
        getIdToken: vi.fn(async () => 'mock-firebase-id-token')
      }
    } as any);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  // =========================================================================
  // 1. PROFILE PICTURES (PFP)
  // =========================================================================
  describe('1. Profile Pictures (PFP): Validation, Upload, Persistence, Replacement & Rendering', () => {
    it('accepts D1 relative and la3ibkw.com public avatar URLs while rejecting unsafe/private paths', () => {
      expect(isSafeRenderableAvatarCandidate(validD1AvatarUrl)).toBe(true);
      expect(
        isSafeRenderableAvatarCandidate(`https://la3ibkw.com/api/storage/public/users/${mockUserUid}/1760000000000_pic.webp`)
      ).toBe(true);
      expect(
        isSafeRenderableAvatarCandidate(`https://www.la3ibkw.com/api/storage/public/users/${mockUserUid}/1760000000000_pic.png`)
      ).toBe(true);

      // Must reject path traversal, private booking/support routes, javascript:, and raster data URIs
      expect(isSafeRenderableAvatarCandidate('/api/storage/public/users/../bookings/u1/receipt.jpg')).toBe(false);
      expect(isSafeRenderableAvatarCandidate('/api/storage/download?path=bookings/u1/receipt.jpg')).toBe(false);
      expect(isSafeRenderableAvatarCandidate('/api/storage/public/bookings/u1/receipt.jpg')).toBe(false);
      expect(isSafeRenderableAvatarCandidate('javascript:alert(1)')).toBe(false);
      expect(isSafeRenderableAvatarCandidate('data:image/jpeg;base64,/9j/4AAQSkZJRg==')).toBe(false);

      // Preserves default avatar when no picture was uploaded
      expect(resolvePlayerAvatar({ avatar: '', photoURL: '' })).toBe(DEFAULT_GUEST_AVATAR);
      expect(resolvePlayerAvatar(null)).toBe(DEFAULT_GUEST_AVATAR);
      expect(resolvePlayerAvatar({ avatar: validD1AvatarUrl })).toBe(validD1AvatarUrl);
    });

    it('resolves live player avatars over stale game snapshots using players list or currentUser', () => {
      const staleOrganizer = {
        id: mockUserUid,
        avatar: DEFAULT_GUEST_AVATAR
      };
      const liveUser: UserProfile = {
        ...CURRENT_USER,
        id: mockUserUid,
        avatar: validD1AvatarUrl,
        photoURL: validD1AvatarUrl
      };

      expect(resolveLivePlayerAvatar(staleOrganizer, [], liveUser)).toBe(validD1AvatarUrl);
      expect(resolveLivePlayerAvatar(staleOrganizer, [liveUser], null)).toBe(validD1AvatarUrl);
      expect(resolveLivePlayerAvatar({ id: 'unmatched', avatar: '' }, [], null)).toBe(DEFAULT_GUEST_AVATAR);
    });

    it('uploads a valid profile picture, persists avatar + photoURL in Firestore, and restores it after refresh/sign-in', async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/storage/upload') {
          expect(init?.method).toBe('POST');
          const headers = (init?.headers || {}) as Record<string, string>;
          expect(headers['X-Storage-Category']).toBe('avatar');
          expect(headers['X-Storage-Target-Id']).toBe(mockUserUid);
          return new Response(
            JSON.stringify({
              success: true,
              storagePath: `users/${mockUserUid}/1760000000000_profile.jpg`,
              downloadUrl: validD1AvatarUrl
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ success: false }), { status: 404 });
      });
      vi.stubGlobal('fetch', fetchMock);

      const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])], 'avatar.jpg', {
        type: 'image/jpeg'
      });

      const uploadedUrl = await uploadUserProfilePicture(file, mockUserUid);
      expect(uploadedUrl).toBe(validD1AvatarUrl);
      // Relative D1 path must not be passed to Firebase Auth updateProfile (which rejects relative URLs)
      expect(mockAuthUpdateProfile).not.toHaveBeenCalled();

      // Seed existing user doc & persist updated avatar
      mockFirestoreState.docs.set(`users/${mockUserUid}`, {
        id: mockUserUid,
        name: 'Fahad Al-Mutairi',
        username: 'fahad_kw',
        avatar: DEFAULT_GUEST_AVATAR,
        photoURL: 'https://lh3.googleusercontent.com/stale-old-photo',
        area: 'Mishref',
        favoriteSports: ['Football'],
        skillLevel: 'Intermediate',
        rating: 4.8,
        gamesPlayed: 5,
        gamesOrganized: 1,
        reliabilityScore: 98,
        verified: true,
        canOrganize: true
      });

      await updateUserProfileInFirestore(mockUserUid, { avatar: uploadedUrl });
      const savedDoc = mockFirestoreState.docs.get(`users/${mockUserUid}`);
      expect(savedDoc.avatar).toBe(validD1AvatarUrl);
      expect(savedDoc.photoURL).toBe(validD1AvatarUrl);

      // Simulate page refresh / signing back in: createOrFetchUserProfile must restore persisted D1 avatar
      const restored = await createOrFetchUserProfile({
        uid: mockUserUid,
        email: 'player@la3ibkw.com',
        displayName: 'Fahad Al-Mutairi',
        photoURL: 'https://lh3.googleusercontent.com/stale-google-photo'
      } as any);

      expect(restored.avatar).toBe(validD1AvatarUrl);
      expect(restored.photoURL).toBe(validD1AvatarUrl);
    });

    it('supports replacing an existing PFP atomically (deferReplace keeps old file until Firestore succeeds)', async () => {
      const fetchCalls: Array<{ url: string; method: string; deferReplace?: string }> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method || 'GET';
          if (url === '/api/storage/upload') {
            const headers = (init?.headers || {}) as Record<string, string>;
            fetchCalls.push({ url, method, deferReplace: headers['X-Storage-Defer-Replace'] });
            return new Response(
              JSON.stringify({
                success: true,
                storagePath: `users/${mockUserUid}/1760000099999_new_profile.webp`,
                downloadUrl: replacementD1AvatarUrl
              }),
              { status: 201, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (url === '/api/storage/delete') {
            fetchCalls.push({ url, method });
            return new Response(JSON.stringify({ success: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          return new Response(JSON.stringify({ success: false }), { status: 404 });
        })
      );

      const newFile = new File([new Uint8Array([0x52, 0x49, 0x46, 0x46])], 'new.webp', {
        type: 'image/webp'
      });

      const uploadedReplacement = await uploadUserProfilePicture(newFile, mockUserUid, {
        deferReplace: true
      });
      expect(uploadedReplacement).toBe(replacementD1AvatarUrl);
      expect(fetchCalls[0]).toEqual({ url: '/api/storage/upload', method: 'POST', deferReplace: 'true' });

      // After Firestore update succeeds, old avatar is deleted cleanly
      await deleteUserStorageObject(validD1AvatarUrl);
      expect(fetchCalls[1]).toEqual({ url: '/api/storage/delete', method: 'POST' });
    });

    it('rejects invalid image formats, oversized files, and failed storage uploads with clear errors', async () => {
      const svgFile = new File(['<svg></svg>'], 'evil.svg', { type: 'image/svg+xml' });
      await expect(uploadUserProfilePicture(svgFile, mockUserUid)).rejects.toThrow(
        /unsupported file format|invalid file/i
      );

      const pdfFile = new File(['%PDF-1.4'], 'receipt.pdf', { type: 'application/pdf' });
      await expect(uploadUserProfilePicture(pdfFile, mockUserUid)).rejects.toThrow(
        /unsupported file format|invalid file/i
      );

      const hugeBytes = new Uint8Array(11 * 1024 * 1024);
      const hugeFile = new File([hugeBytes], 'huge.jpg', { type: 'image/jpeg' });
      await expect(uploadUserProfilePicture(hugeFile, mockUserUid)).rejects.toThrow(/10MB/i);

      // Simulate server upload failure (HTTP 500)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(JSON.stringify({ ok: false, error: 'Storage service temporarily unavailable.' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' }
          })
        )
      );

      const validFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'pic.png', {
        type: 'image/png'
      });
      await expect(uploadUserProfilePicture(validFile, mockUserUid)).rejects.toThrow(
        /storage service temporarily unavailable/i
      );
    });

    it('renders the uploaded D1 profile picture across GameCard, GameDetailModal, Header, PlayerProfileModal, and ProfileTab', () => {
      const userWithD1Avatar: UserProfile = {
        ...CURRENT_USER,
        id: mockUserUid,
        name: 'Fahad Al-Mutairi',
        username: 'fahad_kw',
        avatar: validD1AvatarUrl,
        photoURL: validD1AvatarUrl
      };
      const userWithoutAvatar: UserProfile = {
        ...CURRENT_USER,
        id: 'uid_no_avatar',
        name: 'Salem Default',
        username: 'salem_def',
        avatar: '',
        photoURL: ''
      };

      const gameWithStaleSnapshot: Game = {
        ...INITIAL_GAMES[0],
        id: 'game-avatar-test-1',
        organizer: {
          ...userWithD1Avatar,
          avatar: DEFAULT_GUEST_AVATAR // stale snapshot in game doc
        },
        participants: [
          {
            userId: mockUserUid,
            name: userWithD1Avatar.name,
            username: userWithD1Avatar.username,
            avatar: DEFAULT_GUEST_AVATAR, // stale snapshot
            skill: 'Intermediate',
            paymentStatus: 'Paid',
            paidAmountKWD: 0,
            joinedAt: new Date().toISOString(),
            attendanceConfirmed: false
          }
        ],
        participantIds: [mockUserUid]
      };

      mockAppContextValue.current = {
        currentUser: userWithD1Avatar,
        players: [userWithD1Avatar, userWithoutAvatar],
        games: [gameWithStaleSnapshot],
        myGames: [gameWithStaleSnapshot],
        selectedGameForDetail: gameWithStaleSnapshot,
        setSelectedGameForDetail: vi.fn(),
        setSelectedGameForJoin: vi.fn(),
        setSelectedPlayerForProfile: vi.fn(),
        selectedPlayerForProfile: userWithD1Avatar,
        selectedPlayerProfile: userWithD1Avatar,
        setSelectedPlayerProfile: vi.fn(),
        isFollowingUser: () => false,
        isFollowActionLoading: () => false,
        toggleFollowPlayer: vi.fn(),
        getFriendshipStatus: () => 'none',
        isFriendActionLoading: () => false,
        blockedUserIds: new Set<string>(),
        blockedPlayersList: [],
        followersList: [],
        followingList: [],
        friendsList: [],
        blockUser: vi.fn(),
        unblockUser: vi.fn(),
        unblockPlayer: vi.fn(),
        isBlockActionLoading: () => false,
        loadPlayerActivity: vi.fn(),
        profileSubView: 'profile',
        setProfileSubView: vi.fn(),
        getPlayerActivityStats: () => ({
          gamesPlayed: 5,
          gamesOrganized: 1,
          upcomingGames: 1,
          recentGames: []
        }),
        joinGame: vi.fn(),
        leaveGame: vi.fn(),
        cancelGame: vi.fn(),
        sendChatMessage: vi.fn(),
        chats: {},
        submitReport: vi.fn(),
        authStatus: 'authenticated',
        isDemoActive: false,
        setAuthModalOpen: vi.fn(),
        setAuthModalMode: vi.fn(),
        setActiveTab: vi.fn(),
        activeTab: 'discover',
        notifications: [],
        unreadNotificationsCount: 0,
        markAllNotificationsRead: vi.fn(),
        markNotificationRead: vi.fn(),
        setCreateGameModalOpen: vi.fn(),
        setCreateGamePrefill: vi.fn(),
        friendIds: [],
        followingUserIds: [],
        pendingIncomingRequestUserIds: [],
        pendingOutgoingRequestUserIds: [],
        sendFriendRequest: vi.fn(),
        acceptFriendRequest: vi.fn(),
        declineFriendRequest: vi.fn(),
        removeFriend: vi.fn(),
        toggleFollow: vi.fn(),
        getFriendState: () => 'none',
        isSocialActionLoading: () => false,
        isFollowing: () => false,
        getPaymentLinkRequests: () => [],
        updateCurrentUserProfile: vi.fn(),
        firebaseUser: { uid: mockUserUid, email: 'player@la3ibkw.com', emailVerified: true },
        signOutUser: vi.fn(),
        language: 'en',
        setLanguage: vi.fn(),
        themePreference: 'light',
        effectiveTheme: 'light',
        setThemePreference: vi.fn(),
        t: tHelper
      };

      // GameCard must show host's live D1 avatar
      const gameCardHtml = renderToStaticMarkup(<GameCard game={gameWithStaleSnapshot} />);
      expect(gameCardHtml).toContain('data-testid="game-card-organizer-avatar"');
      expect(gameCardHtml).toContain(validD1AvatarUrl);

      // GameDetailModal must resolve live D1 avatar for organizer & participant roster
      const gameDetailHtml = renderToStaticMarkup(<GameDetailModal initialTab="details" />);
      expect(gameDetailHtml).toContain(validD1AvatarUrl);

      // Header must show live D1 avatar
      const headerHtml = renderToStaticMarkup(<Header />);
      expect(headerHtml).toContain(validD1AvatarUrl);

      // PlayerProfileModal must show live D1 avatar
      const playerModalHtml = renderToStaticMarkup(<PlayerProfileModal />);
      expect(playerModalHtml).toContain(validD1AvatarUrl);

      // ProfileTab must show live D1 avatar and preserve DEFAULT_GUEST_AVATAR when user has no photo
      const profileHtml = renderToStaticMarkup(<ProfileTab />);
      expect(profileHtml).toContain(validD1AvatarUrl);
      expect(profileHtml).toContain('data-testid="avatar-file-input"');

      // ProfileTab renders avatar error feedback outside isEditing (verified in component source)
      const profileTabSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/ProfileTab.tsx'),
        'utf-8'
      );
      const errorBannerIdx = profileTabSrc.indexOf('data-testid="profile-avatar-error"');
      const isEditingSectionIdx = profileTabSrc.indexOf('{isEditing && (');
      expect(errorBannerIdx).toBeGreaterThan(-1);
      expect(isEditingSectionIdx).toBeGreaterThan(-1);
      expect(errorBannerIdx).toBeLessThan(isEditingSectionIdx);

      // Default avatar preserved for user without uploaded photo (HTML-encoded SVG data URI)
      mockAppContextValue.current.currentUser = userWithoutAvatar;
      const defaultProfileHtml = renderToStaticMarkup(<ProfileTab />);
      expect(defaultProfileHtml).toContain('data:image/svg+xml');
      expect(defaultProfileHtml).not.toContain(validD1AvatarUrl);
    });
  });

  // =========================================================================
  // 2. REQUIRED GAME DETAILS
  // =========================================================================
  describe('2. Required Game Details: Empty Initial State, Validation, Edit Preservation & Direct-Submit Guard', () => {
    it('initializes Date, Start Time, End Time, Location (Venue, Area, Map), and Max Players as empty/unselected on new game', () => {
      mockAppContextValue.current = {
        createGameModalOpen: true,
        setCreateGameModalOpen: vi.fn(),
        createGamePrefill: null,
        setCreateGamePrefill: vi.fn(),
        createGame: vi.fn(),
        updateGame: vi.fn(),
        players: [],
        currentUser: { ...CURRENT_USER, canOrganize: true },
        firebaseUser: { uid: mockUserUid },
        authStatus: 'authenticated',
        setAuthModalOpen: vi.fn(),
        setAuthModalMode: vi.fn(),
        language: 'en',
        t: tHelper
      };

      const html = renderToStaticMarkup(<CreateGameModal />);

      // Date must be empty (not auto-filled with today)
      expect(html).toMatch(/<input[^>]+id="game-form-date"[^>]+required=""[^>]+value=""/);

      // Start Time and End Time must be empty/unselected
      expect(html).toContain('Select start time');
      expect(html).toContain('Select end time');
      expect(html).toMatch(/<input[^>]+id="game-form-start-time"[^>]+required=""[^>]+value=""/);
      expect(html).toMatch(/<input[^>]+id="game-form-end-time"[^>]+required=""[^>]+value=""/);

      // Court / Venue must be empty (not "Mishref Youth Center Stadium")
      expect(html).toMatch(/<input[^>]+id="game-form-court-name"[^>]+required=""[^>]+value=""/);
      expect(html).not.toContain('value="Mishref Youth Center Stadium"');

      // Area must start unselected with empty placeholder option
      expect(html).toContain('id="game-form-area"');
      expect(html).toContain('Select Kuwait area...');
      expect(html).toContain('<option value="" selected="">Select Kuwait area...</option>');

      // MapLocationPicker must start unselected (no Mishref pin/coordinates)
      expect(html).toContain('No location selected');
      expect(html).not.toContain('29.2731° N');

      // Max Players must be empty/required (not auto-filled with 10)
      expect(html).toMatch(/<input[^>]+id="game-form-max-players"[^>]+required=""[^>]+value=""/);
      expect(html).not.toMatch(/<input[^>]+id="game-form-max-players"[^>]+value="10"/);

      // MapLocationPicker standalone with null value shows unselected state
      const emptyMapHtml = renderToStaticMarkup(
        <MapLocationPicker value={null} onChange={vi.fn()} isLocked={false} />
      );
      expect(emptyMapHtml).toContain('No location selected');
      expect(emptyMapHtml).not.toContain('data-testid="google-map-marker"');
    });

    it('blocks missing required fields with clear per-field messages and accepts valid selections', () => {
      const missingResult = validateRequiredGameDetails(
        {
          date: '',
          startTime: '',
          endTime: '',
          courtName: '   ',
          area: '',
          latitude: null,
          longitude: null,
          maxPlayers: ''
        },
        { requireEndTime: true, requireCoordinates: true, maxPlayersCeiling: 30 }
      );

      expect(missingResult.valid).toBe(false);
      expect(missingResult.errors.date?.en).toMatch(/select a game date/i);
      expect(missingResult.errors.startTime?.en).toMatch(/select a start time/i);
      expect(missingResult.errors.endTime?.en).toMatch(/select an end time/i);
      expect(missingResult.errors.courtName?.en).toMatch(/venue or court name/i);
      expect(missingResult.errors.area?.en).toMatch(/select a kuwait area/i);
      expect(missingResult.errors.location?.en).toMatch(/select a location in kuwait/i);
      expect(missingResult.errors.maxPlayers?.en).toMatch(/maximum number of players/i);

      // Rejects invalid maxPlayers (e.g. 1 or 31 or non-integer)
      const invalidPlayers = validateRequiredGameDetails(
        {
          date: '2026-12-20',
          startTime: '19:00',
          endTime: '20:30',
          courtName: 'Salmiya Court 1',
          area: 'Salmiya',
          latitude: 29.3333,
          longitude: 48.0772,
          maxPlayers: 1
        },
        { requireEndTime: true, requireCoordinates: true, maxPlayersCeiling: 30 }
      );
      expect(invalidPlayers.valid).toBe(false);
      expect(invalidPlayers.errors.maxPlayers?.en).toMatch(/between 2 and 30/i);

      // Accepts complete valid selections
      const validResult = validateRequiredGameDetails(
        {
          date: '2026-12-20',
          startTime: '19:00',
          endTime: '20:30',
          courtName: 'Salmiya Court 1',
          area: 'Salmiya',
          latitude: 29.3333,
          longitude: 48.0772,
          maxPlayers: 10
        },
        { requireEndTime: true, requireCoordinates: true, maxPlayersCeiling: 30 }
      );
      expect(validResult.valid).toBe(true);
      expect(Object.keys(validResult.errors)).toHaveLength(0);
    });

    it('preserves saved Date, Time, Location, and Max Players when editing an existing game', () => {
      const savedGame: Partial<Game> = {
        id: 'existing-game-99',
        title: 'Salmiya Evening Padel',
        sport: 'Padel',
        date: '2026-12-18',
        startTime: '18:30',
        endTime: '20:00',
        courtName: 'Salmiya Sports Club Courts',
        area: 'Salmiya',
        address: 'Coastal Road, Court 2',
        coordinates: { x: 68, y: 44 },
        latitude: 29.3333,
        longitude: 48.0772,
        maxPlayers: 4,
        totalCourtCostKWD: 24,
        pricePerPlayerKWD: 6,
        costSharing: {
          enabled: true,
          methods: ['cash', 'request_link'],
          totalAmountKWD: 24,
          estimatedShare: 6
        }
      };

      mockAppContextValue.current = {
        createGameModalOpen: true,
        setCreateGameModalOpen: vi.fn(),
        createGamePrefill: savedGame,
        setCreateGamePrefill: vi.fn(),
        createGame: vi.fn(),
        updateGame: vi.fn(),
        players: [],
        currentUser: { ...CURRENT_USER, canOrganize: true },
        firebaseUser: { uid: mockUserUid },
        authStatus: 'authenticated',
        setAuthModalOpen: vi.fn(),
        setAuthModalMode: vi.fn(),
        language: 'en',
        t: tHelper
      };

      const html = renderToStaticMarkup(<CreateGameModal />);

      expect(html).toContain('value="2026-12-18"');
      expect(html).toContain('value="18:30"');
      expect(html).toContain('value="20:00"');
      expect(html).toContain('6:30 PM');
      expect(html).toContain('8:00 PM');
      expect(html).toContain('value="Salmiya Sports Club Courts"');
      expect(html).toContain('<option value="Salmiya" selected="">Salmiya</option>');
      expect(html).toContain('29.3333° N, 48.0772° E');
      expect(html).toMatch(/<input[^>]+id="game-form-max-players"[^>]+value="4"/);
      expect(html).toContain('Save Match Settings');
    });

    it('rejects direct createGameInFirestore / updateGameInFirestore calls with missing or cleared required fields', async () => {
      const organizerProfile: UserProfile = {
        ...CURRENT_USER,
        id: mockUserUid,
        canOrganize: true
      };
      const organizerAuth = {
        uid: mockUserUid,
        email: 'player@la3ibkw.com',
        displayName: organizerProfile.name
      } as any;

      const baseCreateInput = {
        address: '',
        latitude: 29.3333,
        longitude: 48.0772,
        isIndoor: false,
        totalCourtCostKWD: 0,
        pricePerPlayerKWD: 0,
        skillLevel: 'Intermediate' as const,
        gender: 'Everyone' as const,
        visibility: 'Public' as const
      };

      // Missing date
      await expect(
        createGameInFirestore(
          {
            ...baseCreateInput,
            title: 'Test Match',
            sport: 'Football',
            date: '',
            startTime: '20:00',
            endTime: '21:30',
            courtName: 'Salmiya Pitch',
            area: 'Salmiya',
            maxPlayers: 10
          },
          organizerAuth,
          organizerProfile
        )
      ).rejects.toThrow(/select a (?:game )?date/i);

      // Missing venue/courtName
      await expect(
        createGameInFirestore(
          {
            ...baseCreateInput,
            title: 'Test Match',
            sport: 'Football',
            date: '2026-12-20',
            startTime: '20:00',
            endTime: '21:30',
            courtName: '  ',
            area: 'Salmiya',
            maxPlayers: 10
          },
          organizerAuth,
          organizerProfile
        )
      ).rejects.toThrow(/venue or court name/i);

      // Missing maxPlayers
      await expect(
        createGameInFirestore(
          {
            ...baseCreateInput,
            title: 'Test Match',
            sport: 'Football',
            date: '2026-12-20',
            startTime: '20:00',
            endTime: '21:30',
            courtName: 'Salmiya Pitch',
            area: 'Salmiya',
            maxPlayers: 0
          },
          organizerAuth,
          organizerProfile
        )
      ).rejects.toThrow(/maximum (?:number of )?players|player count/i);

      // Seed existing game and try clearing required courtName on edit
      mockFirestoreState.docs.set('games/game-edit-guard', {
        id: 'game-edit-guard',
        organizerId: mockUserUid,
        title: 'Existing Match',
        sport: 'Football',
        date: '2026-12-20',
        startTime: '19:00',
        endTime: '20:30',
        courtName: 'Salmiya Pitch',
        area: 'Salmiya',
        maxPlayers: 10,
        totalCourtCostKWD: 15
      });

      await expect(
        updateGameInFirestore('game-edit-guard', { courtName: '   ' }, mockUserUid)
      ).rejects.toThrow(/court name|venue/i);
    });
  });

  // =========================================================================
  // 3. COST-SHARING LIMITS WITH BOOKING CONFIRMATION
  // =========================================================================
  describe('3. Cost-Sharing Limits when Using Booking Confirmation', () => {
    it('accepts amounts equal to or below confirmed venue cost, and rejects amounts above it', () => {
      // Equal to confirmed venue cost -> ACCEPTED
      const equalRes = validateCostSharingAgainstVenueCost({
        costSharingEnabled: true,
        costSharingTotalKWD: 20,
        estimatedShareKWD: 2,
        maxPlayers: 10,
        confirmedVenueCostKWD: 20
      });
      expect(equalRes.valid).toBe(true);
      expect(equalRes.hasConfirmedVenueCost).toBe(true);
      expect(equalRes.maxPermittedAmountKWD).toBe(20);

      // Below confirmed venue cost -> ACCEPTED
      const belowRes = validateCostSharingAgainstVenueCost({
        costSharingEnabled: true,
        costSharingTotalKWD: 12.5,
        estimatedShareKWD: 1.25,
        maxPlayers: 10,
        confirmedVenueCostKWD: 20
      });
      expect(belowRes.valid).toBe(true);
      expect(belowRes.maxPermittedAmountKWD).toBe(20);

      // Above confirmed venue cost -> REJECTED
      const aboveRes = validateCostSharingAgainstVenueCost({
        costSharingEnabled: true,
        costSharingTotalKWD: 25,
        estimatedShareKWD: 2.5,
        maxPlayers: 10,
        confirmedVenueCostKWD: 20
      });
      expect(aboveRes.valid).toBe(false);
      expect(aboveRes.errorEn).toMatch(/cannot exceed the confirmed venue cost of 20\.000 KWD/i);

      // Inflated per-player share (even if total field claims lower) -> REJECTED
      const inflatedShareRes = validateCostSharingAgainstVenueCost({
        costSharingEnabled: true,
        costSharingTotalKWD: 15,
        estimatedShareKWD: 3, // 3 * 10 = 30 > 20
        maxPlayers: 10,
        confirmedVenueCostKWD: 20
      });
      expect(inflatedShareRes.valid).toBe(false);
      expect(inflatedShareRes.errorEn).toMatch(/cannot exceed the confirmed venue cost of 20\.000 KWD/i);

      // No confirmed venue cost -> NO arbitrary maximum invented or applied
      const noConfirmedCostRes = validateCostSharingAgainstVenueCost({
        costSharingEnabled: true,
        costSharingTotalKWD: 150,
        estimatedShareKWD: 15,
        maxPlayers: 10,
        confirmedVenueCostKWD: null
      });
      expect(noConfirmedCostRes.valid).toBe(true);
      expect(noConfirmedCostRes.hasConfirmedVenueCost).toBe(false);
      expect(noConfirmedCostRes.maxPermittedAmountKWD).toBeNull();
      expect(parseConfirmedVenueCostKWD(undefined)).toBeNull();
      expect(parseConfirmedVenueCostKWD('')).toBeNull();
    });

    it('displays max permitted amount clearly, distinguishes no-confirmed-cost case, and revalidates immediately when confirmed cost changes', () => {
      const baseContext = {
        createGameModalOpen: true,
        setCreateGameModalOpen: vi.fn(),
        setCreateGamePrefill: vi.fn(),
        createGame: vi.fn(),
        updateGame: vi.fn(),
        players: [],
        currentUser: { ...CURRENT_USER, canOrganize: true },
        firebaseUser: { uid: mockUserUid },
        authStatus: 'authenticated',
        setAuthModalOpen: vi.fn(),
        setAuthModalMode: vi.fn(),
        language: 'en',
        t: tHelper
      };

      // Case A: Confirmed booking cost = 20 KWD, cost sharing = 20 KWD (valid)
      mockAppContextValue.current = {
        ...baseContext,
        createGamePrefill: {
          linkedBookingId: 'booking-cap-1',
          courtName: 'Salmiya Courts',
          area: 'Salmiya',
          date: '2026-12-20',
          startTime: '19:00',
          endTime: '20:30',
          maxPlayers: 10,
          totalCourtCostKWD: 20,
          confirmedVenueCostKWD: 20,
          costSharing: {
            enabled: true,
            methods: ['cash', 'request_link'],
            totalAmountKWD: 20,
            estimatedShare: 2
          }
        }
      };
      const validCapHtml = renderToStaticMarkup(<CreateGameModal />);
      expect(validCapHtml).toContain('data-testid="confirmed-venue-cost-limit"');
      expect(validCapHtml).toContain('20.000 KWD');
      expect(validCapHtml).toMatch(/<input[^>]+id="game-form-total-cost"[^>]+max="20"/);
      expect(validCapHtml).not.toContain('data-testid="error-costSharingAmount"');
      // Payment-link workflow preserved
      expect(validCapHtml).toContain('Request Link');

      // Case B: Booking confirmation venue cost changes downward from 20 -> 12 KWD while existing cost-sharing amount is 18 KWD
      mockAppContextValue.current = {
        ...baseContext,
        createGamePrefill: {
          id: 'game-reval-1',
          linkedBookingId: 'booking-cap-1',
          courtName: 'Salmiya Courts',
          area: 'Salmiya',
          date: '2026-12-20',
          startTime: '19:00',
          endTime: '20:30',
          maxPlayers: 10,
          totalCourtCostKWD: 18,
          confirmedVenueCostKWD: 12, // lower confirmed venue cost
          costSharing: {
            enabled: true,
            methods: ['cash'],
            totalAmountKWD: 18,
            estimatedShare: 1.8
          }
        }
      };
      const revalidatedHtml = renderToStaticMarkup(<CreateGameModal />);
      expect(revalidatedHtml).toContain('data-testid="confirmed-venue-cost-limit"');
      expect(revalidatedHtml).toContain('12.000 KWD');
      expect(revalidatedHtml).toMatch(/<input[^>]+id="game-form-total-cost"[^>]+max="12"/);
      expect(revalidatedHtml).toContain('data-testid="error-costSharingAmount"');
      expect(revalidatedHtml).toContain('cannot exceed the confirmed venue cost of 12.000 KWD');

      // Case C: No confirmed venue cost attached -> no cap applied, clearly distinguished
      mockAppContextValue.current = {
        ...baseContext,
        createGamePrefill: null
      };
      const noCapHtml = renderToStaticMarkup(<CreateGameModal />);
      expect(noCapHtml).toContain('data-testid="no-confirmed-venue-cost-note"');
      expect(noCapHtml).not.toContain('data-testid="confirmed-venue-cost-limit"');
      expect(noCapHtml).not.toMatch(/<input[^>]+id="game-form-total-cost"[^>]+max="/);
    });

    it('prevents bypassing confirmed venue cost limit via direct Firestore create/update calls', async () => {
      const organizerProfile: UserProfile = {
        ...CURRENT_USER,
        id: mockUserUid,
        canOrganize: true
      };
      const organizerAuth = {
        uid: mockUserUid,
        email: 'player@la3ibkw.com',
        displayName: organizerProfile.name
      } as any;

      // Seed user doc so hosting-limit transaction finds organizer profile cleanly
      mockFirestoreState.docs.set(`users/${mockUserUid}`, {
        id: mockUserUid,
        name: organizerProfile.name,
        username: 'fahad_kw',
        canOrganize: true,
        isAdmin: false
      });

      const basePadelInput = {
        address: 'Shuwaikh Industrial Block 2',
        latitude: 29.3519,
        longitude: 47.9422,
        isIndoor: true,
        skillLevel: 'Intermediate' as const,
        gender: 'Everyone' as const,
        visibility: 'Public' as const
      };

      // Direct createGameInFirestore with costSharing exceeding confirmedVenueCostKWD -> REJECTED
      await expect(
        createGameInFirestore(
          {
            ...basePadelInput,
            title: 'Bypass Attempt Match',
            sport: 'Padel',
            date: '2026-12-22',
            startTime: '19:00',
            endTime: '20:30',
            courtName: 'Padel In Shuwaikh',
            area: 'Shuwaikh',
            maxPlayers: 4,
            confirmedVenueCostKWD: 16,
            totalCourtCostKWD: 24,
            pricePerPlayerKWD: 6,
            costSharing: {
              enabled: true,
              methods: ['cash'],
              totalAmountKWD: 24,
              estimatedShare: 6
            }
          },
          organizerAuth,
          organizerProfile
        )
      ).rejects.toThrow(/cannot exceed the confirmed venue cost.*16\.000 KWD/i);

      // Direct createGameInFirestore with costSharing EQUAL to confirmedVenueCostKWD -> ACCEPTED
      const createdId = await createGameInFirestore(
        {
          ...basePadelInput,
          title: 'Valid Capped Match',
          sport: 'Padel',
          date: '2026-12-22',
          startTime: '19:00',
          endTime: '20:30',
          courtName: 'Padel In Shuwaikh',
          area: 'Shuwaikh',
          maxPlayers: 4,
          confirmedVenueCostKWD: 16,
          totalCourtCostKWD: 16,
          pricePerPlayerKWD: 4,
          costSharing: {
            enabled: true,
            methods: ['cash', 'request_link'],
            totalAmountKWD: 16,
            estimatedShare: 4
          }
        },
        organizerAuth,
        organizerProfile
      );
      const savedGame = mockFirestoreState.docs.get(`games/${createdId}`);
      expect(savedGame).toBeTruthy();
      expect(savedGame.confirmedVenueCostKWD).toBe(16);
      expect(savedGame.totalCourtCostKWD).toBe(16);
      expect(savedGame.costSharing?.totalAmountKWD).toBe(16);

      // Direct updateGameInFirestore trying to raise cost above stored confirmedVenueCostKWD -> REJECTED
      await expect(
        updateGameInFirestore(
          createdId,
          {
            totalCourtCostKWD: 20,
            pricePerPlayerKWD: 5,
            costSharing: {
              enabled: true,
              methods: ['cash'],
              totalAmountKWD: 20,
              estimatedShare: 5
            }
          },
          mockUserUid
        )
      ).rejects.toThrow(/cannot exceed the confirmed venue cost.*16\.000 KWD/i);

      // Direct updateGameInFirestore lowering cost below confirmedVenueCostKWD -> ACCEPTED
      await expect(
        updateGameInFirestore(
          createdId,
          {
            totalCourtCostKWD: 12,
            pricePerPlayerKWD: 3,
            costSharing: {
              enabled: true,
              methods: ['cash'],
              totalAmountKWD: 12,
              estimatedShare: 3
            }
          },
          mockUserUid
        )
      ).resolves.not.toThrow();
    });

    it('enforces confirmed venue cost limit in firestore.rules for both create and organizer updates', () => {
      const rulesContent = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf-8');
      expect(rulesContent).toContain('function hasValidCostSharingLimit(data)');
      expect(rulesContent).toContain('hasValidCostSharingLimit(request.resource.data)');
      expect(rulesContent).toContain('confirmedVenueCostKWD');
    });
  });
});
