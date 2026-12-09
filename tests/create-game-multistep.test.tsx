// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CreateGameModal } from '../src/components/CreateGameModal';
import { GameCard } from '../src/components/GameCard';
import { validateGameInput, isEndTimeAfterStartTime, isOvernightTimeRange } from '../src/lib/gameValidation';
import { computeKuwaitGameEndMs } from '../src/lib/gameLifecycle';
import { formatTimeRange12Hour, Game } from '../src/types';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { mockAppContext } = vi.hoisted(() => ({
  mockAppContext: { current: {} as any }
}));

vi.mock('../src/context/AppContext', () => ({
  useApp: () => mockAppContext.current
}));

vi.mock('../src/lib/firebase', () => ({
  uploadBookingConfirmation: vi.fn(),
  deleteBookingConfirmation: vi.fn()
}));

// Interactive mock for MapLocationPicker so tests can simulate both search-selected venues and pin-only actions
vi.mock('../src/components/MapLocationPicker', () => ({
  MapLocationPicker: ({
    onChange,
    onClearVenue,
    value,
    error,
    requireSearchSelection,
    hasSelectedVenue
  }: any) => (
    <div
      data-testid="mock-map-location-picker"
      data-require-search={String(Boolean(requireSearchSelection))}
      data-has-selected-venue={String(Boolean(hasSelectedVenue))}
    >
      <button
        type="button"
        data-testid="mock-select-search-venue"
        onClick={() =>
          onChange({
            coordinates: { x: 52, y: 48 },
            latitude: 29.275,
            longitude: 48.061,
            locationLabel: 'Block 4, Mishref, Kuwait',
            area: 'Mishref',
            placeName: 'Mishref Padel Club',
            placeAddress: 'Block 4, Mishref, Kuwait',
            placeId: 'place-mishref-padel',
            source: 'search'
          })
        }
      >
        Select Mishref Padel Club (Search)
      </button>
      <button
        type="button"
        data-testid="mock-drop-pin-only"
        onClick={() =>
          onChange({
            coordinates: { x: 55, y: 45 },
            latitude: 29.335,
            longitude: 48.078,
            locationLabel: 'Salmiya, Kuwait',
            area: 'Salmiya',
            source: 'pin'
          })
        }
      >
        Drop Pin Only
      </button>
      <button
        type="button"
        data-testid="mock-adjust-pin-after-search"
        onClick={() =>
          onChange({
            coordinates: { x: 53, y: 49 },
            latitude: 29.2762,
            longitude: 48.0625,
            locationLabel: 'Block 4, Mishref, Kuwait',
            area: 'Mishref',
            source: 'pin'
          })
        }
      >
        Adjust Pin After Search
      </button>
      {onClearVenue && (
        <button type="button" data-testid="mock-clear-search" onClick={onClearVenue}>
          Clear Search
        </button>
      )}
      {value && (
        <span data-testid="mock-map-coords">
          {value.latitude},{value.longitude}
        </span>
      )}
      {error && <p data-testid="mock-map-error">{error}</p>}
    </div>
  )
}));

// Simple controllable mock for WheelTimePickerModal so tests can choose arbitrary start/end times
vi.mock('../src/components/WheelTimePickerModal', () => ({
  WheelTimePickerModal: ({ isOpen, onClose, onChange, title }: any) => {
    if (!isOpen) return null;
    const isStart = String(title).toLowerCase().includes('start');
    const prefix = isStart ? 'start' : 'end';
    return (
      <div data-testid={`mock-time-picker-${prefix}`}>
        <button
          type="button"
          data-testid={`pick-${prefix}-2000`}
          onClick={() => {
            onChange('20:00');
            onClose();
          }}
        >
          20:00
        </button>
        <button
          type="button"
          data-testid={`pick-${prefix}-1800`}
          onClick={() => {
            onChange('18:00');
            onClose();
          }}
        >
          18:00
        </button>
        <button
          type="button"
          data-testid={`pick-${prefix}-2200`}
          onClick={() => {
            onChange('22:00');
            onClose();
          }}
        >
          22:00
        </button>
        <button
          type="button"
          data-testid={`pick-${prefix}-2300`}
          onClick={() => {
            onChange('23:00');
            onClose();
          }}
        >
          23:00
        </button>
        <button
          type="button"
          data-testid={`pick-${prefix}-0100`}
          onClick={() => {
            onChange('01:00');
            onClose();
          }}
        >
          01:00
        </button>
      </div>
    );
  }
}));

