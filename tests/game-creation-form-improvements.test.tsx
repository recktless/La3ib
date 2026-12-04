// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { CreateGameModal } from '../src/components/CreateGameModal';
import {
  createGameInFirestore,
  updateGameInFirestore,
  _setTestDbInstance,
  _setTestAuthInstance,
} from '../src/lib/firebase';
import {
  validateGameForm,
  validateCostSharingLimit,
  parseConfirmedVenueCostKWD,
  computeFlooredShareKWD,
  SUPPORTED_SPORTS,
  SUPPORTED_SKILL_LEVELS,
} from '../src/lib/gameValidation';
import { CURRENT_USER } from '../src/data/mockData';
import type { ExtractedBookingData, Game } from '../src/types';

// Polyfill missing jsdom APIs for React & WheelTimePickerModal
if (typeof Element !== 'undefined' && !Element.prototype.scrollTo) {
  Element.prototype.scrollTo = vi.fn() as any;
}
if (typeof URL !== 'undefined' && !URL.createObjectURL) {
  URL.createObjectURL = vi.fn(() => 'blob:mock-booking-preview');
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { mockAppContextValue, mockMapClickHandlers } = vi.hoisted(() => ({
  mockAppContextValue: { current: {} as any },
  mockMapClickHandlers: { list: [] as Array<(e: any) => void> },
}));

vi.mock('../src/context/AppContext', () => ({
  useApp: () => mockAppContextValue.current,
}));

vi.mock('../src/lib/mapsConfig', () => ({
  getGoogleMapsApiKey: () => 'test-google-maps-key-for-vitest',
  isGoogleMapsKeyConfigured: () => true,
  resolveGoogleMapsApiKey: (k?: string) => (k ? k.trim() : ''),
}));

vi.mock('@vis.gl/react-google-maps', () => ({
  APIProvider: ({ children }: any) => <div data-testid="google-maps-api-provider">{children}</div>,
  Map: (props: any) => (
    <div data-testid="mock-google-map">
      <button
        type="button"
        data-testid="simulate-map-click-kuwait"
        onClick={() => {
          for (const cb of mockMapClickHandlers.list) {
            cb({ latLng: { lat: () => 29.3333, lng: () => 48.0772 } });
          }
        }}
      >
        Pick Salmiya on Map
      </button>
      {props.children}
    </div>
  ),
  Marker: (props: any) => (
    <div
      data-testid="mock-marker"
      data-position={JSON.stringify(props.position)}
      data-draggable={String(props.draggable)}
    />
  ),
  useMap: () => ({
    panTo: vi.fn(),
    setZoom: vi.fn(),
    addListener: vi.fn((event: string, cb: (e: any) => void) => {
      if (event === 'click') {
        mockMapClickHandlers.list.push(cb);
      }
      return { remove: vi.fn() };
    }),
  }),
  useMapsLibrary: () => null,
}));

const firestoreStore = new Map<string, any>();

vi.mock('firebase/firestore', () => ({
  doc: vi.fn((_dbOrCol, ...segments: string[]) => {
    const joined =
      typeof _dbOrCol?.path === 'string'
        ? `${_dbOrCol.path}/${segments[0] || 'auto-game-id'}`
        : segments.join('/');
    return { id: segments[segments.length - 1] || 'auto-game-id', path: joined };
  }),
  collection: vi.fn((_db, name: string) => ({ path: name })),
  runTransaction: vi.fn(async (_db, callback) => {
    const tx = {
      get: vi.fn(async (docRef: { path: string }) => {
        const stored = firestoreStore.get(docRef.path);
        return {
          exists: () => stored !== undefined,
          data: () => stored,
        };
      }),
      set: vi.fn((docRef: { path: string }, data: any) => {
        firestoreStore.set(docRef.path, data);
      }),
      update: vi.fn((docRef: { path: string }, data: any) => {
        const existing = firestoreStore.get(docRef.path) || {};
        firestoreStore.set(docRef.path, { ...existing, ...data });
      }),
      delete: vi.fn((docRef: { path: string }) => {
        firestoreStore.delete(docRef.path);
      }),
    };
    return callback(tx);
  }),
  serverTimestamp: vi.fn(() => 'MOCK_SERVER_TIMESTAMP'),
  getDoc: vi.fn(async (docRef: { path: string }) => {
    const stored = firestoreStore.get(docRef.path);
    return {
      exists: () => stored !== undefined,
      data: () => stored,
    };
  }),
  getDocFromServer: vi.fn(async (docRef: { path: string }) => {
    const stored = firestoreStore.get(docRef.path);
    return {
      exists: () => stored !== undefined,
      data: () => stored,
    };
  }),
  setDoc: vi.fn(async (docRef: { path: string }, data: any) => {
    firestoreStore.set(docRef.path, data);
  }),
  updateDoc: vi.fn(async (docRef: { path: string }, data: any) => {
    const existing = firestoreStore.get(docRef.path) || {};
    firestoreStore.set(docRef.path, { ...existing, ...data });
  }),
  deleteDoc: vi.fn(async () => {}),
  deleteField: vi.fn(() => '__DELETE__'),
  query: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  onSnapshot: vi.fn(),
  getDocs: vi.fn(async () => ({ empty: true, docs: [] })),
  writeBatch: vi.fn(),
  increment: vi.fn(),
  collectionGroup: vi.fn(),
  getFirestore: vi.fn(),
}));

vi.mock('firebase/storage', () => ({
  getStorage: vi.fn(() => ({ type: 'mock-storage' })),
  ref: vi.fn((_storage, p: string) => ({ fullPath: p })),
  uploadBytes: vi.fn(async () => ({})),
  getDownloadURL: vi.fn(async () => 'https://storage.example/mock-booking.png'),
  deleteObject: vi.fn(async () => {}),
}));

const setInputValue = (el: HTMLInputElement | HTMLSelectElement, val: string) => {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  descriptor?.set?.call(el, val);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
};

describe('Game Creation Form Improvements & Cost-Sharing Enforcement', () => {
  let container: HTMLDivElement;
  let root: Root;

  const tHelper = (en: string, _ar: string) => en;

  const setupContext = (overrides: Record<string, any> = {}) => {
    mockAppContextValue.current = {
      createGameModalOpen: true,
      setCreateGameModalOpen: vi.fn(),
      createGamePrefill: null,
      setCreateGamePrefill: vi.fn(),
      createGame: vi.fn(async () => {}),
      updateGame: vi.fn(async () => {}),
      players: [],
      currentUser: { ...CURRENT_USER, canOrganize: true },
      firebaseUser: {
        uid: 'user-organizer',
        getIdToken: vi.fn(async () => 'mock-id-token'),
      },
      authStatus: 'authenticated',
      setAuthModalOpen: vi.fn(),
      setAuthModalMode: vi.fn(),
      language: 'en',
      t: tHelper,
      hostingLimitRecord: null,
      serverTimeOffsetMs: 0,
      refreshServerTimeOffset: vi.fn(),
      ...overrides,
    };
  };

  const renderModal = async () => {
    await act(async () => {
      root.render(<CreateGameModal />);
    });
  };

  const submitForm = async () => {
    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
  };

  const selectTimesViaPicker = async () => {
    const startBtn = container.querySelector('button[aria-label="Open start time picker"]') as HTMLButtonElement;
    await act(async () => {
      startBtn.click();
    });
    const setTimeBtns = Array.from(container.querySelectorAll('button')).filter(b => b.textContent?.includes('Set Time'));
    await act(async () => {
      setTimeBtns[setTimeBtns.length - 1].click();
    });

    const endBtn = container.querySelector('button[aria-label="Open end time picker"]') as HTMLButtonElement;
    await act(async () => {
      endBtn.click();
    });
    const endSetTimeBtns = Array.from(container.querySelectorAll('button')).filter(b => b.textContent?.includes('Set Time'));
    // Toggle AM/PM to AM inside end time picker if default is 8:00 PM so start != end
    const amOptions = Array.from(container.querySelectorAll('[role="option"]')).filter(el => el.textContent?.trim() === 'AM');
    if (amOptions.length > 0) {
      await act(async () => {
        (amOptions[amOptions.length - 1] as HTMLElement).click();
      });
    }
    await act(async () => {
      endSetTimeBtns[endSetTimeBtns.length - 1].click();
    });
  };

  const uploadAndApplyBooking = async (extracted: ExtractedBookingData) => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.includes('/api/storage/upload')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            storagePath: 'bookings/user-organizer/1700000000000-receipt.png',
            fileName: 'receipt.png',
            mimeType: 'image/png',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({ success: true, extraction: extracted }),
      };
    }) as any;

    const bookingAccordionBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.getAttribute('aria-controls') === 'section-booking-content'
    ) as HTMLButtonElement;
    if (bookingAccordionBtn.getAttribute('aria-expanded') !== 'true') {
      await act(async () => {
        bookingAccordionBtn.click();
      });
    }

    const fileInput = container.querySelector('[data-testid="booking-file-input"]') as HTMLInputElement;
    const mockFile = new File(['booking-receipt'], 'receipt.png', { type: 'image/png' });
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [mockFile],
    });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // Wait for async FileReader + fetch to resolve
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 40));
    });

    const applyBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent?.includes('Apply to Game')
    ) as HTMLButtonElement;
    expect(applyBtn).toBeTruthy();
    await act(async () => {
      applyBtn.click();
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockMapClickHandlers.list = [];
    firestoreStore.clear();
    _setTestAuthInstance({
      currentUser: {
        uid: 'user-organizer',
        email: 'org@example.com',
        emailVerified: true,
        getIdToken: vi.fn(async () => 'mock-id-token'),
      },
    } as any);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    setupContext();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  describe('1. Empty / Unselected Initial Values on New Game Creation', () => {
    it('starts all 7 required fields empty/unselected with required (*) markers and no default marker pin', async () => {
      await renderModal();

      const sportSelect = container.querySelector('#game-form-sport') as HTMLSelectElement;
      const skillSelect = container.querySelector('#game-form-skill-level') as HTMLSelectElement;
      const dateInput = container.querySelector('#game-form-date') as HTMLInputElement;
      const startTimeInput = container.querySelector('#game-form-start-time') as HTMLInputElement;
      const endTimeInput = container.querySelector('#game-form-end-time') as HTMLInputElement;
      const courtNameInput = container.querySelector('#game-form-court-name') as HTMLInputElement;
      const maxPlayersInput = container.querySelector('#game-form-max-players') as HTMLInputElement;
      const mapPicker = container.querySelector('[data-testid="map-location-picker"]') as HTMLElement;
      const marker = container.querySelector('[data-testid="mock-marker"]');

      expect(sportSelect.value).toBe('');
      expect(skillSelect.value).toBe('');
      expect(dateInput.value).toBe('');
      expect(startTimeInput.value).toBe('');
      expect(endTimeInput.value).toBe('');
      expect(courtNameInput.value).toBe('');
      expect(maxPlayersInput.value).toBe('');
      expect(mapPicker.getAttribute('data-has-selection')).toBe('false');
      expect(marker).toBeNull();
      expect(container.textContent).toContain('No location selected');
      expect(container.textContent).toContain('Select start time');
      expect(container.textContent).toContain('Select end time');

      // Ensure supported sports & skill levels use only existing options
      const sportOptions = Array.from(sportSelect.options).map(o => o.value).filter(Boolean);
      const skillOptions = Array.from(skillSelect.options).map(o => o.value).filter(Boolean);
      expect(sportOptions).toEqual([...SUPPORTED_SPORTS]);
      expect(skillOptions).toEqual([...SUPPORTED_SKILL_LEVELS]);

      // All required labels marked with *
      const text = container.textContent || '';
      expect(text).toContain('Sport *');
      expect(text).toContain('Skill Level *');
      expect(text).toContain('Date *');
      expect(text).toContain('Start Time *');
      expect(text).toContain('End Time *');
      expect(text).toContain('Court / Venue *');
      expect(text).toContain('Location & Coordinates *');
      expect(text).toContain('Max Players *');
    });
  });

  describe('2. Required-Field Validation & Auto-Expanding Collapsed Sections', () => {
    it('blocks submission on blank form, displays field errors, and auto-expands collapsed sections containing errors', async () => {
      await renderModal();

      // Collapse all expanded sections manually before submitting
      for (const ctrl of [
        'section-basics-content',
        'section-datetime-content',
        'section-location-content',
        'section-players-content',
      ]) {
        const btn = container.querySelector(`button[aria-controls="${ctrl}"]`) as HTMLButtonElement;
        await act(async () => {
          btn.click();
        });
        expect(btn.getAttribute('aria-expanded')).toBe('false');
      }

      await submitForm();

      expect(mockAppContextValue.current.createGame).not.toHaveBeenCalled();

      // All 4 sections with errors should automatically re-expand
      for (const ctrl of [
        'section-basics-content',
        'section-datetime-content',
        'section-location-content',
        'section-players-content',
      ]) {
        const btn = container.querySelector(`button[aria-controls="${ctrl}"]`) as HTMLButtonElement;
        expect(btn.getAttribute('aria-expanded')).toBe('true');
      }

      // Field-level error messages displayed next to every missing field
      expect(container.querySelector('[data-testid="error-title"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="error-sport"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="error-skillLevel"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="error-date"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="error-startTime"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="error-endTime"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="error-courtName"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="error-location"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="error-maxPlayers"]')).toBeTruthy();
    });

    it('blocks submission individually for each missing required field and allows submission once all 7 are selected', async () => {
      await renderModal();

      // Fill title + 6 of the 7 required fields, leaving skillLevel unselected
      await act(async () => {
        setInputValue(container.querySelector('#game-form-title') as HTMLInputElement, 'Friday Salmiya Padel');
        setInputValue(container.querySelector('#game-form-sport') as HTMLSelectElement, 'Padel');
        setInputValue(container.querySelector('#game-form-date') as HTMLInputElement, '2026-12-20');
        setInputValue(container.querySelector('#game-form-court-name') as HTMLInputElement, 'Salmiya Padel Club');
        setInputValue(container.querySelector('#game-form-max-players') as HTMLInputElement, '4');
        (container.querySelector('[data-testid="simulate-map-click-kuwait"]') as HTMLButtonElement).click();
      });
      await selectTimesViaPicker();

      // Missing skillLevel blocks submission
      await submitForm();
      expect(mockAppContextValue.current.createGame).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="error-skillLevel"]')?.textContent).toContain(
        'Please select a skill level'
      );

      // Now select skillLevel and submit
      await act(async () => {
        setInputValue(container.querySelector('#game-form-skill-level') as HTMLSelectElement, 'Intermediate');
      });
      await submitForm();

      expect(mockAppContextValue.current.createGame).toHaveBeenCalledTimes(1);
      const payload = mockAppContextValue.current.createGame.mock.calls[0][0];
      expect(payload.sport).toBe('Padel');
      expect(payload.skillLevel).toBe('Intermediate');
      expect(payload.date).toBe('2026-12-20');
      expect(payload.startTime).toBeTruthy();
      expect(payload.endTime).toBeTruthy();
      expect(payload.endTime).not.toBe(payload.startTime);
      expect(payload.courtName).toBe('Salmiya Padel Club');
      expect(payload.latitude).toBe(29.3333);
      expect(payload.longitude).toBe(48.0772);
      expect(payload.maxPlayers).toBe(4);
    });
  });

  describe('3. Editing Existing & Legacy Games Compatibility', () => {
    it('preserves saved date, times, location, player count, sport, and skill level without forcing reselection (even without confirmedVenueCostKWD)', async () => {
      const legacyExistingGame: Partial<Game> = {
        id: 'legacy-game-100',
        title: 'Tuesday Kuwait City Football',
        sport: 'Football',
        skillLevel: 'Competitive',
        date: '2026-12-22',
        startTime: '19:00',
        endTime: '20:30',
        courtName: 'Shaab Pitch',
        area: 'Shaab',
        address: 'Gulf Road',
        coordinates: { x: 60, y: 42 },
        latitude: 29.365,
        longitude: 48.025,
        maxPlayers: 14,
        totalCourtCostKWD: 28,
        pricePerPlayerKWD: 2,
        costSharing: { enabled: true, methods: ['cash'], method: 'cash', estimatedShare: 2 },
      };

      setupContext({ createGamePrefill: legacyExistingGame });
      await renderModal();

      expect((container.querySelector('#game-form-sport') as HTMLSelectElement).value).toBe('Football');
      expect((container.querySelector('#game-form-skill-level') as HTMLSelectElement).value).toBe('Competitive');
      expect((container.querySelector('#game-form-date') as HTMLInputElement).value).toBe('2026-12-22');
      expect((container.querySelector('#game-form-start-time') as HTMLInputElement).value).toBe('19:00');
      expect((container.querySelector('#game-form-end-time') as HTMLInputElement).value).toBe('20:30');
      expect((container.querySelector('#game-form-court-name') as HTMLInputElement).value).toBe('Shaab Pitch');
      expect((container.querySelector('#game-form-max-players') as HTMLInputElement).value).toBe('14');
      expect(container.querySelector('[data-testid="mock-marker"]')).toBeTruthy();

      await submitForm();

      expect(mockAppContextValue.current.updateGame).toHaveBeenCalledTimes(1);
      const [gameId, updates] = mockAppContextValue.current.updateGame.mock.calls[0];
      expect(gameId).toBe('legacy-game-100');
      expect(updates.confirmedVenueCostKWD).toBeNull();
      expect(updates.maxPlayers).toBe(14);
      expect(updates.totalCourtCostKWD).toBe(28);
    });
  });

  describe('4. Automatic Cost-Sharing Limit from Booking Confirmation', () => {
    it('allows cost sharing below or equal to confirmed venue cost, and blocks above confirmed venue cost (including collapsed section auto-expand)', async () => {
      await renderModal();

      // Upload and apply booking confirmation with confirmed price = 20.000 KWD
      await uploadAndApplyBooking({
        venueName: 'Argan Bedaya',
        courtName: 'Argan Bedaya Pitch 1',
        sport: 'Football',
        date: '2026-12-25',
        startTime: '18:00',
        endTime: '19:30',
        area: 'Sabah Al-Salem',
        totalPriceKWD: 20,
      });

      // Fill missing skillLevel and maxPlayers (must still be explicitly chosen)
      await act(async () => {
        setInputValue(container.querySelector('#game-form-title') as HTMLInputElement, 'Verified Booking Match');
        setInputValue(container.querySelector('#game-form-skill-level') as HTMLSelectElement, 'Intermediate');
        setInputValue(container.querySelector('#game-form-max-players') as HTMLInputElement, '10');
      });

      // Open Cost Sharing accordion to inspect confirmed venue cost limit banner
      const costAccordionBtn = container.querySelector(
        'button[aria-controls="section-cost-sharing-content"]'
      ) as HTMLButtonElement;
      await act(async () => {
        costAccordionBtn.click();
      });

      const limitBanner = container.querySelector('[data-testid="confirmed-venue-cost-limit"]');
      expect(limitBanner?.textContent).toContain('20.000 KWD');

      // Unlock Total Court Cost to test below / equal / above confirmed venue cost
      const unlockCostBtn = Array.from(container.querySelectorAll('#section-cost-sharing-content button')).find(
        b => b.textContent?.includes('Unlock')
      ) as HTMLButtonElement;
      await act(async () => {
        unlockCostBtn.click();
      });

      const totalCostInput = container.querySelector('#game-form-total-cost') as HTMLInputElement;
      expect(totalCostInput.max).toBe('20');

      const costToggle = container.querySelector(
        'input[type="checkbox"][aria-label="Split the cost with players"]'
      ) as HTMLInputElement;
      await act(async () => {
        costToggle.click();
      });

      // 4a. Above confirmed venue cost (25 > 20): collapse Cost Sharing section to test auto-expand + block
      await act(async () => {
        setInputValue(totalCostInput, '25');
      });
      await act(async () => {
        costAccordionBtn.click(); // collapse
      });
      expect(costAccordionBtn.getAttribute('aria-expanded')).toBe('false');

      await submitForm();

      expect(mockAppContextValue.current.createGame).not.toHaveBeenCalled();
      expect(costAccordionBtn.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector('[data-testid="error-totalCourtCostKWD"]')?.textContent).toContain(
        'cannot exceed the confirmed venue cost (20.000 KWD)'
      );

      // 4b. Below confirmed venue cost (15 < 20): succeeds
      await act(async () => {
        setInputValue(totalCostInput, '15');
      });
      await submitForm();

      expect(mockAppContextValue.current.createGame).toHaveBeenCalledTimes(1);
      expect(mockAppContextValue.current.createGame.mock.calls[0][0].confirmedVenueCostKWD).toBe(20);
      expect(mockAppContextValue.current.createGame.mock.calls[0][0].totalCourtCostKWD).toBe(15);
    });

    it('allows cost sharing equal to confirmed venue cost even with repeating decimal splits (floored share)', async () => {
      setupContext({
        createGamePrefill: {
          title: 'Repeating Split Match',
          sport: 'Padel',
          skillLevel: 'Casual',
          date: '2026-12-26',
          startTime: '17:00',
          endTime: '18:30',
          courtName: 'Padel In Shuwaikh',
          area: 'Shuwaikh',
          coordinates: { x: 45, y: 40 },
          latitude: 29.3519,
          longitude: 47.9422,
          linkedBookingId: 'lib-101',
          totalCourtCostKWD: 10,
          confirmedVenueCostKWD: 10,
        },
      });
      await renderModal();

      await act(async () => {
        setInputValue(container.querySelector('#game-form-max-players') as HTMLInputElement, '6');
      });
      const costToggle = container.querySelector(
        'input[type="checkbox"][aria-label="Split the cost with players"]'
      ) as HTMLInputElement;
      await act(async () => {
        costToggle.click();
      });

      // 10 / 6 floored = 1.666 -> 1.666 * 6 = 9.996 <= 10.000 (not 1.667 * 6 = 10.002!)
      expect(computeFlooredShareKWD(10, 6)).toBe(1.666);

      await submitForm();
      expect(mockAppContextValue.current.createGame).toHaveBeenCalledTimes(1);
      const created = mockAppContextValue.current.createGame.mock.calls[0][0];
      expect(created.totalCourtCostKWD).toBe(10);
      expect(created.pricePerPlayerKWD).toBe(1.666);
      expect(created.costSharing.totalAmountKWD).toBe(10);
      expect(created.costSharing.estimatedShare).toBe(1.666);
    });

    it('recalculates limit and immediately revalidates existing cost when booking confirmation changes or is removed', async () => {
      await renderModal();

      // Enter manual cost 18.000 first
      await act(async () => {
        const costAccordionBtn = container.querySelector(
          'button[aria-controls="section-cost-sharing-content"]'
        ) as HTMLButtonElement;
        costAccordionBtn.click();
      });
      const totalCostInput = container.querySelector('#game-form-total-cost') as HTMLInputElement;
      await act(async () => {
        setInputValue(totalCostInput, '18');
      });

      // Attach booking 1 with confirmed cost = 20 KWD -> 18 <= 20 (valid)
      await uploadAndApplyBooking({
        venueName: 'Shuwaikh Padel',
        courtName: 'Shuwaikh Court 1',
        sport: 'Padel',
        date: '2026-12-27',
        startTime: '18:00',
        endTime: '19:00',
        area: 'Shuwaikh',
        totalPriceKWD: 20,
      });
      expect(totalCostInput.value).toBe('18');
      expect(totalCostInput.max).toBe('20');
      expect(container.querySelector('[data-testid="error-totalCourtCostKWD"]')).toBeNull();

      // Replace booking with booking 2 whose confirmed cost = 15 KWD -> existing 18 immediately invalid!
      await uploadAndApplyBooking({
        venueName: 'Shuwaikh Padel',
        courtName: 'Shuwaikh Court 2',
        sport: 'Padel',
        date: '2026-12-27',
        startTime: '18:00',
        endTime: '19:00',
        area: 'Shuwaikh',
        totalPriceKWD: 15,
      });
      expect(totalCostInput.max).toBe('15');
      expect(container.querySelector('[data-testid="error-totalCourtCostKWD"]')?.textContent).toContain(
        '15.000 KWD'
      );

      // Remove booking -> cap removed & existing 18 KWD becomes valid again immediately!
      const removeBtn = container.querySelector('button[title="Remove Booking"]') as HTMLButtonElement;
      await act(async () => {
        removeBtn.click();
      });
      expect(totalCostInput.getAttribute('max')).toBeNull();
      expect(container.querySelector('[data-testid="error-totalCourtCostKWD"]')).toBeNull();
    });

    it('does not invent a 0 cap when booking confirmation lacks a verified venue price', async () => {
      await renderModal();

      await uploadAndApplyBooking({
        venueName: 'Salwa Sports Center',
        courtName: 'Salwa Pitch B',
        sport: 'Football',
        date: '2026-12-28',
        startTime: '20:00',
        endTime: '21:00',
        area: 'Salwa',
        totalPriceKWD: null,
      });

      const costAccordionBtn = container.querySelector(
        'button[aria-controls="section-cost-sharing-content"]'
      ) as HTMLButtonElement;
      await act(async () => {
        costAccordionBtn.click();
      });

      expect(container.querySelector('[data-testid="no-confirmed-venue-cost-limit"]')?.textContent).toContain(
        'No confirmed venue-cost limit is available'
      );
      const totalCostInput = container.querySelector('#game-form-total-cost') as HTMLInputElement;
      expect(totalCostInput.getAttribute('max')).toBeNull();
      expect(totalCostInput.disabled).toBe(false);

      // User can freely enter 15 KWD and submit without an artificial 0 cap blocking them
      await act(async () => {
        setInputValue(container.querySelector('#game-form-title') as HTMLInputElement, 'No-Price Booking Match');
        setInputValue(container.querySelector('#game-form-skill-level') as HTMLSelectElement, 'Casual');
        setInputValue(container.querySelector('#game-form-max-players') as HTMLInputElement, '10');
        setInputValue(totalCostInput, '15');
      });

      await submitForm();
      expect(mockAppContextValue.current.createGame).toHaveBeenCalledTimes(1);
      const submitted = mockAppContextValue.current.createGame.mock.calls[0][0];
      expect(submitted.confirmedVenueCostKWD).toBeNull();
      expect(submitted.totalCourtCostKWD).toBe(15);
    });
  });

  describe('5. Backend Service & Firestore Rules Enforcement', () => {
    const mockDb = { type: 'mock-firestore' } as any;
    const mockAuth = { currentUser: { uid: 'org-1' } } as any;
    const mockOrganizer = {
      uid: 'org-1',
      displayName: 'Organizer One',
      email: 'org@example.com',
    } as any;

    const baseValidInput = {
      title: 'Kuwait City Match',
      sport: 'Football' as const,
      skillLevel: 'Intermediate' as const,
      date: '2026-12-29',
      startTime: '19:00',
      endTime: '20:30',
      courtName: 'Shaab Pitch',
      area: 'Shaab' as const,
      address: '',
      isIndoor: false,
      gender: 'Everyone' as const,
      visibility: 'Public' as const,
      latitude: 29.365,
      longitude: 48.025,
      coordinates: { x: 60, y: 42 },
      maxPlayers: 10,
      totalCourtCostKWD: 20,
      pricePerPlayerKWD: 2,
      confirmedVenueCostKWD: 20,
      costSharing: {
        enabled: true,
        totalAmountKWD: 20,
        estimatedShare: 2,
        methods: ['cash' as const],
        method: 'cash' as const,
      },
    };

    beforeEach(() => {
      _setTestDbInstance(mockDb);
      _setTestAuthInstance(mockAuth);
      firestoreStore.clear();
    });

    it('rejects direct createGameInFirestore calls with missing required fields or cost above confirmedVenueCostKWD', async () => {
      await expect(
        createGameInFirestore({ ...baseValidInput, sport: '' as any }, mockOrganizer, {}, 1)
      ).rejects.toThrow(/sport/i);

      await expect(
        createGameInFirestore({ ...baseValidInput, skillLevel: '' as any }, mockOrganizer, {}, 1)
      ).rejects.toThrow(/skill level/i);

      await expect(
        createGameInFirestore({ ...baseValidInput, date: '' }, mockOrganizer, {}, 1)
      ).rejects.toThrow(/date/i);

      await expect(
        createGameInFirestore({ ...baseValidInput, startTime: '' }, mockOrganizer, {}, 1)
      ).rejects.toThrow(/start time/i);

      await expect(
        createGameInFirestore({ ...baseValidInput, endTime: '19:00' }, mockOrganizer, {}, 1)
      ).rejects.toThrow(/end time/i);

      await expect(
        createGameInFirestore(
          { ...baseValidInput, latitude: undefined, longitude: undefined, coordinates: undefined },
          mockOrganizer,
          {},
          1
        )
      ).rejects.toThrow(/location/i);

      await expect(
        createGameInFirestore({ ...baseValidInput, maxPlayers: 1 }, mockOrganizer, {}, 1)
      ).rejects.toThrow(/player count/i);

      // Reject totalCourtCostKWD > confirmedVenueCostKWD
      await expect(
        createGameInFirestore(
          { ...baseValidInput, totalCourtCostKWD: 25, confirmedVenueCostKWD: 20 },
          mockOrganizer,
          {},
          1
        )
      ).rejects.toThrow(/cannot exceed the confirmed venue cost/i);

      // Reject pricePerPlayerKWD * maxPlayers > confirmedVenueCostKWD
      await expect(
        createGameInFirestore(
          {
            ...baseValidInput,
            totalCourtCostKWD: 20,
            pricePerPlayerKWD: 2.5,
            maxPlayers: 10,
            confirmedVenueCostKWD: 20,
          },
          mockOrganizer,
          {},
          1
        )
      ).rejects.toThrow(/cannot exceed the confirmed venue cost/i);

      // Reject costSharing.totalAmountKWD > confirmedVenueCostKWD
      await expect(
        createGameInFirestore(
          {
            ...baseValidInput,
            totalCourtCostKWD: 15,
            costSharing: {
              ...baseValidInput.costSharing,
              totalAmountKWD: 22,
            },
            confirmedVenueCostKWD: 20,
          },
          mockOrganizer,
          {},
          1
        )
      ).rejects.toThrow(/cannot exceed the confirmed venue cost/i);
    });

    it('rejects direct updateGameInFirestore attempts to raise cost sharing above stored confirmedVenueCostKWD or strip confirmedVenueCostKWD without replacing booking', async () => {
      firestoreStore.set('games/game-cap-1', {
        id: 'game-cap-1',
        organizerId: 'org-1',
        title: 'Protected Cap Game',
        sport: 'Football',
        skillLevel: 'Intermediate',
        date: '2026-12-29',
        startTime: '19:00',
        endTime: '20:30',
        courtName: 'Shaab Pitch',
        area: 'Shaab',
        latitude: 29.365,
        longitude: 48.025,
        coordinates: { x: 60, y: 42 },
        maxPlayers: 10,
        totalCourtCostKWD: 20,
        pricePerPlayerKWD: 2,
        confirmedVenueCostKWD: 20,
        bookingConfirmationUrl: 'https://storage.example/receipt-1.png',
        status: 'Open',
        participants: [{ userId: 'org-1' }],
        participantIds: ['org-1'],
      });

      await expect(
        updateGameInFirestore('game-cap-1', { totalCourtCostKWD: 25 }, 'org-1')
      ).rejects.toThrow(/cannot exceed the confirmed venue cost/i);

      await expect(
        updateGameInFirestore('game-cap-1', { confirmedVenueCostKWD: null }, 'org-1')
      ).rejects.toThrow(/cannot be increased without uploading a new booking confirmation/i);

      // Valid reduction succeeds
      const updated = await updateGameInFirestore(
        'game-cap-1',
        { totalCourtCostKWD: 15, pricePerPlayerKWD: 1.5 },
        'org-1'
      );
      expect(updated.totalCourtCostKWD).toBe(15);
      expect(updated.confirmedVenueCostKWD).toBe(20);
    });

    it('verifies helper parsing never invents 0 cap for missing/null confirmed prices and firestore.rules enforces server-side rules', () => {
      expect(parseConfirmedVenueCostKWD(null)).toBeNull();
      expect(parseConfirmedVenueCostKWD(undefined)).toBeNull();
      expect(parseConfirmedVenueCostKWD('')).toBeNull();
      expect(parseConfirmedVenueCostKWD('invalid')).toBeNull();
      expect(parseConfirmedVenueCostKWD(0)).toBe(0);
      expect(parseConfirmedVenueCostKWD('18.5')).toBe(18.5);

      expect(
        validateCostSharingLimit({
          confirmedVenueCostKWD: null,
          totalCourtCostKWD: 30,
          pricePerPlayerKWD: 3,
          maxPlayers: 10,
        }).valid
      ).toBe(true);

      expect(
        validateGameForm({
          title: 'Test',
          sport: 'Football',
          skillLevel: 'Intermediate',
          date: '2026-12-30',
          startTime: '20:00',
          endTime: '21:30',
          courtName: 'Pitch',
          area: 'Mishref',
          hasSelectedLocation: true,
          latitude: 29.2731,
          longitude: 48.0536,
          maxPlayers: 10,
          totalCourtCostKWD: 10,
          pricePerPlayerKWD: 1,
          confirmedVenueCostKWD: 10,
          costSharingEnabled: true,
          costSharingMethods: ['cash'],
        }).valid
      ).toBe(true);

      const rulesSource = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf-8');
      expect(rulesSource).toContain('function hasValidCostSharingLimit(data)');
      expect(rulesSource).toContain('confirmedVenueCostKWD');
      expect(rulesSource).toContain('hasValidCostSharingLimit(request.resource.data)');
      expect(rulesSource).toContain('request.resource.data.sport in');
      expect(rulesSource).toContain('request.resource.data.skillLevel in');
    });
  });
});
