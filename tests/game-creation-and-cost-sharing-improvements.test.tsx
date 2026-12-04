import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { CreateGameModal } from '../src/components/CreateGameModal';
import { MapLocationPicker } from '../src/components/MapLocationPicker';
import { CURRENT_USER } from '../src/data/mockData';
import {
  SUPPORTED_SPORTS,
  SUPPORTED_SKILL_LEVELS,
  calculateFlooredPerPlayerShareKWD,
  isEndTimeAfterStartTime,
  hasValidKuwaitLocation,
  validateCostSharing,
  validateGameInput
} from '../src/lib/gameValidation';
import {
  createGameInFirestore,
  updateGameInFirestore,
  adminEditGameInFirestore,
  mapFirestoreDocToGame,
  _setTestDbInstance,
  _setTestAuthInstance
} from '../src/lib/firebase';

const { mockAppContextValue } = vi.hoisted(() => ({
  mockAppContextValue: { current: {} as any }
}));

const { mockFirestoreState } = vi.hoisted(() => ({
  mockFirestoreState: {
    docs: new Map<string, Record<string, any>>(),
    lastSetDoc: null as { path: string; data: Record<string, any> } | null,
    lastUpdatedDoc: null as { path: string; data: Record<string, any> } | null
  }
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
  Marker: (props: any) => (
    <div
      data-testid="google-map-marker"
      data-lat={props.position?.lat}
      data-lng={props.position?.lng}
    />
  ),
  useMap: () => ({
    panTo: vi.fn(),
    setZoom: vi.fn()
  }),
  useMapsLibrary: () => null
}));

vi.mock('firebase/firestore', async () => {
  const actual = await vi.importActual<typeof import('firebase/firestore')>('firebase/firestore');
  return {
    ...actual,
    collection: vi.fn((_db, collectionName) => ({ collection: collectionName })),
    doc: vi.fn((arg1, collectionNameOrId, maybeId) => {
      if (typeof arg1 === 'object' && arg1?.collection && typeof collectionNameOrId === 'string') {
        return {
          collection: arg1.collection,
          id: collectionNameOrId,
          path: `${arg1.collection}/${collectionNameOrId}`
        };
      }
      if (typeof arg1 === 'object' && arg1?.collection && !collectionNameOrId) {
        const autoId = `auto-game-${Date.now()}`;
        return {
          collection: arg1.collection,
          id: autoId,
          path: `${arg1.collection}/${autoId}`
        };
      }
      return {
        collection: collectionNameOrId,
        id: maybeId,
        path: `${collectionNameOrId}/${maybeId}`
      };
    }),
    runTransaction: vi.fn(async (_db, callback) => {
      const mockTx = {
        get: vi.fn(async (docRef: any) => {
          const data = mockFirestoreState.docs.get(docRef.path);
          return {
            exists: () => Boolean(data),
            data: (opts?: any) => (opts ? data : data)
          };
        }),
        set: vi.fn((docRef: any, data: Record<string, any>) => {
          mockFirestoreState.lastSetDoc = { path: docRef.path, data };
          mockFirestoreState.docs.set(docRef.path, data);
        }),
        update: vi.fn((docRef: any, updates: Record<string, any>) => {
          mockFirestoreState.lastUpdatedDoc = { path: docRef.path, data: updates };
          const existing = mockFirestoreState.docs.get(docRef.path) || {};
          mockFirestoreState.docs.set(docRef.path, { ...existing, ...updates });
        }),
        delete: vi.fn((docRef: any) => {
          mockFirestoreState.docs.delete(docRef.path);
        })
      };
      return callback(mockTx);
    }),
    serverTimestamp: vi.fn(() => 'MOCK_SERVER_TIMESTAMP'),
    getDocFromServer: vi.fn(async () => ({ exists: () => false })),
    getDoc: vi.fn(async () => ({ exists: () => false }))
  };
});

function buildContext(overrides: Record<string, any> = {}) {
  return {
    createGameModalOpen: true,
    setCreateGameModalOpen: vi.fn(),
    createGamePrefill: null,
    setCreateGamePrefill: vi.fn(),
    createGame: vi.fn(),
    updateGame: vi.fn(),
    players: [],
    currentUser: { ...CURRENT_USER, id: 'host-uid-1', uid: 'host-uid-1', canOrganize: true },
    firebaseUser: { uid: 'host-uid-1', displayName: 'Host User', email: 'host@la3ib.kw' },
    authStatus: 'authenticated',
    setAuthModalOpen: vi.fn(),
    setAuthModalMode: vi.fn(),
    language: 'en',
    t: (en: string, _ar?: string) => en,
    hostingLimitRecord: null,
    serverTimeOffsetMs: 0,
    refreshServerTimeOffset: vi.fn().mockResolvedValue(0),
    ...overrides
  };
}

