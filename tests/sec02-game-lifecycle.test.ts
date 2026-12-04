import fs from 'fs';
import path from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  doc: vi.fn((parent: any, ...segments: string[]) => {
    const prefix = parent && typeof parent.path === 'string' && parent.path ? [parent.path] : [];
    const allSegments = [...prefix, ...segments].filter(Boolean);
    const id = allSegments.length > 0 ? allSegments[allSegments.length - 1] : 'auto-id';
    return {
      id,
      path: allSegments.join('/')
    };
  }),
  collection: vi.fn((_db: any, ...segments: string[]) => ({
    path: segments.join('/')
  })),
  getDoc: vi.fn(),
  setDoc: vi.fn(),
  updateDoc: vi.fn(),
  deleteDoc: vi.fn(),
  runTransaction: vi.fn(),
  serverTimestamp: vi.fn(() => ({ _methodName: 'serverTimestamp' }))
}));

vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return {
    ...actual,
    doc: mocks.doc,
    collection: mocks.collection,
    getDoc: mocks.getDoc,
    setDoc: mocks.setDoc,
    updateDoc: mocks.updateDoc,
    deleteDoc: mocks.deleteDoc,
    runTransaction: mocks.runTransaction,
    serverTimestamp: mocks.serverTimestamp
  };
});

import {
  isValidIsoDateString,
  isValidTime24String,
  normalizeGameEndTime,
  computeKuwaitGameEndMs,
  computeCanonicalGameEndAtDate,
  hasConsistentCanonicalEndAt,
  isGameExpiredKuwait,
  isGameActionableNow,
  isGameEligibleForAutoCompletionNow,
  computeExpectedActiveGameStatus
} from '../src/lib/gameLifecycle';
import { buildGameEndAtMigrationPlan } from '../src/lib/gameLifecycleMigration';
import {
  _setTestDbInstance,
  _setTestAuthInstance,
  createGameInFirestore,
  updateGameInFirestore,
  cancelGameInFirestore,
  joinGameInFirestore,
  syncExpiredGameInFirestore,
  validateGameInviteEligibility,
  requestPaymentLinkInFirestore
} from '../src/lib/firebase';

function createSnap(id: string, exists: boolean, data?: Record<string, any>) {
  return {
    id,
    exists: () => exists,
    data: () => data
  };
}

