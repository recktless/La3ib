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

describe('Create Game 4-Page Flow — Required Selections, Optional Preferences & Explicit Submission', () => {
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
      players: [
        {
          id: 'player-2',
          uid: 'player-2',
          name: 'Fahad Al-Sabah',
          username: 'fahad',
          avatar: '/assets/avatar-default.png',
          area: 'Salmiya'
        },
        {
          id: 'player-3',
          uid: 'player-3',
          name: 'Noura Al-Mutairi',
          username: 'noura',
          avatar: '/assets/avatar-default.png',
          area: 'Mishref'
        }
      ],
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

  const pickStartAndEndTimesOnStep2 = async (
    startCode: '2000' | '1800' | '2200' | '2300' | '0100' = '2000',
    endCode: '2000' | '1800' | '2200' | '2300' | '0100' = '2200'
  ) => {
    const startBtn = container.querySelector('[data-testid="start-time-picker-btn"]') as HTMLButtonElement;
    const endBtn = container.querySelector('[data-testid="end-time-picker-btn"]') as HTMLButtonElement;

    await act(async () => {
      startBtn.click();
    });
    await act(async () => {
      (container.querySelector(`[data-testid="pick-start-${startCode}"]`) as HTMLButtonElement).click();
    });
    await act(async () => {
      endBtn.click();
    });
    await act(async () => {
      (container.querySelector(`[data-testid="pick-end-${endCode}"]`) as HTMLButtonElement).click();
    });
  };

  const completeStep2 = async (
    startCode: '2000' | '1800' | '2200' | '2300' | '0100' = '2000',
    endCode: '2000' | '1800' | '2200' | '2300' | '0100' = '2200'
  ) => {
    const selectedDate = await pickFutureDateOnStep2();
    await pickStartAndEndTimesOnStep2(startCode, endCode);
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    return selectedDate;
  };

  const selectRequiredPage4Fields = async (playersPreset = 4, skillSlug = 'intermediate') => {
    await act(async () => {
      (container.querySelector(`[data-testid="player-preset-${playersPreset}"]`) as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector(`[data-testid="skill-level-${skillSlug}"]`) as HTMLButtonElement).click();
    });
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

  it('2. Page 2 starts with empty date, start time, and end time; disables Next until all 3 are selected; validates time ordering without duration or shortcuts', async () => {
    await renderModal();
    await completeStep1('Sunset Football');

    // No duration presets/inputs and no Today/Tomorrow/This Weekend shortcuts
    expect(container.querySelector('[data-testid="duration-preset-60"]')).toBeNull();
    expect(container.querySelector('[data-testid="duration-preset-90"]')).toBeNull();
    expect(container.querySelector('[data-testid="duration-preset-120"]')).toBeNull();
    expect(container.querySelector('[data-testid="custom-duration-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="selected-duration-display"]')).toBeNull();
    expect(container.textContent).not.toMatch(/duration|90 minutes|120 minutes|1 hour|Tomorrow|This Weekend/i);

    // Date, start time, and end time MUST start completely unselected
    const nativeDateInput = container.querySelector('#game-form-date') as HTMLInputElement;
    expect(nativeDateInput.value).toBe('');
    expect(container.querySelector('[data-testid="selected-date-readout"]')).toBeNull();
    expect(container.querySelector('[data-testid="date-unselected-placeholder"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid^="calendar-day-"][aria-pressed="true"]').length).toBe(0);
    expect(container.querySelector('[data-testid="selected-start-time"]')?.textContent).toContain('Select start time');
    expect(container.querySelector('[data-testid="selected-end-time"]')?.textContent).toContain('Select end time');
    expect(container.querySelector('[data-testid="selected-schedule-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="schedule-required-prompt"]')).not.toBeNull();

    // Next button MUST be disabled when date & times are empty
    const nextBtn = container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(true);

    // Attempt to continue without selecting date & times -> stays on Step 2
    await act(async () => {
      nextBtn.click();
    });
    expect(container.querySelector('[data-testid="create-game-step-2"]')).not.toBeNull();

    // Select only date -> Next remains disabled
    await pickFutureDateOnStep2();
    expect(nextBtn.disabled).toBe(true);

    // Select start time only -> Next remains disabled
    const startBtn = container.querySelector('[data-testid="start-time-picker-btn"]') as HTMLButtonElement;
    const endBtn = container.querySelector('[data-testid="end-time-picker-btn"]') as HTMLButtonElement;
    await act(async () => {
      startBtn.click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-start-2000"]') as HTMLButtonElement).click();
    });
    expect(nextBtn.disabled).toBe(true);

    // Select equal End = 20:00 -> invalid time ordering error shown and progression blocked
    await act(async () => {
      endBtn.click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-end-2000"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('#game-form-error-endTime')).not.toBeNull();
    await act(async () => {
      nextBtn.click();
    });
    expect(container.querySelector('[data-testid="create-game-step-2"]')).not.toBeNull();

    // Select earlier same-day End = 18:00 -> invalid and progression blocked
    await act(async () => {
      endBtn.click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-end-1800"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('#game-form-error-endTime')).not.toBeNull();
    await act(async () => {
      nextBtn.click();
    });
    expect(container.querySelector('[data-testid="create-game-step-2"]')).not.toBeNull();

    // Select valid same-day End = 22:00 -> Next enabled and advances cleanly to Step 3
    await act(async () => {
      endBtn.click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="pick-end-2200"]') as HTMLButtonElement).click();
    });

    expect(nextBtn.disabled).toBe(false);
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
    await pickStartAndEndTimesOnStep2('2300', '0100');

    // Overnight notice is displayed and summary shows Next day, without any duration
    expect(container.querySelector('[data-testid="overnight-indicator"]')).not.toBeNull();
    const summary = container.querySelector('[data-testid="selected-schedule-summary"]');
    expect(summary?.textContent).toContain('11:00 PM');
    expect(summary?.textContent).toContain('1:00 AM');
    expect(summary?.textContent).toContain('Next day');
    expect(summary?.textContent).not.toMatch(/hour|min|duration/i);

    // Advances to Page 3 cleanly
    const nextBtn = container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(false);
    await act(async () => {
      nextBtn.click();
    });
    expect(container.querySelector('[data-testid="create-game-step-3"]')).not.toBeNull();
  });

  it('4. Page 3 requires venue search, keeps Indoor / Outdoor optional and unselected by default, and does not block progression', async () => {
    await renderModal();
    await completeStep1('Mishref Padel Showdown');
    await completeStep2('2000', '2200');
    expect(container.querySelector('[data-testid="create-game-step-3"]')).not.toBeNull();

    // General location option is completely gone
    expect(container.querySelector('[data-testid="location-mode-general"]')).toBeNull();
    expect(container.querySelector('[data-testid="general-location-section"]')).toBeNull();
    expect(container.querySelector('[data-testid="general-area-input"]')).toBeNull();
    expect(container.textContent).not.toMatch(/General location|General area/i);

    // Indoor / Outdoor starts in a neutral, unselected state
    const outdoorBtn = container.querySelector('[data-testid="court-type-outdoor"]') as HTMLButtonElement;
    const indoorBtn = container.querySelector('[data-testid="court-type-indoor"]') as HTMLButtonElement;
    expect(outdoorBtn.getAttribute('aria-pressed')).toBe('false');
    expect(indoorBtn.getAttribute('aria-pressed')).toBe('false');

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

    // Selecting a valid venue search result enables Next even while Indoor / Outdoor stays unselected
    await act(async () => {
      (container.querySelector('[data-testid="mock-select-search-venue"]') as HTMLButtonElement).click();
    });
    expect(nextBtn.disabled).toBe(false);
    expect(outdoorBtn.getAttribute('aria-pressed')).toBe('false');
    expect(indoorBtn.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelector('[data-testid="selected-venue-name"]')?.textContent).toBe('Mishref Padel Club');
    expect(container.querySelector('[data-testid="selected-venue-address"]')?.textContent).toBe('Block 4, Mishref, Kuwait');

    // Adjusting the map pin after search updates coordinates while preserving venue name & address
    await act(async () => {
      (container.querySelector('[data-testid="mock-adjust-pin-after-search"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="mock-map-coords"]')?.textContent).toBe('29.2762,48.0625');
    expect(container.querySelector('[data-testid="selected-venue-name"]')?.textContent).toBe('Mishref Padel Club');

    // Continue to Page 4 without selecting Indoor / Outdoor -> allowed!
    await act(async () => {
      nextBtn.click();
    });
    expect(container.querySelector('[data-testid="create-game-step-4"]')).not.toBeNull();
    // Summary does NOT fabricate Indoor or Outdoor when unselected
    const summaryText = container.querySelector('[data-testid="create-game-summary"]')?.textContent || '';
    expect(summaryText).not.toMatch(/Indoor|Outdoor/i);

    // Go back to Page 3, test toggling Indoor on/off, and clearing venue disables Next again
    await act(async () => {
      (container.querySelector('[data-testid="create-game-back-btn"]') as HTMLButtonElement).click();
    });
    const indoorBtnBack = container.querySelector('[data-testid="court-type-indoor"]') as HTMLButtonElement;
    await act(async () => {
      indoorBtnBack.click();
    });
    expect(indoorBtnBack.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      indoorBtnBack.click();
    });
    expect(indoorBtnBack.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      (container.querySelector('[data-testid="clear-selected-venue-btn"]') as HTMLButtonElement).click();
    });
    expect((container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).disabled).toBe(true);
    expect(container.querySelector('[data-testid="selected-venue-card"]')).toBeNull();
  });

  it('5. Page 4 starts with empty player count and empty skill level, disables Create Game until both are chosen, and renames optional Invite Players (collapsed by default)', async () => {
    await renderModal();
    await completeStep1('Player Validation Match');
    await completeStep2('2000', '2200');

    // Select venue and proceed to Step 4 without touching Indoor/Outdoor
    await act(async () => {
      (container.querySelector('[data-testid="mock-select-search-venue"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="create-game-step-4"]')).not.toBeNull();

    // Number of players MUST start completely empty (not auto-filled by selecting Padel on Step 1!)
    const playersInput = container.querySelector('#game-form-max-players') as HTMLInputElement;
    expect(playersInput.value).toBe('');
    expect(container.querySelectorAll('[data-testid^="player-preset-"][aria-pressed="true"]').length).toBe(0);

    // Skill level MUST start completely unselected (not defaulted to Any level or Beginner/Intermediate!)
    expect(container.querySelectorAll('[data-testid^="skill-level-"][aria-pressed="true"]').length).toBe(0);

    // Invite Players section is renamed from "Quick Invite Friends", marked Optional, and collapsed by default
    const inviteToggle = container.querySelector('[data-testid="toggle-invite-players"]') as HTMLButtonElement;
    expect(inviteToggle).not.toBeNull();
    expect(inviteToggle.textContent).toContain('Invite Players');
    expect(inviteToggle.textContent).toContain('Optional');
    expect(inviteToggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="invite-players-panel"]')).toBeNull();
    expect(container.textContent).not.toContain('Quick Invite Friends');

    // Share booking and Split cost also remain collapsed by default
    expect(container.querySelector('[data-testid="share-booking-panel"]')).toBeNull();
    expect(container.querySelector('[data-testid="split-cost-panel"]')).toBeNull();

    // Create Game button MUST be disabled when neither player count nor skill level is selected
    const submitBtn = container.querySelector('[data-testid="create-game-submit-btn"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(container.querySelector('[data-testid="page4-required-prompt"]')).not.toBeNull();

    // Attempting to click disabled Create Game must NOT create a game
    await act(async () => {
      submitBtn.click();
    });
    expect(createGameMock).not.toHaveBeenCalled();

    // Select ONLY player count -> Create Game MUST remain disabled
    await act(async () => {
      (container.querySelector('[data-testid="player-preset-4"]') as HTMLButtonElement).click();
    });
    expect(playersInput.value).toBe('4');
    expect(submitBtn.disabled).toBe(true);
    await act(async () => {
      submitBtn.click();
    });
    expect(createGameMock).not.toHaveBeenCalled();

    // Clear player count and select ONLY skill level ('Any level' explicitly selectable) -> Create Game MUST remain disabled
    await act(async () => {
      setInputValue(playersInput, '');
    });
    await act(async () => {
      (container.querySelector('[data-testid="skill-level-any-level"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="skill-level-any-level"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(submitBtn.disabled).toBe(true);
    await act(async () => {
      submitBtn.click();
    });
    expect(createGameMock).not.toHaveBeenCalled();

    // Now select player count too -> Create Game becomes enabled WITHOUT needing Invite Players
    await act(async () => {
      (container.querySelector('[data-testid="player-preset-4"]') as HTMLButtonElement).click();
    });
    expect(submitBtn.disabled).toBe(false);
    expect(container.querySelector('[data-testid="page4-required-prompt"]')).toBeNull();

    // Expand Invite Players to verify existing player selection functionality still works, then collapse
    await act(async () => {
      inviteToggle.click();
    });
    expect(container.querySelector('[data-testid="invite-players-panel"]')).not.toBeNull();
    const firstInviteBtn = container.querySelector('[data-testid="invite-player-player-2"]') as HTMLButtonElement;
    expect(firstInviteBtn).not.toBeNull();
    await act(async () => {
      firstInviteBtn.click();
    });
    expect(firstInviteBtn.getAttribute('aria-pressed')).toBe('true');
    // Deselect to verify submitting without invites succeeds cleanly
    await act(async () => {
      firstInviteBtn.click();
    });
    expect(firstInviteBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('6. Full 4-page overnight creation submits explicit selections, omits unselected isIndoor, omits durationMinutes & locationType, and guards against duplicate submits', async () => {
    let resolveCreate: (() => void) | null = null;
    createGameMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCreate = resolve;
        })
    );

    await renderModal();
    await completeStep1('Late Night Padel');
    const selectedDate = await completeStep2('2300', '0100');

    // Step 3: select venue via search + adjust pin (leave Indoor/Outdoor unselected)
    await act(async () => {
      (container.querySelector('[data-testid="mock-select-search-venue"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="mock-adjust-pin-after-search"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="create-game-step-4"]')).not.toBeNull();

    // Select required Page 4 fields (4 players, Any level) and leave Invite Players collapsed/empty
    await selectRequiredPage4Fields(4, 'any-level');

    // Integrated summary shows overnight time range, venue name + address, player count & skill, NO duration
    const summaryText = container.querySelector('[data-testid="create-game-summary"]')?.textContent || '';
    expect(summaryText).toContain('11:00 PM');
    expect(summaryText).toContain('1:00 AM');
    expect(summaryText).toContain('Next day');
    expect(summaryText).toContain('Mishref Padel Club');
    expect(summaryText).toContain('Block 4, Mishref, Kuwait');
    expect(summaryText).toContain('4 players');
    expect(summaryText).toContain('Any level');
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
    expect(payload.maxPlayers).toBe(4);
    expect(payload.skillLevel).toBe('Any level');
    expect('isIndoor' in payload).toBe(false);
    expect('durationMinutes' in payload).toBe(false);
    expect('locationType' in payload).toBe(false);

    await act(async () => {
      resolveCreate?.();
    });
  });

  it('7. Navigating backwards and forwards preserves all selections across all 4 pages without creating any games', async () => {
    await renderModal();
    await completeStep1('Back And Forth Match');
    const selectedDate = await completeStep2('2000', '2200');

    // Page 3: select venue and explicitly select Indoor
    await act(async () => {
      (container.querySelector('[data-testid="mock-select-search-venue"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="court-type-indoor"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });

    // Page 4: select 6 players and Advanced skill
    await selectRequiredPage4Fields(6, 'advanced');
    expect(createGameMock).not.toHaveBeenCalled();

    // Navigate Back: Page 4 -> Page 3 -> Page 2 -> Page 1
    await act(async () => {
      (container.querySelector('[data-testid="create-game-back-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="selected-venue-name"]')?.textContent).toBe('Mishref Padel Club');
    expect(container.querySelector('[data-testid="court-type-indoor"]')?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      (container.querySelector('[data-testid="create-game-back-btn"]') as HTMLButtonElement).click();
    });
    expect((container.querySelector('#game-form-date') as HTMLInputElement).value).toBe(selectedDate);
    expect(container.querySelector('[data-testid="selected-start-time"]')?.textContent).toContain('8:00 PM');
    expect(container.querySelector('[data-testid="selected-end-time"]')?.textContent).toContain('10:00 PM');

    await act(async () => {
      (container.querySelector('[data-testid="create-game-back-btn"]') as HTMLButtonElement).click();
    });
    expect((container.querySelector('#game-form-title') as HTMLInputElement).value).toBe('Back And Forth Match');
    expect(container.querySelector('[data-testid="sport-card-padel"]')?.getAttribute('aria-pressed')).toBe('true');

    // Navigate Forward: Page 1 -> Page 2 -> Page 3 -> Page 4
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement).click();
    });

    // All Page 4 selections preserved and ZERO games created
    expect(container.querySelector('[data-testid="create-game-step-4"]')).not.toBeNull();
    expect((container.querySelector('#game-form-max-players') as HTMLInputElement).value).toBe('6');
    expect(container.querySelector('[data-testid="skill-level-advanced"]')?.getAttribute('aria-pressed')).toBe('true');
    const summaryText = container.querySelector('[data-testid="create-game-summary"]')?.textContent || '';
    expect(summaryText).toContain('Indoor');
    expect(summaryText).toContain('6 players');
    expect(summaryText).toContain('Advanced');
    expect(createGameMock).not.toHaveBeenCalled();

    // Submit explicitly -> payload preserves Indoor: true
    await act(async () => {
      (container.querySelector('[data-testid="create-game-submit-btn"]') as HTMLButtonElement).click();
    });
    expect(createGameMock).toHaveBeenCalledTimes(1);
    expect(createGameMock.mock.calls[0][0]).toMatchObject({
      title: 'Back And Forth Match',
      sport: 'Padel',
      date: selectedDate,
      startTime: '20:00',
      endTime: '22:00',
      courtName: 'Mishref Padel Club',
      isIndoor: true,
      maxPlayers: 6,
      skillLevel: 'Advanced'
    });
  });

  it('8. Edit mode pre-populates an existing game and lets organizer save without re-searching', async () => {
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
    expect(container.querySelector('[data-testid="court-type-outdoor"]')?.getAttribute('aria-pressed')).toBe('true');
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
    expect(updatePayload.isIndoor).toBe(false);
    expect('durationMinutes' in updatePayload).toBe(false);
    expect('locationType' in updatePayload).toBe(false);
  });

  it('9. Reaching Page 4, viewing summary, and native form submit create ZERO games until explicit Create Game click (with loading & retry safety)', async () => {
    let resolveCreate: (() => void) | null = null;
    createGameMock
      .mockRejectedValueOnce(new Error('Network connection interrupted'))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveCreate = resolve;
          })
      );

    await renderModal();
    await completeStep1('Explicit Submit Only');
    const selectedDate = await completeStep2('2000', '2200');

    await act(async () => {
      (container.querySelector('[data-testid="mock-select-search-venue"]') as HTMLButtonElement).click();
    });

    // Capture the Step 3 Next button DOM element before clicking Next to reach Step 4
    const step3NextBtn = container.querySelector('[data-testid="create-game-next-btn"]') as HTMLButtonElement;
    expect(step3NextBtn.type).toBe('button');

    await act(async () => {
      step3NextBtn.click();
    });

    // Must be on Page 4 with summary visible and ZERO games created
    expect(container.querySelector('[data-testid="create-game-step-4"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="create-game-summary"]')).not.toBeNull();
    expect(createGameMock).not.toHaveBeenCalled();

    const submitBtn = container.querySelector('[data-testid="create-game-submit-btn"]') as HTMLButtonElement;
    expect(submitBtn).not.toBe(step3NextBtn);
    expect(submitBtn.type).toBe('button');

    // Select required Page 4 fields
    await selectRequiredPage4Fields(4, 'intermediate');

    // Native form submit event must NOT create a game
    const form = container.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createGameMock).not.toHaveBeenCalled();

    // First explicit click fails -> shows error, preserves data, re-enables button
    await act(async () => {
      submitBtn.click();
    });
    expect(createGameMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="create-game-error-banner"]')?.textContent).toContain('Network connection interrupted');
    expect(container.querySelector('[data-testid="create-game-success-banner"]')).toBeNull();
    expect(submitBtn.disabled).toBe(false);

    // Retry succeeds -> loading state while in-flight, duplicate click ignored, success shown after confirmation
    await act(async () => {
      submitBtn.click();
    });
    expect(createGameMock).toHaveBeenCalledTimes(2);
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toContain('Creating...');
    expect(container.querySelector('[data-testid="create-game-success-banner"]')).toBeNull();

    await act(async () => {
      submitBtn.click();
    });
    expect(createGameMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveCreate?.();
    });
    expect(container.querySelector('[data-testid="create-game-success-banner"]')).not.toBeNull();
    expect(createGameMock.mock.calls[1][0]).toMatchObject({
      title: 'Explicit Submit Only',
      sport: 'Padel',
      date: selectedDate,
      maxPlayers: 4,
      skillLevel: 'Intermediate'
    });
  });

  it('10. Unit validation, overnight lifecycle, and GameCard display', async () => {
    expect(isEndTimeAfterStartTime('19:00', '20:30')).toBe(true);
    expect(isEndTimeAfterStartTime('23:00', '01:00')).toBe(true);
    expect(isOvernightTimeRange('23:00', '01:00')).toBe(true);
    expect(isEndTimeAfterStartTime('20:00', '20:00')).toBe(false);
    expect(isEndTimeAfterStartTime('20:00', '18:00')).toBe(false);

    // Missing required fields rejected by validateGameInput
    const emptyCheck = validateGameInput({
      title: 'Empty Test',
      sport: 'Padel',
      date: '',
      startTime: '',
      endTime: '',
      courtName: 'Mishref Padel Club',
      area: 'Mishref',
      latitude: 29.275,
      longitude: 48.061,
      maxPlayers: '',
      skillLevel: ''
    });
    expect(emptyCheck.valid).toBe(false);
    expect(emptyCheck.errors.date).toBeDefined();
    expect(emptyCheck.errors.startTime).toBeDefined();
    expect(emptyCheck.errors.endTime).toBeDefined();
    expect(emptyCheck.errors.maxPlayers).toBeDefined();
    expect(emptyCheck.errors.skillLevel).toBeDefined();

    const endMs = computeKuwaitGameEndMs({
      date: '2026-06-15',
      startTime: '23:00',
      endTime: '01:00'
    });
    expect(endMs).toBe(Date.UTC(2026, 5, 15, 22, 0, 0, 0));

    const formatted = formatTimeRange12Hour('23:00', '01:00', 'en');
    expect(formatted).toContain('11:00 PM');
    expect(formatted).toContain('1:00 AM');
    expect(formatted).toContain('Next day');
    expect(formatted).not.toMatch(/hour|min/i);

    const overnightGame: Game = {
      id: 'game-overnight-1',
      title: 'Midnight Padel',
      sport: 'Padel',
      date: '2026-06-15',
      startTime: '23:00',
      endTime: '01:00',
      durationMinutes: 120,
      courtName: 'Mishref Padel Club',
      area: 'Mishref',
      address: 'Block 4, Mishref, Kuwait',
      latitude: 29.275,
      longitude: 48.061,
      coordinates: { x: 52, y: 48 },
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
});