function setInputValue(input: HTMLInputElement, value: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function getFutureDateYMD(daysAhead = 5): string {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

describe('Create Game 4-Page Flow — Updated Page 2 (Start/End Time) & Page 3 (Google Maps Venue Search)', () => {
  let container: HTMLDivElement;
  let root: Root;

  const createGameMock = vi.fn();
  const updateGameMock = vi.fn();
  const setCreateGameModalOpenMock = vi.fn();
  const setCreateGamePrefillMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    createGameMock.mockResolvedValue(undefined);
    updateGameMock.mockResolvedValue(undefined);

    mockAppContext.current = {
      createGameModalOpen: true,
      setCreateGameModalOpen: setCreateGameModalOpenMock,
      createGamePrefill: null,
      setCreateGamePrefill: setCreateGamePrefillMock,
      createGame: createGameMock,
      updateGame: updateGameMock,
      players: [],
      currentUser: { id: 'host-1', uid: 'host-1', name: 'Host User', canOrganize: true, isAdmin: false },
      firebaseUser: { uid: 'host-1', getIdToken: vi.fn().mockResolvedValue('tok') },
      authStatus: 'authenticated',
      setAuthModalOpen: vi.fn(),
      setAuthModalMode: vi.fn(),
      language: 'en',
      t: (en: string, _ar: string) => en,
      hostingLimitRecord: null,
      serverTimeOffsetMs: 0,
      refreshServerTimeOffset: vi.fn()
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  const renderModal = async () => {
    await act(async () => {
      root.render(<CreateGameModal />);
    });
  };

  const completeStep1 = async (title = 'Evening Padel Match') => {
    const padelCard = container.querySelector('[data-testid="sport-card-padel"]') as HTMLButtonElement;
    await act(async () => {
      padelCard.click();
    });
    const titleInput = container.querySelector('#game-form-title') as HTMLInputElement;
    await act(async () => {
      setInputValue(titleInput, title);
    });
    const nextBtn = container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement;
    await act(async () => {
      nextBtn.click();
    });
  };

  const pickFutureDateOnStep2 = async () => {
    const futureDate = getFutureDateYMD(5);
    const nativeDateInput = container.querySelector('#game-form-date') as HTMLInputElement;
    await act(async () => {
      setInputValue(nativeDateInput, futureDate);
    });
    return futureDate;
  };

  it('1. Page 1 blocks Next without sport/title and advances cleanly once valid', async () => {
    await renderModal();

    expect(container.querySelector('[data-testid="create-game-step-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="create-game-step-counter"]')?.textContent).toContain('Step 1 of 4');

    const nextBtn = container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement;
    await act(async () => {
      nextBtn.click();
    });

    // Still on Step 1 with validation errors
    expect(container.querySelector('[data-testid="create-game-step-1"]')).not.toBeNull();
    expect(container.querySelector('#game-form-error-sport')).not.toBeNull();
    expect(container.querySelector('#game-form-error-title')).not.toBeNull();

    await completeStep1('Friday Padel Session');
    expect(container.querySelector('[data-testid="create-game-step-2"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="create-game-step-counter"]')?.textContent).toContain('Step 2 of 4');
  });

  it('2. Page 2 removes all duration presets/inputs, shows independent Start & End times, and validates time ordering', async () => {
    await renderModal();
    await completeStep1('Sunset Football');

    // No duration presets, custom duration input, or duration text anywhere on Page 2
    expect(container.querySelector('[data-testid="duration-preset-60"]')).toBeNull();
    expect(container.querySelector('[data-testid="duration-preset-90"]')).toBeNull();
    expect(container.querySelector('[data-testid="duration-preset-120"]')).toBeNull();
    expect(container.querySelector('[data-testid="custom-duration-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="selected-duration-display"]')).toBeNull();
    expect(container.textContent).not.toMatch(/duration|90 minutes|120 minutes|1 hour/i);

    // Calendar date picker + Start Time + End Time buttons are present
    expect(container.querySelector('[data-testid="calendar-date-picker"]')).not.toBeNull();
    const startBtn = container.querySelector('[data-testid="start-time-picker-btn"]') as HTMLButtonElement;
    const endBtn = container.querySelector('[data-testid="end-time-picker-btn"]') as HTMLButtonElement;
    expect(startBtn).not.toBeNull();
    expect(endBtn).not.toBeNull();

    await pickFutureDateOnStep2();

    // Choose Start = 20:00, End = 20:00 (equal -> invalid)
    await act(async () => {
      startBtn.click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-start-2000"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      endBtn.click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-end-2000"]') as HTMLButtonElement).click();
    });

    const nextBtn = container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement;
    await act(async () => {
      nextBtn.click();
    });
    expect(container.querySelector('[data-testid="create-game-step-2"]')).not.toBeNull();
    expect(container.querySelector('#game-form-error-endTime')).not.toBeNull();

    // Choose End = 18:00 (earlier same-day evening time -> invalid)
    await act(async () => {
      endBtn.click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-end-1800"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      nextBtn.click();
    });
    expect(container.querySelector('[data-testid="create-game-step-2"]')).not.toBeNull();
    expect(container.querySelector('#game-form-error-endTime')).not.toBeNull();

    // Choose valid same-day End = 22:00 -> advances cleanly to Step 3
    await act(async () => {
      endBtn.click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-end-2200"]') as HTMLButtonElement).click();
    });

    const summary = container.querySelector('[data-testid="selected-schedule-summary"]');
    expect(summary?.textContent).toContain('8:00 PM');
    expect(summary?.textContent).toContain('10:00 PM');
    expect(summary?.textContent).not.toMatch(/hour|min|duration/i);

    await act(async () => {
      nextBtn.click();
    });
    expect(container.querySelector('[data-testid="create-game-step-3"]')).not.toBeNull();
  });

  it('3. Page 2 supports overnight games continuing past midnight (23:00 -> 01:00 next day) without showing duration', async () => {
    await renderModal();
    await completeStep1('Midnight Football');
    await pickFutureDateOnStep2();

    const startBtn = container.querySelector('[data-testid="start-time-picker-btn"]') as HTMLButtonElement;
    const endBtn = container.querySelector('[data-testid="end-time-picker-btn"]') as HTMLButtonElement;

    await act(async () => {
      startBtn.click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-start-2300"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      endBtn.click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-end-0100"]') as HTMLButtonElement).click();
    });

    // Overnight notice is displayed and summary shows Next day, without any duration
    expect(container.querySelector('[data-testid="overnight-indicator"]')).not.toBeNull();
    const summary = container.querySelector('[data-testid="selected-schedule-summary"]');
    expect(summary?.textContent).toContain('11:00 PM');
    expect(summary?.textContent).toContain('1:00 AM');
    expect(summary?.textContent).toContain('Next day');
    expect(summary?.textContent).not.toMatch(/hour|min|duration/i);

    // Advances to Page 3 cleanly
    const nextBtn = container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement;
    await act(async () => {
      nextBtn.click();
    });
    expect(container.querySelector('[data-testid="create-game-step-3"]')).not.toBeNull();
  });

  it('4. Page 3 removes General location, disables Next until a venue search result is selected, rejects pin-only, supports pin adjustment after search, and preserves selection across Back/Next', async () => {
    await renderModal();
    await completeStep1('Mishref Padel Showdown');
    await pickFutureDateOnStep2();

    // Advance from Page 2 to Page 3
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="create-game-step-3"]')).not.toBeNull();

    // General location option is completely gone
    expect(container.querySelector('[data-testid="location-mode-general"]')).toBeNull();
    expect(container.querySelector('[data-testid="general-location-section"]')).toBeNull();
    expect(container.querySelector('[data-testid="general-area-input"]')).toBeNull();
    expect(container.textContent).not.toMatch(/General location|General area/i);

    // Next button is disabled before selecting a venue search result
    const nextBtn = container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(true);
    expect(container.querySelector('[data-testid="venue-search-required-prompt"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="selected-venue-card"]')).toBeNull();

    // Dropping a map pin alone must NOT satisfy location requirement or enable Next
    await act(async () => {
      (container.querySelector('[data-testid="mock-drop-pin-only"]') as HTMLButtonElement).click();
    });
    expect(nextBtn.disabled).toBe(true);
    expect(container.querySelector('[data-testid="selected-venue-card"]')).toBeNull();
    expect(container.querySelector('[data-testid="mock-map-error"]')).not.toBeNull();

    // Selecting a valid venue search result displays venue name & address and enables Next
    await act(async () => {
      (container.querySelector('[data-testid="mock-select-search-venue"]') as HTMLButtonElement).click();
    });
    expect(nextBtn.disabled).toBe(false);
    expect(container.querySelector('[data-testid="selected-venue-name"]')?.textContent).toBe('Mishref Padel Club');
    expect(container.querySelector('[data-testid="selected-venue-address"]')?.textContent).toBe('Block 4, Mishref, Kuwait');

    // Adjusting the map pin after search updates coordinates while preserving venue name & address
    await act(async () => {
      (container.querySelector('[data-testid="mock-adjust-pin-after-search"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="mock-map-coords"]')?.textContent).toBe('29.2762,48.0625');
    expect(container.querySelector('[data-testid="selected-venue-name"]')?.textContent).toBe('Mishref Padel Club');
    expect(container.querySelector('[data-testid="selected-venue-address"]')?.textContent).toBe('Block 4, Mishref, Kuwait');

    // Navigate Back to Page 2 and Next back to Page 3 -> venue selection is preserved
    await act(async () => {
      (container.querySelector('[data-testid="create-game-back-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="create-game-step-2"]')).not.toBeNull();

    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="create-game-step-3"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="selected-venue-name"]')?.textContent).toBe('Mishref Padel Club');
    expect((container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).disabled).toBe(false);

    // Clearing the selected venue disables Next again
    await act(async () => {
      (container.querySelector('[data-testid="clear-selected-venue-btn"]') as HTMLButtonElement).click();
    });
    expect((container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).disabled).toBe(true);
    expect(container.querySelector('[data-testid="selected-venue-card"]')).toBeNull();
  });

  it('5. Full 4-page overnight creation submits venue details, start/end time, omits durationMinutes & locationType, and guards against duplicate submits', async () => {
    let resolveCreate: (() => void) | null = null;
    createGameMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCreate = resolve;
        })
    );

    await renderModal();
    await completeStep1('Late Night Padel');
    const selectedDate = await pickFutureDateOnStep2();

    // Set 23:00 -> 01:00 overnight
    await act(async () => {
      (container.querySelector('[data-testid="start-time-picker-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-start-2300"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="end-time-picker-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-end-0100"]') as HTMLButtonElement).click();
    });

    // Go to Step 3 and select venue via search + adjust pin
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="mock-select-search-venue"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="mock-adjust-pin-after-search"]') as HTMLButtonElement).click();
    });

    // Go to Step 4
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="create-game-step-4"]')).not.toBeNull();

    // Optional collapsible dropdowns stay collapsed by default
    expect(container.querySelector('[data-testid="optional-booking-panel"]')).toBeNull();
    expect(container.querySelector('[data-testid="optional-cost-panel"]')).toBeNull();

    // Integrated summary shows overnight time range and venue name + address, NO duration
    const summaryText = container.querySelector('[data-testid="create-game-summary"]')?.textContent || '';
    expect(summaryText).toContain('11:00 PM');
    expect(summaryText).toContain('1:00 AM');
    expect(summaryText).toContain('Next day');
    expect(summaryText).toContain('Mishref Padel Club');
    expect(summaryText).toContain('Block 4, Mishref, Kuwait');
    expect(summaryText).not.toMatch(/duration|minutes|1 hour|2 hours/i);

    // Trigger submit twice quickly to test duplicate submit guard
    const submitBtn = container.querySelector('[data-testid="create-game-submit-btn"]') as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
      submitBtn.click();
    });

    expect(createGameMock).toHaveBeenCalledTimes(1);
    const payload = createGameMock.mock.calls[0][0];
    expect(payload.title).toBe('Late Night Padel');
    expect(payload.sport).toBe('Padel');
    expect(payload.date).toBe(selectedDate);
    expect(payload.startTime).toBe('23:00');
    expect(payload.endTime).toBe('01:00');
    expect(payload.courtName).toBe('Mishref Padel Club');
    expect(payload.address).toBe('Block 4, Mishref, Kuwait');
    expect(payload.latitude).toBe(29.2762);
    expect(payload.longitude).toBe(48.0625);
    expect('durationMinutes' in payload).toBe(false);
    expect('locationType' in payload).toBe(false);

    await act(async () => {
      resolveCreate?.();
    });
  });

  it('6. Edit mode pre-populates an existing game venue and lets organizer save without re-searching', async () => {
    mockAppContext.current.createGamePrefill = {
      id: 'existing-game-1',
      title: 'Existing Football Game',
      sport: 'Football',
      date: getFutureDateYMD(3),
      startTime: '20:00',
      endTime: '21:30',
      courtName: 'Shaab Park Pitch',
      area: 'Shaab',
      address: 'Gulf Road, Shaab, Kuwait',
      latitude: 29.354,
      longitude: 48.026,
      coordinates: { x: 50, y: 50 },
      maxPlayers: 10,
      skillLevel: 'Intermediate',
      gender: 'Everyone',
      visibility: 'Public',
      isIndoor: false
    };

    await renderModal();

    // Advance Step 1 -> 2 -> 3 -> 4
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });

    expect(container.querySelector('[data-testid="create-game-step-3"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="selected-venue-name"]')?.textContent).toBe('Shaab Park Pitch');
    expect((container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });

    await act(async () => {
      (container.querySelector('[data-testid="create-game-submit-btn"]') as HTMLButtonElement).click();
    });

    expect(updateGameMock).toHaveBeenCalledTimes(1);
    const updatePayload = updateGameMock.mock.calls[0][1];
    expect(updatePayload.courtName).toBe('Shaab Park Pitch');
    expect('durationMinutes' in updatePayload).toBe(false);
    expect('locationType' in updatePayload).toBe(false);
  });

  it('7. Unit validation & lifecycle: overnight games accepted, invalid earlier/equal times rejected, and expiry uses next day', () => {
    expect(isEndTimeAfterStartTime('19:00', '20:30')).toBe(true);
    expect(isEndTimeAfterStartTime('23:00', '01:00')).toBe(true);
    expect(isOvernightTimeRange('23:00', '01:00')).toBe(true);
    expect(isEndTimeAfterStartTime('22:00', '00:30')).toBe(true);

    // Equal or accidental earlier daytime/evening times rejected
    expect(isEndTimeAfterStartTime('20:00', '20:00')).toBe(false);
    expect(isEndTimeAfterStartTime('20:00', '18:00')).toBe(false);
    expect(isEndTimeAfterStartTime('14:00', '12:00')).toBe(false);
    expect(isEndTimeAfterStartTime('02:00', '01:00')).toBe(false);

    const validOvernight = validateGameInput({
      title: 'Midnight Match',
      sport: 'Football',
      skillLevel: 'Casual',
      date: getFutureDateYMD(4),
      startTime: '23:00',
      endTime: '01:00',
      courtName: 'Mishref Padel Club',
      area: 'Mishref',
      latitude: 29.275,
      longitude: 48.061,
      maxPlayers: 10
    });
    expect(validOvernight.valid).toBe(true);

    // Verify Kuwait end timestamp rolls over to next day
    const endMs = computeKuwaitGameEndMs({
      date: '2026-06-15',
      startTime: '23:00',
      endTime: '01:00'
    });
    // 2026-06-16 01:00 Asia/Kuwait (UTC+3) == 2026-06-15T22:00:00Z
    expect(endMs).toBe(Date.UTC(2026, 5, 15, 22, 0, 0, 0));

    // formatTimeRange12Hour displays Next day without duration
    const formatted = formatTimeRange12Hour('23:00', '01:00', 'en');
    expect(formatted).toContain('11:00 PM');
    expect(formatted).toContain('1:00 AM');
    expect(formatted).toContain('Next day');
    expect(formatted).not.toMatch(/hour|min/i);
  });

  it('8. GameCard displays start/end time (with Next day for overnight) and venue name without any duration', async () => {
    const overnightGame: Game = {
      id: 'game-overnight-1',
      title: 'Midnight Padel',
      sport: 'Padel',
      date: '2026-06-15',
      startTime: '23:00',
      endTime: '01:00',
      durationMinutes: 120, // legacy field on existing game must NOT be shown
      courtName: 'Mishref Padel Club',
      area: 'Mishref',
      address: 'Block 4, Mishref, Kuwait',
      latitude: 29.275,
      longitude: 48.061,
      coordinates: { x: 52, y: 48 },
      isIndoor: false,
      maxPlayers: 4,
      pricePerPlayerKWD: 0,
      totalCourtCostKWD: 0,
      skillLevel: 'Any level',
      gender: 'Everyone',
      visibility: 'Public',
      status: 'Open',
      createdAt: '2026-06-10T12:00:00.000Z',
      cancellationPolicy: 'Free cancellation up to 4 hours before kickoff.',
      organizer: {
        id: 'host-1',
        name: 'Host User',
        username: 'hostuser',
        avatar: '',
        area: 'Mishref',
        bio: '',
        favoriteSports: ['Padel'],
        skills: {},
        gamesPlayed: 5,
        gamesHosted: 2,
        attendanceRate: 100,
        rating: 4.9,
        privacy: {
          showAge: false,
          showPhone: false,
          allowDirectInvites: true
        }
      },
      participants: [
        {
          userId: 'host-1',
          name: 'Host User',
          username: 'hostuser',
          avatar: '',
          skill: 'Any level',
          paymentStatus: 'Paid',
          paidAmountKWD: 0,
          joinedAt: ''
        }
      ]
    };

    mockAppContext.current.setSelectedGameForDetail = vi.fn();
    mockAppContext.current.joinGame = vi.fn();
    mockAppContext.current.isDemoActive = false;

    await act(async () => {
      root.render(<GameCard game={overnightGame} />);
    });

    expect(container.textContent).toContain('11:00 PM');
    expect(container.textContent).toContain('1:00 AM');
    expect(container.textContent).toContain('Next day');
    expect(container.textContent).toContain('Mishref Padel Club');
    expect(container.textContent).not.toMatch(/2 hours|120 min|duration/i);
  });

  it('9. Reaching Page 4, navigating Back/Next, viewing summary, and native form submit/Enter create ZERO games until explicit Create Game click', async () => {
    let resolveCreate: (() => void) | null = null;
    createGameMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCreate = resolve;
        })
    );

    await renderModal();
    await completeStep1('Explicit Submit Only');
    await pickFutureDateOnStep2();

    // Step 2 -> Step 3
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    expect(createGameMock).not.toHaveBeenCalled();

    // Select a venue on Step 3
    await act(async () => {
      (container.querySelector('[data-testid="mock-select-search-venue"]') as HTMLButtonElement).click();
    });
    expect(createGameMock).not.toHaveBeenCalled();

    // Capture the Step 3 Next button DOM element before clicking Next to reach Step 4
    const step3NextBtn = container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement;
    expect(step3NextBtn.type).toBe('button');

    // Click Next to reach Page 4
    await act(async () => {
      step3NextBtn.click();
    });

    // Must be on Page 4 with summary visible and ZERO games created
    expect(container.querySelector('[data-testid="create-game-step-4"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="create-game-summary"]')).not.toBeNull();
    expect(createGameMock).not.toHaveBeenCalled();
    expect(updateGameMock).not.toHaveBeenCalled();

    // Verify React did NOT reuse the Step 3 Next button DOM node as the Create Game button, and submit button is type="button"
    const submitBtn = container.querySelector('[data-testid="create-game-submit-btn"]') as HTMLButtonElement;
    expect(submitBtn).not.toBeNull();
    expect(submitBtn).not.toBe(step3NextBtn);
    expect(submitBtn.type).toBe('button');

    // Navigate Back -> Page 3 -> Page 2 -> Page 1 and Forward again to Page 4: ZERO games created
    await act(async () => {
      (container.querySelector('[data-testid="create-game-back-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="create-game-back-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="create-game-step-4"]')).not.toBeNull();
    expect(createGameMock).not.toHaveBeenCalled();

    // Native form submit event & pressing Enter in form must NOT create a game
    const form = container.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createGameMock).not.toHaveBeenCalled();

    // Now explicitly click the Create Game button -> enters loading state, blocks duplicate clicks, creates exactly ONE game
    const finalCreateBtn = container.querySelector('[data-testid="create-game-submit-btn"]') as HTMLButtonElement;
    await act(async () => {
      finalCreateBtn.click();
    });

    expect(createGameMock).toHaveBeenCalledTimes(1);
    expect(finalCreateBtn.disabled).toBe(true);
    expect(finalCreateBtn.textContent).toContain('Creating...');
    expect(container.querySelector('[data-testid="create-game-success-banner"]')).toBeNull();

    // Second click while in-flight must be ignored
    await act(async () => {
      finalCreateBtn.click();
    });
    expect(createGameMock).toHaveBeenCalledTimes(1);

    // Only after backend confirms creation does success banner appear
    await act(async () => {
      resolveCreate?.();
    });
    expect(container.querySelector('[data-testid="create-game-success-banner"]')).not.toBeNull();
  });

  it('10. Failed submission shows error, preserves entered data without creating duplicates, and retrying succeeds', async () => {
    createGameMock
      .mockRejectedValueOnce(new Error('Network connection interrupted'))
      .mockResolvedValueOnce(undefined);

    await renderModal();
    await completeStep1('Retryable Football Match');
    const selectedDate = await pickFutureDateOnStep2();

    // Step 2 -> Step 3 -> select venue -> Step 4
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="mock-select-search-venue"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });

    expect(createGameMock).not.toHaveBeenCalled();

    // First explicit click fails
    const submitBtn = container.querySelector('[data-testid="create-game-submit-btn"]') as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
    });

    expect(createGameMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="create-game-error-banner"]')?.textContent).toContain('Network connection interrupted');
    expect(container.querySelector('[data-testid="create-game-success-banner"]')).toBeNull();
    expect(setCreateGameModalOpenMock).not.toHaveBeenCalledWith(false);

    // All entered info is preserved in the summary and button is re-enabled for retry
    const summaryText = container.querySelector('[data-testid="create-game-summary"]')?.textContent || '';
    expect(summaryText).toContain('Retryable Football Match');
    expect(summaryText).toContain('Mishref Padel Club');
    expect(submitBtn.disabled).toBe(false);

    // Retry succeeds cleanly with the exact same preserved data
    await act(async () => {
      submitBtn.click();
    });

    expect(createGameMock).toHaveBeenCalledTimes(2);
    expect(createGameMock.mock.calls[1][0]).toMatchObject({
      title: 'Retryable Football Match',
      sport: 'Padel',
      date: selectedDate,
      courtName: 'Mishref Padel Club',
      address: 'Block 4, Mishref, Kuwait'
    });
    expect(container.querySelector('[data-testid="create-game-error-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="create-game-success-banner"]')).not.toBeNull();
  });
});