describe('SEC-02: Kuwait (UTC+3) Canonical Game Lifecycle & Expiration Math', () => {
  it('validates real calendar dates and rejects impossible dates', () => {
    expect(isValidIsoDateString('2026-12-31')).toBe(true);
    expect(isValidIsoDateString('2028-02-29')).toBe(true); // Leap year
    expect(isValidIsoDateString('2027-02-29')).toBe(false); // Non-leap year
    expect(isValidIsoDateString('2026-02-30')).toBe(false);
    expect(isValidIsoDateString('2026-04-31')).toBe(false);
    expect(isValidIsoDateString('2026-13-01')).toBe(false);
    expect(isValidIsoDateString('2026-1-5')).toBe(false);
    expect(isValidIsoDateString('not-a-date')).toBe(false);
  });

  it('validates strict 24-hour HH:mm times', () => {
    expect(isValidTime24String('00:00')).toBe(true);
    expect(isValidTime24String('08:09')).toBe(true);
    expect(isValidTime24String('23:59')).toBe(true);
    expect(isValidTime24String('24:00')).toBe(false);
    expect(isValidTime24String('9:00')).toBe(false);
    expect(isValidTime24String('12:60')).toBe(false);
  });

  it('normalizes missing endTime to startTime + 90 minutes including midnight wrap', () => {
    expect(normalizeGameEndTime('19:00', '')).toBe('20:30');
    expect(normalizeGameEndTime('23:00', undefined)).toBe('00:30');
    expect(normalizeGameEndTime('23:30', '')).toBe('01:00');
    expect(normalizeGameEndTime('19:00', '21:00')).toBe('21:00');
    expect(normalizeGameEndTime('19:00', '25:99')).toBeNull();
  });

  it('computes exact UTC instants for same-day, midnight-crossing, month-end, leap-year, and year-rollover Kuwait games', () => {
    // Same day: 2026-12-01 18:00-19:30 KWT (UTC+3) => 2026-12-01T16:30:00Z
    expect(computeKuwaitGameEndMs('2026-12-01', '18:00', '19:30')).toBe(
      Date.parse('2026-12-01T16:30:00.000Z')
    );

    // Midnight crossing: 2026-12-01 23:00-01:00 KWT => 2026-12-02 01:00 KWT => 2026-12-01T22:00:00Z
    expect(computeKuwaitGameEndMs('2026-12-01', '23:00', '01:00')).toBe(
      Date.parse('2026-12-01T22:00:00.000Z')
    );

    // Month boundary: 2026-04-30 23:00-01:00 KWT => 2026-05-01 01:00 KWT => 2026-04-30T22:00:00Z
    expect(computeKuwaitGameEndMs('2026-04-30', '23:00', '01:00')).toBe(
      Date.parse('2026-04-30T22:00:00.000Z')
    );

    // Leap year boundary: 2028-02-28 23:00-01:00 KWT => 2028-02-29 01:00 KWT => 2028-02-28T22:00:00Z
    expect(computeKuwaitGameEndMs('2028-02-28', '23:00', '01:00')).toBe(
      Date.parse('2028-02-28T22:00:00.000Z')
    );

    // Non-leap Feb 28 -> Mar 1: 2027-02-28 23:00-01:00 KWT => 2027-03-01 01:00 KWT => 2027-02-28T22:00:00Z
    expect(computeKuwaitGameEndMs('2027-02-28', '23:00', '01:00')).toBe(
      Date.parse('2027-02-28T22:00:00.000Z')
    );

    // Year rollover: 2026-12-31 23:00-01:00 KWT => 2027-01-01 01:00 KWT => 2026-12-31T22:00:00Z
    expect(computeKuwaitGameEndMs('2026-12-31', '23:00', '01:00')).toBe(
      Date.parse('2026-12-31T22:00:00.000Z')
    );

    // Impossible date fails closed
    expect(computeKuwaitGameEndMs('2026-02-30', '18:00', '19:30')).toBeNull();
  });

  it('verifies canonical endAt consistency and resists tampered client clocks via authoritative nowMs', () => {
    const endAtDate = computeCanonicalGameEndAtDate('2026-12-10', '20:00', '21:30')!;
    const game = {
      date: '2026-12-10',
      startTime: '20:00',
      endTime: '21:30',
      endAt: { toMillis: () => endAtDate.getTime() },
      status: 'Open'
    };

    expect(hasConsistentCanonicalEndAt(game)).toBe(true);

    // 1 second before end => actionable, NOT eligible for auto-completion
    const beforeMs = endAtDate.getTime() - 1000;
    expect(isGameExpiredKuwait(game, beforeMs)).toBe(false);
    expect(isGameActionableNow(game, beforeMs)).toBe(true);
    expect(isGameEligibleForAutoCompletionNow(game, beforeMs)).toBe(false);

    // Exact end instant => expired, NOT actionable, eligible for auto-completion
    const atEndMs = endAtDate.getTime();
    expect(isGameExpiredKuwait(game, atEndMs)).toBe(true);
    expect(isGameActionableNow(game, atEndMs)).toBe(false);
    expect(isGameEligibleForAutoCompletionNow(game, atEndMs)).toBe(true);

    // Spoofed/mismatched endAt fails closed for auto-completion
    const spoofed = {
      ...game,
      endAt: new Date(endAtDate.getTime() - 60_000)
    };
    expect(hasConsistentCanonicalEndAt(spoofed)).toBe(false);
    expect(isGameEligibleForAutoCompletionNow(spoofed, atEndMs + 10_000)).toBe(false);

    // Missing endAt fails closed for auto-completion
    const unmigrated = {
      date: '2026-12-10',
      startTime: '20:00',
      endTime: '21:30',
      status: 'Open'
    };
    expect(isGameEligibleForAutoCompletionNow(unmigrated, atEndMs + 10_000)).toBe(false);

    // Cancelled & moderated games are NEVER eligible for auto-completion
    expect(isGameEligibleForAutoCompletionNow({ ...game, status: 'Cancelled' }, atEndMs + 10_000)).toBe(false);
    expect(isGameEligibleForAutoCompletionNow({ ...game, status: 'Completed' }, atEndMs + 10_000)).toBe(false);
    expect(isGameEligibleForAutoCompletionNow({ ...game, moderated: true }, atEndMs + 10_000)).toBe(false);
  });

  it('computes exact capacity-consistent active game status', () => {
    expect(computeExpectedActiveGameStatus(1, 10)).toBe('Open');
    expect(computeExpectedActiveGameStatus(9, 10)).toBe('Almost Full');
    expect(computeExpectedActiveGameStatus(10, 10)).toBe('Full');
    expect(computeExpectedActiveGameStatus(1, 2)).toBe('Almost Full');
  });
});