describe('La3ib — Game Creation Requirements & Cost-Sharing Improvements', () => {
  beforeEach(() => {
    mockFirestoreState.docs.clear();
    mockFirestoreState.lastSetDoc = null;
    mockFirestoreState.lastUpdatedDoc = null;
    mockAppContextValue.current = buildContext();
  });

  describe('1. New Games Have No Preselected Defaults & Retain Values When Editing', () => {
    it('starts empty/unselected for all 9 required fields and renders no fake Mishref pin on new games', () => {
      mockAppContextValue.current = buildContext({ createGamePrefill: null });
      const html = renderToStaticMarkup(<CreateGameModal />);

      expect(html).toContain('noValidate');
      // 1. Game name empty
      expect(html).toMatch(/id="game-form-title"[^>]*value=""/);
      // 2. Sport unselected
      expect(html).toContain('Select sport');
      expect(html).not.toMatch(/<option value="Football" selected/);
      // 3. Skill level unselected (no Intermediate default)
      expect(html).toContain('Select skill level');
      expect(html).not.toMatch(/<option value="Intermediate" selected/);
      // 4. Date empty
      expect(html).toMatch(/id="game-form-date"[^>]*value=""/);
      // 5 & 6. Start & end time unselected
      expect(html).toContain('Select start time');
      expect(html).toContain('Select end time');
      // 7. Venue/court name empty
      expect(html).toMatch(/id="game-form-court-name"[^>]*value=""/);
      // 8. Map location unselected (no fake Mishref coordinates or marker)
      expect(html).toContain('No location selected');
      expect(html).not.toContain('29.2731');
      expect(html).not.toContain('google-map-marker');
      // 9. Max players empty
      expect(html).toContain('Select players (2-30)');
      expect(html).toMatch(/id="game-form-max-players"[^>]*value=""/);
    });

    it('MapLocationPicker starts without a pin or Mishref fallback when value is null', () => {
      const html = renderToStaticMarkup(
        <MapLocationPicker
          value={null}
          onChange={vi.fn()}
          error="Please select the exact location on the Kuwait map."
        />
      );
      expect(html).toContain('No location selected');
      expect(html).not.toContain('google-map-marker');
      expect(html).not.toContain('29.2731');
      expect(html).toContain('game-form-error-mapLocation');
      expect(html).toContain('Please select the exact location on the Kuwait map.');
    });

    it('retains all saved values without resetting when editing an existing game', () => {
      mockAppContextValue.current = buildContext({
        createGamePrefill: {
          id: 'existing-game-99',
          title: 'Shuwaikh Padel Night',
          sport: 'Padel',
          skillLevel: 'Advanced',
          date: '2026-12-20',
          startTime: '19:30',
          endTime: '21:00',
          courtName: 'Padel In Shuwaikh',
          area: 'Shuwaikh',
          coordinates: { x: 42, y: 38 },
          latitude: 29.3519,
          longitude: 47.9422,
          locationLabel: 'Padel In Shuwaikh',
          maxPlayers: 4,
          totalCourtCostKWD: 24,
          confirmedVenueCostKWD: 24,
          pricePerPlayerKWD: 6,
          costSharing: {
            enabled: true,
            methods: ['cash', 'request_link'],
            estimatedShare: 6,
            currency: 'KWD'
          }
        }
      });

      const html = renderToStaticMarkup(<CreateGameModal />);
      expect(html).toContain('Shuwaikh Padel Night');
      expect(html).toContain('2026-12-20');
      expect(html).toContain('7:30 PM');
      expect(html).toContain('9:00 PM');
      expect(html).toContain('Padel In Shuwaikh');
      expect(html).toContain('29.3519° N, 47.9422° E');
      expect(html).toContain('google-map-marker');
      expect(html).toContain('value="4"');
      expect(html).toContain('Confirmed Venue Cost (Max Limit)');
      expect(html).toContain('24.000 KWD');
      expect(html).toContain('6.000 KWD');
    });
  });

  describe('2. Shared Validation Rules: Required Fields, End Time > Start Time & Kuwait Bounds', () => {
    const validBase = {
      title: 'Evening Football',
      sport: 'Football',
      skillLevel: 'Intermediate',
      date: '2026-12-22',
      startTime: '19:00',
      endTime: '20:30',
      courtName: 'Yarmouk Pitch',
      latitude: 29.31,
      longitude: 47.98,
      maxPlayers: 10
    };

    it('rejects every missing required field with specific inline field error messages', () => {
      const result = validateGameInput({});
      expect(result.valid).toBe(false);
      expect(result.errors.title).toBeDefined();
      expect(result.errors.sport).toBeDefined();
      expect(result.errors.skillLevel).toBeDefined();
      expect(result.errors.date).toBeDefined();
      expect(result.errors.startTime).toBeDefined();
      expect(result.errors.endTime).toBeDefined();
      expect(result.errors.courtName).toBeDefined();
      expect(result.errors.mapLocation).toBeDefined();
      expect(result.errors.maxPlayers).toBeDefined();
    });

    it('enforces existing sports and skill levels without inventing categories', () => {
      expect(SUPPORTED_SPORTS).toEqual([
        'Football',
        'Padel',
        'Basketball',
        'Volleyball',
        'Tennis',
        'Badminton',
        'Other'
      ]);
      expect(SUPPORTED_SKILL_LEVELS).toEqual([
        'Beginner',
        'Casual',
        'Intermediate',
        'Advanced',
        'Competitive',
        'Any level'
      ]);

      const invalidSport = validateGameInput({ ...validBase, sport: 'Cricket' });
      expect(invalidSport.valid).toBe(false);
      expect(invalidSport.errors.sport).toBeDefined();

      const invalidSkill = validateGameInput({ ...validBase, skillLevel: 'Pro Legend' });
      expect(invalidSkill.valid).toBe(false);
      expect(invalidSkill.errors.skillLevel).toBeDefined();
    });

    it('rejects endTime equal to or earlier than startTime', () => {
      expect(isEndTimeAfterStartTime('19:00', '19:00')).toBe(false);
      expect(isEndTimeAfterStartTime('20:00', '19:00')).toBe(false);
      expect(isEndTimeAfterStartTime('19:00', '19:01')).toBe(true);

      const equalTime = validateGameInput({ ...validBase, startTime: '20:00', endTime: '20:00' });
      expect(equalTime.valid).toBe(false);
      expect(equalTime.errors.endTime).toMatch(/later than start time/i);

      const earlierEnd = validateGameInput({ ...validBase, startTime: '21:00', endTime: '20:00' });
      expect(earlierEnd.valid).toBe(false);
      expect(earlierEnd.errors.endTime).toMatch(/later than start time/i);
    });

    it('rejects missing coordinates and coordinates outside Kuwait', () => {
      expect(hasValidKuwaitLocation(null)).toBe(false);
      expect(hasValidKuwaitLocation({ latitude: 25.2048, longitude: 55.2708 })).toBe(false); // Dubai
      expect(hasValidKuwaitLocation({ latitude: 51.5074, longitude: -0.1278 })).toBe(false); // London
      expect(hasValidKuwaitLocation({ latitude: 29.3759, longitude: 47.9774 })).toBe(true); // Kuwait City

      const outsideKuwait = validateGameInput({
        ...validBase,
        latitude: 25.2048,
        longitude: 55.2708
      });
      expect(outsideKuwait.valid).toBe(false);
      expect(outsideKuwait.errors.mapLocation).toMatch(/within kuwait/i);
    });
  });

  describe('3. Floored Cost Sharing, Confirmed Venue Cost Ceiling & No Arbitrary Cap Without Booking', () => {
    it('floors uneven per-player shares to 3 decimal KWD so total collected never exceeds venue cost', () => {
      const share10by3 = calculateFlooredPerPlayerShareKWD(10, 3);
      expect(share10by3).toBe(3.333);
      expect(Number((share10by3 * 3).toFixed(3))).toBe(9.999);
      expect(share10by3 * 3).toBeLessThanOrEqual(10);

      const share20by6 = calculateFlooredPerPlayerShareKWD(20, 6);
      expect(share20by6).toBe(3.333);
      expect(share20by6 * 6).toBeLessThanOrEqual(20);

      const share25by4 = calculateFlooredPerPlayerShareKWD(25, 4);
      expect(share25by4).toBe(6.25);

      // Dynamic recalculation when maxPlayers changes
      expect(calculateFlooredPerPlayerShareKWD(10, 2)).toBe(5);
      expect(calculateFlooredPerPlayerShareKWD(10, 4)).toBe(2.5);
    });

    it('rejects totalCourtCostKWD or player shares exceeding confirmedVenueCostKWD', () => {
      const overCeiling = validateCostSharing({
        enabled: true,
        totalCourtCostKWD: 25,
        confirmedVenueCostKWD: 20,
        maxPlayers: 10,
        methods: ['cash']
      });
      expect(overCeiling.valid).toBe(false);
      expect(overCeiling.errors.totalCourtCostKWD).toMatch(/cannot exceed the confirmed venue cost/i);

      const overShareTotal = validateCostSharing({
        enabled: true,
        totalCourtCostKWD: 10,
        confirmedVenueCostKWD: 10,
        pricePerPlayerKWD: 3.334, // Rounded up -> 10.002 > 10.000
        maxPlayers: 3,
        methods: ['cash']
      });
      expect(overShareTotal.valid).toBe(false);
      expect(overShareTotal.errors.totalCourtCostKWD).toMatch(/cannot exceed/i);

      const exactValid = validateCostSharing({
        enabled: true,
        totalCourtCostKWD: 10,
        confirmedVenueCostKWD: 10,
        pricePerPlayerKWD: calculateFlooredPerPlayerShareKWD(10, 3),
        maxPlayers: 3,
        methods: ['request_link']
      });
      expect(exactValid.valid).toBe(true);
    });

    it('imposes no arbitrary cost limit when confirmedVenueCostKWD is absent and informs host in UI', () => {
      const noBookingHighCost = validateCostSharing({
        enabled: true,
        totalCourtCostKWD: 85,
        confirmedVenueCostKWD: undefined,
        maxPlayers: 10,
        methods: ['cash']
      });
      expect(noBookingHighCost.valid).toBe(true);

      mockAppContextValue.current = buildContext({ createGamePrefill: null });
      const html = renderToStaticMarkup(<CreateGameModal />);
      expect(html).toContain('data-testid="no-confirmed-venue-cost-notice"');
      expect(html).toContain('No confirmed venue cost available');
    });

    it('renders confirmedVenueCostKWD max limit banner, floored share, and over-ceiling error in UI', () => {
      mockAppContextValue.current = buildContext({
        createGamePrefill: {
          id: 'game-ceiling-ui',
          title: 'Padel Ceiling Test',
          sport: 'Padel',
          skillLevel: 'Intermediate',
          date: '2026-12-22',
          startTime: '20:00',
          endTime: '21:30',
          courtName: 'Shuwaikh Arena',
          latitude: 29.3519,
          longitude: 47.9422,
          maxPlayers: 3,
          confirmedVenueCostKWD: 10,
          totalCourtCostKWD: 10,
          costSharing: {
            enabled: true,
            methods: ['cash', 'request_link']
          }
        }
      });

      const validHtml = renderToStaticMarkup(<CreateGameModal />);
      expect(validHtml).toContain('data-testid="confirmed-venue-cost-banner"');
      expect(validHtml).toContain('Confirmed Venue Cost (Max Limit)');
      expect(validHtml).toContain('10.000 KWD');
      expect(validHtml).toContain('3.333 KWD');
      expect(validHtml).toContain('Max collected: 9.999 KWD');

      // Now simulate host attempting totalCourtCostKWD > confirmedVenueCostKWD
      mockAppContextValue.current = buildContext({
        createGamePrefill: {
          id: 'game-ceiling-exceeded',
          title: 'Over Limit Match',
          sport: 'Padel',
          skillLevel: 'Intermediate',
          date: '2026-12-22',
          startTime: '20:00',
          endTime: '21:30',
          courtName: 'Shuwaikh Arena',
          latitude: 29.3519,
          longitude: 47.9422,
          maxPlayers: 3,
          confirmedVenueCostKWD: 10,
          totalCourtCostKWD: 15,
          costSharing: {
            enabled: true,
            methods: ['cash']
          }
        }
      });
      const invalidHtml = renderToStaticMarkup(<CreateGameModal />);
      expect(invalidHtml).toContain('game-form-error-totalCourtCostKWD');
      expect(invalidHtml).toContain('cannot exceed the confirmed venue cost (10.000 KWD)');
    });

    it('derives confirmedVenueCostKWD only from server booking extraction and prevents review-edit spoofing', () => {
      const modalSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/CreateGameModal.tsx'),
        'utf-8'
      );
      expect(modalSrc).toContain('serverVerifiedBookingCostKWD');
      expect(modalSrc).toContain('const authoritativeVenueCost = serverVerifiedBookingCostKWD;');
      expect(modalSrc).toContain('setConfirmedVenueCostKWD(authoritativeVenueCost);');
      expect(modalSrc).toContain('setServerVerifiedBookingCostKWD(undefined);');
    });
  });

  describe('4. Backend / Firestore Transaction Validation & Enforcement (src/lib/firebase.ts)', () => {
    const mockDb = { type: 'mock-firestore' } as any;
    const mockAuth = { currentUser: { uid: 'host-uid-1' } } as any;
    const mockFirebaseUser = {
      uid: 'host-uid-1',
      displayName: 'Kuwait Host',
      email: 'host@la3ib.kw'
    } as any;

    beforeEach(() => {
      _setTestDbInstance(mockDb);
      _setTestAuthInstance(mockAuth);
      mockFirestoreState.docs.set('users/host-uid-1', {
        uid: 'host-uid-1',
        canOrganize: true,
        isBanned: false
      });
    });

    it('rejects createGameInFirestore calls missing required fields, bad times, or non-Kuwait coordinates', async () => {
      const validPayload = {
        id: 'game-valid-check',
        title: 'Kuwait City 5v5',
        sport: 'Football',
        skillLevel: 'Intermediate',
        date: '2026-12-25',
        startTime: '19:00',
        endTime: '20:30',
        courtName: 'Kuwait City Arena',
        area: 'Kuwait City',
        address: 'Block 3',
        isIndoor: true,
        maxPlayers: 10,
        totalCourtCostKWD: 20,
        pricePerPlayerKWD: 2,
        gender: 'Everyone',
        visibility: 'Public',
        latitude: 29.3759,
        longitude: 47.9774
      };

      // Missing skillLevel
      await expect(
        createGameInFirestore({ ...validPayload, skillLevel: '' }, mockFirebaseUser)
      ).rejects.toThrow(/skill level/i);

      // End time <= start time
      await expect(
        createGameInFirestore({ ...validPayload, startTime: '20:00', endTime: '19:00' }, mockFirebaseUser)
      ).rejects.toThrow(/later than start time/i);

      // Missing coordinates (must not fallback to fake Mishref coords)
      await expect(
        createGameInFirestore(
          { ...validPayload, latitude: undefined, longitude: undefined, coordinates: undefined },
          mockFirebaseUser
        )
      ).rejects.toThrow(/kuwait map/i);

      // Outside Kuwait (London)
      await expect(
        createGameInFirestore(
          { ...validPayload, latitude: 51.5074, longitude: -0.1278 },
          mockFirebaseUser
        )
      ).rejects.toThrow(/within kuwait/i);

      // Cost > confirmedVenueCostKWD
      await expect(
        createGameInFirestore(
          {
            ...validPayload,
            confirmedVenueCostKWD: 15,
            totalCourtCostKWD: 20,
            pricePerPlayerKWD: 2,
            costSharing: { enabled: true, methods: ['cash', 'request_link'] }
          },
          mockFirebaseUser
        )
      ).rejects.toThrow(/confirmed venue cost/i);

      // Inflated per-player price that would collect more than confirmed venue cost
      await expect(
        createGameInFirestore(
          {
            ...validPayload,
            maxPlayers: 3,
            confirmedVenueCostKWD: 10,
            totalCourtCostKWD: 10,
            pricePerPlayerKWD: 3.334,
            costSharing: { enabled: true, methods: ['request_link'] }
          },
          mockFirebaseUser
        )
      ).rejects.toThrow(/cannot exceed/i);
    });

    it('persists floored per-player share and confirmedVenueCostKWD in createGameInFirestore & mapFirestoreDocToGame', async () => {
      const gameId = await createGameInFirestore(
        {
          id: 'game-floored-1',
          title: 'Padel 3-Player Split',
          sport: 'Padel',
          skillLevel: 'Competitive',
          date: '2026-12-25',
          startTime: '18:00',
          endTime: '19:30',
          courtName: 'Salmiya Courts',
          area: 'Salmiya',
          address: 'Coastal Road',
          isIndoor: false,
          maxPlayers: 3,
          totalCourtCostKWD: 10,
          confirmedVenueCostKWD: 10,
          pricePerPlayerKWD: 3.333,
          gender: 'Everyone',
          visibility: 'Public',
          latitude: 29.3333,
          longitude: 48.0772,
          costSharing: {
            enabled: true,
            methods: ['cash', 'request_link'],
            estimatedShare: 3.333,
            currency: 'KWD'
          }
        },
        mockFirebaseUser
      );

      expect(gameId).toBe('game-floored-1');
      const saved = mockFirestoreState.docs.get(`games/${gameId}`);
      expect(saved).toBeDefined();
      expect(saved?.confirmedVenueCostKWD).toBe(10);
      expect(saved?.pricePerPlayerKWD).toBe(3.333);
      expect(saved?.costSharing?.estimatedShare).toBe(3.333);
      expect(saved?.costSharing?.methods).toEqual(['cash', 'request_link']);

      const mapped = mapFirestoreDocToGame(gameId, saved!);
      expect(mapped.confirmedVenueCostKWD).toBe(10);
      expect(mapped.pricePerPlayerKWD).toBe(3.333);
      expect(mapped.skillLevel).toBe('Competitive');
    });

    it('revalidates and recalculates floored share on updateGameInFirestore & adminEditGameInFirestore', async () => {
      mockFirestoreState.docs.set('games/game-edit-1', {
        id: 'game-edit-1',
        organizerId: 'host-uid-1',
        title: 'Editable Match',
        sport: 'Padel',
        skillLevel: 'Casual',
        date: '2026-12-25',
        startTime: '18:00',
        endTime: '19:30',
        courtName: 'Salmiya Courts',
        area: 'Salmiya',
        latitude: 29.3333,
        longitude: 48.0772,
        coordinates: { x: 68, y: 44 },
        maxPlayers: 4,
        totalCourtCostKWD: 10,
        confirmedVenueCostKWD: 10,
        pricePerPlayerKWD: 2.5,
        status: 'Open',
        participants: [{ userId: 'host-uid-1' }],
        costSharing: {
          enabled: true,
          methods: ['cash'],
          estimatedShare: 2.5,
          currency: 'KWD'
        }
      });

      // Reject cost above stored confirmedVenueCostKWD
      await expect(
        updateGameInFirestore('game-edit-1', { totalCourtCostKWD: 15 }, 'host-uid-1')
      ).rejects.toThrow(/confirmed venue cost/i);

      // Reject endTime <= startTime
      await expect(
        updateGameInFirestore('game-edit-1', { endTime: '17:30' }, 'host-uid-1')
      ).rejects.toThrow(/later than start time/i);

      // Reject outside-Kuwait coordinates
      await expect(
        updateGameInFirestore('game-edit-1', { latitude: 25.2, longitude: 55.27 }, 'host-uid-1')
      ).rejects.toThrow(/within kuwait/i);

      // Dynamically recalculate floored share when maxPlayers changes from 4 -> 3 (10 / 3 = 3.333)
      const updated = await updateGameInFirestore('game-edit-1', { maxPlayers: 3 }, 'host-uid-1');
      expect(updated.pricePerPlayerKWD).toBe(3.333);
      expect(updated.costSharing?.estimatedShare).toBe(3.333);

      // Clearing confirmedVenueCostKWD (booking removed) removes limit cleanly
      const unlocked = await updateGameInFirestore(
        'game-edit-1',
        { confirmedVenueCostKWD: null as any, totalCourtCostKWD: 25 },
        'host-uid-1'
      );
      expect(unlocked.confirmedVenueCostKWD).toBeUndefined();
      expect(unlocked.pricePerPlayerKWD).toBe(8.333);

      // Admin edit enforces time & Kuwait coordinate checks as well
      await expect(
        adminEditGameInFirestore('game-edit-1', { endTime: '17:00' }, 'admin-1')
      ).rejects.toThrow(/later than start time/i);
      await expect(
        adminEditGameInFirestore('game-edit-1', { latitude: 51.5, longitude: -0.1 }, 'admin-1')
      ).rejects.toThrow(/within kuwait/i);
    });
  });
});