describe('SEC-02: Idempotent Migration Planner (buildGameEndAtMigrationPlan)', () => {
  it('backfills missing endAt, repairs mismatches, skips valid docs, reports malformed schedules, and is idempotent', () => {
    const validEndAt = computeCanonicalGameEndAtDate('2027-01-15', '19:00', '20:30')!;
    const docs = [
      {
        gameId: 'game-already-valid',
        updateTime: '2026-11-28T00:00:00Z',
        data: {
          date: '2027-01-15',
          startTime: '19:00',
          endTime: '20:30',
          endAt: validEndAt,
          status: 'Open'
        }
      },
      {
        gameId: 'game-legacy-missing-endat',
        updateTime: '2026-11-28T00:01:00Z',
        data: {
          date: '2026-10-01',
          startTime: '23:00',
          endTime: '', // Should normalize to 00:30 next day
          status: 'Completed'
        }
      },
      {
        gameId: 'game-mismatched-endat',
        updateTime: '2026-11-28T00:02:00Z',
        data: {
          date: '2027-02-10',
          startTime: '20:00',
          endTime: '21:30',
          endAt: new Date(Date.parse('2027-02-10T10:00:00Z')),
          status: 'Open'
        }
      },
      {
        gameId: 'game-malformed-date',
        updateTime: '2026-11-28T00:03:00Z',
        data: {
          date: '2026-02-30',
          startTime: '19:00',
          endTime: '20:30',
          status: 'Open'
        }
      }
    ];

    const plan = buildGameEndAtMigrationPlan(docs, '2026-11-28T10:00:00.000Z');
    const updatesToApply = plan.actions.filter(
      a => a.action === 'backfill_end_at' || a.action === 'repair_inconsistent_end_at'
    );
    expect(plan.totalGamesScanned).toBe(4);
    expect(plan.alreadyValidSkipped).toBe(1);
    expect(plan.backfillsPlanned).toBe(1);
    expect(plan.repairsPlanned).toBe(1);
    expect(updatesToApply).toHaveLength(2);
    expect(plan.malformedCount).toBe(1);
    expect(plan.malformedGames).toHaveLength(1);
    expect(plan.malformedGames[0].gameId).toBe('game-malformed-date');

    const legacyUpdate = updatesToApply.find(u => u.gameId === 'game-legacy-missing-endat')!;
    expect(legacyUpdate.action).toBe('backfill_end_at');
    expect(legacyUpdate.patchPayload?.endTime).toBe('00:30');
    expect(legacyUpdate.patchPayload?.endAt.toISOString()).toBe('2026-10-01T21:30:00.000Z'); // 2026-10-02 00:30 UTC+3
    expect(legacyUpdate.updateTime).toBe('2026-11-28T00:01:00Z');

    const repairUpdate = updatesToApply.find(u => u.gameId === 'game-mismatched-endat')!;
    expect(repairUpdate.action).toBe('repair_inconsistent_end_at');
    expect(repairUpdate.patchPayload?.endAt.toISOString()).toBe('2027-02-10T18:30:00.000Z');

    // Re-running planner after applying updates yields 0 further updates (idempotent)
    const afterApplied = docs.map(d => {
      const upd = updatesToApply.find(u => u.gameId === d.gameId);
      if (!upd?.patchPayload) return d;
      return {
        ...d,
        data: {
          ...d.data,
          ...(upd.patchPayload.endTime ? { endTime: upd.patchPayload.endTime } : {}),
          endAt: upd.patchPayload.endAt
        }
      };
    });
    const secondRun = buildGameEndAtMigrationPlan(afterApplied, '2026-11-28T10:05:00.000Z');
    expect(secondRun.backfillsPlanned).toBe(0);
    expect(secondRun.repairsPlanned).toBe(0);
    expect(secondRun.alreadyValidSkipped).toBe(3);
    expect(secondRun.malformedGames).toHaveLength(1);
  });
});

describe('SEC-02: Client Service Guards & Atomic Idempotent Auto-Completion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _setTestDbInstance({ _mock: true } as any);
    _setTestAuthInstance({ currentUser: { uid: 'organizer-1', email: 'org@example.com' } } as any);
  });

  it('createGameInFirestore writes canonical endAt + normalized endTime and rejects past/invalid schedules', async () => {
    let writtenGameDoc: Record<string, any> | null = null;

    mocks.runTransaction.mockImplementation(async (_db: any, cb: any) => {
      const tx = {
        get: vi.fn(async (ref: any) => {
          if (ref.path.startsWith('userModeration/')) return createSnap('organizer-1', false);
          if (ref.path.startsWith('users/')) return createSnap('organizer-1', true, { canOrganize: true, isBanned: false });
          if (ref.path.startsWith('hostingLimits/')) return createSnap('organizer-1', false);
          return createSnap('new-game', false);
        }),
        set: vi.fn((ref: any, data: any) => {
          if (ref.path.startsWith('games/') && !ref.path.includes('/participants/')) {
            writtenGameDoc = data;
          }
        })
      };
      return cb(tx);
    });

    const organizerUser = { uid: 'organizer-1', displayName: 'Fahad', email: 'fahad@example.com' } as any;

    const baseGameInput = {
      address: 'Salmiya Block 4',
      latitude: 29.3333,
      longitude: 48.0772,
      coordinates: { x: 68, y: 44 },
      isIndoor: false,
      totalCourtCostKWD: 20,
      pricePerPlayerKWD: 2,
      skillLevel: 'Intermediate' as const,
      gender: 'Everyone' as const,
      visibility: 'Public' as const
    };

    // Reject impossible date
    await expect(
      createGameInFirestore(
        {
          ...baseGameInput,
          title: 'Bad Date Match',
          sport: 'Football',
          date: '2027-02-30',
          startTime: '19:00',
          endTime: '20:30',
          courtName: 'Salmiya Pitch',
          area: 'Salmiya',
          maxPlayers: 10
        },
        organizerUser,
        undefined,
        1
      )
    ).rejects.toThrow(/valid calendar date/i);

    // Reject past schedule
    await expect(
      createGameInFirestore(
        {
          ...baseGameInput,
          title: 'Past Match',
          sport: 'Football',
          date: '2025-01-01',
          startTime: '18:00',
          endTime: '19:30',
          courtName: 'Salmiya Pitch',
          area: 'Salmiya',
          maxPlayers: 10
        },
        organizerUser,
        undefined,
        1
      )
    ).rejects.toThrow(/must be in the future/i);

    // Valid future schedule without explicit endTime auto-normalizes endTime & sets canonical endAt Date
    await createGameInFirestore(
      {
        ...baseGameInput,
        id: 'game-valid-sec02',
        title: 'Late Night Padel',
        sport: 'Padel',
        date: '2027-06-15',
        startTime: '23:00',
        endTime: '',
        courtName: 'Padel In',
        area: 'Salmiya',
        maxPlayers: 4
      },
      organizerUser,
      undefined,
      1
    );

    expect(writtenGameDoc).not.toBeNull();
    expect(writtenGameDoc!.endTime).toBe('00:30');
    expect(writtenGameDoc!.endAt).toBeInstanceOf(Date);
    expect((writtenGameDoc!.endAt as Date).toISOString()).toBe('2027-06-15T21:30:00.000Z');
  });

  it('updateGameInFirestore blocks premature Completed status, blocks expired games, and recomputes canonical endAt', async () => {
    // Premature Completed rejected immediately
    await expect(
      updateGameInFirestore('g-1', { status: 'Completed' } as any, 'organizer-1')
    ).rejects.toThrow(/cannot manually mark a game as completed/i);

    // Expired game with stored status 'Open' cannot be edited
    mocks.runTransaction.mockImplementationOnce(async (_db: any, cb: any) => {
      const tx = {
        get: vi.fn(async () =>
          createSnap('g-exp', true, {
            organizerId: 'organizer-1',
            status: 'Open',
            date: '2025-01-01',
            startTime: '18:00',
            endTime: '19:30',
            participants: [{ userId: 'organizer-1', name: 'Org' }]
          })
        ),
        update: vi.fn()
      };
      return cb(tx);
    });
    await expect(
      updateGameInFirestore('g-exp', { title: 'Post-expiry edit' }, 'organizer-1')
    ).rejects.toThrow(/ended, been cancelled, or moderated/i);

    // Valid reschedule recomputes canonical endAt
    let updatePayload: Record<string, any> | null = null;
    mocks.runTransaction.mockImplementationOnce(async (_db: any, cb: any) => {
      const tx = {
        get: vi.fn(async () =>
          createSnap('g-active', true, {
            organizerId: 'organizer-1',
            status: 'Open',
            date: '2027-05-01',
            startTime: '18:00',
            endTime: '19:30',
            maxPlayers: 6,
            participants: [{ userId: 'organizer-1', name: 'Org' }]
          })
        ),
        update: vi.fn((_ref: any, payload: any) => {
          updatePayload = payload;
        })
      };
      return cb(tx);
    });

    await updateGameInFirestore(
      'g-active',
      { date: '2027-05-02', startTime: '23:00', endTime: '01:00' },
      'organizer-1'
    );
    expect(updatePayload).not.toBeNull();
    expect(updatePayload!.endAt).toBeInstanceOf(Date);
    expect((updatePayload!.endAt as Date).toISOString()).toBe('2027-05-02T22:00:00.000Z');
  });

  it('cancelGameInFirestore rejects cancelling expired games even if stored status is still Open', async () => {
    mocks.runTransaction.mockImplementationOnce(async (_db: any, cb: any) => {
      const tx = {
        get: vi.fn(async () =>
          createSnap('g-exp-cancel', true, {
            organizerId: 'organizer-1',
            status: 'Open',
            date: '2025-05-01',
            startTime: '18:00',
            endTime: '19:30'
          })
        ),
        update: vi.fn()
      };
      return cb(tx);
    });

    await expect(
      cancelGameInFirestore('g-exp-cancel', 'organizer-1', 'Too late')
    ).rejects.toThrow(/already ended/i);
  });

  it('joinGameInFirestore rejects expired games cleanly without queuing a rolled-back transaction.update', async () => {
    _setTestAuthInstance({ currentUser: { uid: 'player-2', email: 'player2@example.com' } } as any);
    const txUpdateSpy = vi.fn();
    mocks.runTransaction.mockImplementationOnce(async (_db: any, cb: any) => {
      const tx = {
        get: vi.fn(async (ref: any) => {
          if (ref.path.includes('blocked')) return createSnap('b', false);
          return createSnap('g-exp-join', true, {
            organizerId: 'organizer-1',
            status: 'Open',
            date: '2025-05-01',
            startTime: '18:00',
            endTime: '19:30',
            endAt: computeCanonicalGameEndAtDate('2025-05-01', '18:00', '19:30'),
            maxPlayers: 10,
            participants: [{ userId: 'organizer-1', name: 'Org' }],
            participantIds: ['organizer-1']
          });
        }),
        update: txUpdateSpy,
        set: vi.fn()
      };
      return cb(tx);
    });

    await expect(
      joinGameInFirestore('g-exp-join', {
        userId: 'player-2',
        name: 'Player 2',
        username: 'player_2',
        avatar: '',
        skill: 'Intermediate',
        paymentStatus: 'unpaid',
        paidAmountKWD: 0,
        joinedAt: new Date().toISOString(),
        paymentMethod: 'KNET',
        attendanceConfirmed: false
      })
    ).rejects.toThrow(/ended and can no longer be joined/i);

    expect(txUpdateSpy).not.toHaveBeenCalled();
  });

  it('syncExpiredGameInFirestore is atomic, idempotent, skips active/cancelled/unmigrated games, and updates only status/updatedAt fields', async () => {
    const pastEndAt = computeCanonicalGameEndAtDate('2025-06-01', '18:00', '19:30')!;
    let capturedPayload: Record<string, any> | null = null;

    // 1. Eligible expired game -> updates ONLY status, updatedAt, updatedAtISO
    mocks.runTransaction.mockImplementationOnce(async (_db: any, cb: any) => {
      const tx = {
        get: vi.fn(async () =>
          createSnap('g-sync-eligible', true, {
            status: 'Open',
            moderated: false,
            date: '2025-06-01',
            startTime: '18:00',
            endTime: '19:30',
            endAt: pastEndAt
          })
        ),
        update: vi.fn((_ref: any, payload: any) => {
          capturedPayload = payload;
        })
      };
      return cb(tx);
    });

    const ok = await syncExpiredGameInFirestore('g-sync-eligible', 'Open');
    expect(ok).toBe(true);
    expect(capturedPayload).not.toBeNull();
    expect(Object.keys(capturedPayload!).sort()).toEqual(['status', 'updatedAt', 'updatedAtISO']);
    expect(capturedPayload!.status).toBe('Completed');

    // 2. Duplicate trigger within deduplication window is ignored cleanly
    const deduped = await syncExpiredGameInFirestore('g-sync-eligible', 'Open');
    expect(deduped).toBe(false);

    // 3. Unmigrated expired game (missing endAt) is skipped without writing
    const skippedUpdate = vi.fn();
    mocks.runTransaction.mockImplementationOnce(async (_db: any, cb: any) => {
      const tx = {
        get: vi.fn(async () =>
          createSnap('g-sync-unmigrated', true, {
            status: 'Open',
            date: '2025-06-01',
            startTime: '18:00',
            endTime: '19:30'
          })
        ),
        update: skippedUpdate
      };
      return cb(tx);
    });
    expect(await syncExpiredGameInFirestore('g-sync-unmigrated', 'Open')).toBe(false);
    expect(skippedUpdate).not.toHaveBeenCalled();

    // 4. Cancelled game is skipped immediately without transaction
    expect(await syncExpiredGameInFirestore('g-sync-cancelled', 'Cancelled')).toBe(false);
  });

  it('blocks invites and new payment link requests on expired games even when stored status is Open', async () => {
    const inviteCheck = validateGameInviteEligibility({
      currentUserId: 'organizer-1',
      inviteeId: 'player-2',
      gameData: {
        organizerId: 'organizer-1',
        status: 'Open',
        date: '2025-01-01',
        startTime: '18:00',
        endTime: '19:30',
        maxPlayers: 10,
        participants: [{ userId: 'organizer-1' }]
      },
      hasExistingPendingInvite: false,
      hasBlockRestriction: false
    });
    expect(inviteCheck.valid).toBe(false);
    expect(inviteCheck.error).toMatch(/already ended/i);

    mocks.runTransaction.mockImplementationOnce(async (_db: any, cb: any) => {
      const tx = {
        get: vi.fn(async () =>
          createSnap('g-exp-paylink', true, {
            organizerId: 'organizer-1',
            status: 'Open',
            date: '2025-01-01',
            startTime: '18:00',
            endTime: '19:30',
            costSharing: { enabled: true, methods: ['request_link'] },
            participantIds: ['organizer-1', 'player-2']
          })
        ),
        set: vi.fn()
      };
      return cb(tx);
    });

    await expect(
      requestPaymentLinkInFirestore({
        gameId: 'g-exp-paylink',
        requesterId: 'player-2',
        requesterName: 'Player 2',
        hostId: 'organizer-1'
      })
    ).rejects.toThrow(/ended or was cancelled/i);
  });
});

describe('SEC-02: Firestore Security Rules Structural Verification', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

  it('removes the vulnerable global status-to-Completed rule and enforces server-side request.time & canonical endAt', () => {
    expect(rulesText).toContain('function computeKuwaitGameEndAt(dateStr, startTimeStr, endTimeStr)');
    expect(rulesText).toContain('function hasValidCanonicalEndAt(data)');
    expect(rulesText).toContain('function isGameActionable(data)');
    expect(rulesText).toContain('function isGameEligibleForAutoCompletion(data)');
    expect(rulesText).toContain('request.time >= data.endAt');
    expect(rulesText).toContain('request.time < data.endAt');
    expect(rulesText).toContain('request.resource.data.endAt > request.time');
    // Verify legacy global bypass comment/pattern is completely gone
    expect(rulesText).not.toContain("resource.data.status != 'Cancelled' &&");
  });

  it('preserves all SEC-01 moderation helpers and restrictions', () => {
    expect(rulesText).toContain('function isAuthUserBanned()');
    expect(rulesText).toContain('function canUserOrganize()');
    expect(rulesText).toContain('match /userModeration/{userId}');
    expect(rulesText).toContain('match /hostingLimits/{userId}');
  });
});
