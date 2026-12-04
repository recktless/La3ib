import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import {
  ADMIN_EXEMPT_FROM_HOSTING_LIMITS,
  MAX_DAILY_HOSTED_GAMES,
  POSTING_COOLDOWN_MS,
  POSTING_COOLDOWN_SECONDS,
  HostingLimitError,
  HostingLimitRecord,
  computeNextHostingLimitWrite,
  evaluateHostingLimitStatus,
  formatCooldownCountdown,
  getCooldownCountdownText,
  getDailyLimitReachedText,
  getKuwaitDayNumber,
  getNextKuwaitMidnightMs,
  getRemainingAllowanceText,
  isHostingLimitError,
  toArabicDigits
} from '../src/config/hostingLimits';
import { CreateGameModal } from '../src/components/CreateGameModal';
import { CURRENT_USER } from '../src/data/mockData';

const { mockAppContextValue } = vi.hoisted(() => ({
  mockAppContextValue: { current: {} as any }
}));

vi.mock('canvas-confetti', () => ({
  default: vi.fn()
}));

vi.mock('../src/context/AppContext', () => ({
  useApp: () => mockAppContextValue.current
}));

function buildBaseContext(overrides: Record<string, any> = {}) {
  const language: 'en' | 'ar' = overrides.language === 'ar' ? 'ar' : 'en';
  return {
    createGameModalOpen: true,
    setCreateGameModalOpen: vi.fn(),
    createGamePrefill: null,
    setCreateGamePrefill: vi.fn(),
    createGame: vi.fn(),
    updateGame: vi.fn(),
    players: [],
    currentUser: { ...CURRENT_USER, canOrganize: true, isAdmin: false },
    firebaseUser: { uid: 'user-kuwait-1' },
    authStatus: 'authenticated',
    setAuthModalOpen: vi.fn(),
    setAuthModalMode: vi.fn(),
    language,
    t: (en: string, ar: string) => (language === 'ar' ? ar : en),
    hostingLimitRecord: null,
    serverTimeOffsetMs: 0,
    refreshServerTimeOffset: vi.fn().mockResolvedValue(0),
    ...overrides
  };
}

describe('Daily Hosting Limit & Posting Cooldown', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. Configuration & Existing User Compatibility', () => {
    it('exports centrally configurable defaults (3/day, 5-min cooldown, admins not exempt by default)', () => {
      expect(MAX_DAILY_HOSTED_GAMES).toBe(3);
      expect(POSTING_COOLDOWN_SECONDS).toBe(300);
      expect(POSTING_COOLDOWN_MS).toBe(5 * 60 * 1000);
      expect(ADMIN_EXEMPT_FROM_HOSTING_LIMITS).toBe(false);
    });

    it('treats existing users with no hosting-limit record seamlessly as 3 of 3 remaining', () => {
      const nowMs = Date.parse('2026-06-15T12:00:00Z'); // 15:00 Kuwait time
      const status = evaluateHostingLimitStatus(null, nowMs);
      expect(status.usedToday).toBe(0);
      expect(status.remainingToday).toBe(3);
      expect(status.isDailyLimitReached).toBe(false);
      expect(status.isCooldownActive).toBe(false);
      expect(status.canPublishNow).toBe(true);
    });

    it('applies the exact same hosting limits to administrator accounts by default', () => {
      const nowMs = Date.parse('2026-06-15T12:00:00Z');
      const record: HostingLimitRecord = {
        userId: 'admin-1',
        dailyCount: 3,
        lastPublishedAtMs: nowMs - 20 * 60 * 1000,
        lastGameId: 'game-admin-3'
      };
      const status = evaluateHostingLimitStatus(record, nowMs, { isAdmin: true });
      expect(status.isExempt).toBe(false);
      expect(status.isDailyLimitReached).toBe(true);
      expect(status.canPublishNow).toBe(false);
    });
  });

  describe('2. Lifecycle: First Post, 5-Min Cooldown, 3 Daily Posts & 4th Rejection', () => {
    it('increments allowance from 3 -> 2 -> 1 -> 0 across 3 spaced publications and blocks during 5-min cooldown', () => {
      const t1 = Date.parse('2026-06-15T10:00:00Z'); // 13:00 Kuwait

      // 1st game
      const write1 = computeNextHostingLimitWrite(null, t1);
      expect(write1.nextDailyCount).toBe(1);
      const record1: HostingLimitRecord = {
        userId: 'u1',
        dailyCount: write1.nextDailyCount,
        lastPublishedAtMs: t1,
        lastGameId: 'game-1'
      };

      // Attempt during 5-minute cooldown (1 minute 18 seconds later -> 3:42 left)
      const duringCooldown = t1 + (5 * 60 - 222) * 1000;
      const cooldownStatus = evaluateHostingLimitStatus(record1, duringCooldown);
      expect(cooldownStatus.remainingToday).toBe(2);
      expect(cooldownStatus.isCooldownActive).toBe(true);
      expect(cooldownStatus.canPublishNow).toBe(false);
      expect(formatCooldownCountdown(cooldownStatus.cooldownRemainingMs, 'en')).toBe('3:42');
      expect(formatCooldownCountdown(cooldownStatus.cooldownRemainingMs, 'ar')).toBe('٣:٤٢');

      expect(() => computeNextHostingLimitWrite(record1, duringCooldown)).toThrow(HostingLimitError);
      try {
        computeNextHostingLimitWrite(record1, duringCooldown);
      } catch (err) {
        expect(isHostingLimitError(err)).toBe(true);
        expect((err as HostingLimitError).code).toBe('HOSTING_COOLDOWN_ACTIVE');
      }

      // Auto re-enable exactly after 5 minutes
      const t2 = t1 + POSTING_COOLDOWN_MS;
      const afterCooldownStatus = evaluateHostingLimitStatus(record1, t2);
      expect(afterCooldownStatus.isCooldownActive).toBe(false);
      expect(afterCooldownStatus.canPublishNow).toBe(true);
      expect(afterCooldownStatus.remainingToday).toBe(2);

      // 2nd game
      const write2 = computeNextHostingLimitWrite(record1, t2);
      expect(write2.nextDailyCount).toBe(2);
      const record2: HostingLimitRecord = {
        userId: 'u1',
        dailyCount: write2.nextDailyCount,
        lastPublishedAtMs: t2,
        lastGameId: 'game-2'
      };

      // 3rd game (6 minutes later)
      const t3 = t2 + 6 * 60 * 1000;
      const write3 = computeNextHostingLimitWrite(record2, t3);
      expect(write3.nextDailyCount).toBe(3);
      const record3: HostingLimitRecord = {
        userId: 'u1',
        dailyCount: write3.nextDailyCount,
        lastPublishedAtMs: t3,
        lastGameId: 'game-3'
      };

      // 4th game attempt 2 hours later on same Kuwait day -> rejected
      const t4 = t3 + 2 * 60 * 60 * 1000;
      const limitStatus = evaluateHostingLimitStatus(record3, t4);
      expect(limitStatus.usedToday).toBe(3);
      expect(limitStatus.remainingToday).toBe(0);
      expect(limitStatus.isDailyLimitReached).toBe(true);
      expect(limitStatus.canPublishNow).toBe(false);

      expect(() => computeNextHostingLimitWrite(record3, t4)).toThrow(HostingLimitError);
      try {
        computeNextHostingLimitWrite(record3, t4);
      } catch (err) {
        expect(isHostingLimitError(err)).toBe(true);
        expect((err as HostingLimitError).code).toBe('HOSTING_DAILY_LIMIT_REACHED');
      }
    });
  });

  describe('3. Kuwait Midnight Reset (UTC+3)', () => {
    it('resets daily allowance strictly at midnight Kuwait time (21:00:00 UTC)', () => {
      const beforeMidnightUtc = Date.parse('2026-06-15T20:59:59.000Z'); // 23:59:59 Kuwait
      const atMidnightUtc = Date.parse('2026-06-15T21:00:00.000Z'); // 00:00:00 Kuwait next day

      expect(getKuwaitDayNumber(beforeMidnightUtc)).toBe(20260615);
      expect(getKuwaitDayNumber(atMidnightUtc)).toBe(20260616);
      expect(getNextKuwaitMidnightMs(beforeMidnightUtc)).toBe(atMidnightUtc);

      const record: HostingLimitRecord = {
        userId: 'u1',
        dailyCount: 3,
        lastPublishedAtMs: Date.parse('2026-06-15T18:00:00.000Z'), // 21:00 Kuwait
        lastGameId: 'game-3'
      };

      // 1 second before Kuwait midnight -> still blocked
      const statusBefore = evaluateHostingLimitStatus(record, beforeMidnightUtc);
      expect(statusBefore.isDailyLimitReached).toBe(true);
      expect(statusBefore.remainingToday).toBe(0);

      // Exactly at Kuwait midnight -> reset to 3 of 3
      const statusAtMidnight = evaluateHostingLimitStatus(record, atMidnightUtc);
      expect(statusAtMidnight.isDailyLimitReached).toBe(false);
      expect(statusAtMidnight.usedToday).toBe(0);
      expect(statusAtMidnight.remainingToday).toBe(3);
      expect(statusAtMidnight.canPublishNow).toBe(true);

      const nextWrite = computeNextHostingLimitWrite(record, atMidnightUtc);
      expect(nextWrite.nextDailyCount).toBe(1);
    });

    it('still enforces the 5-minute cooldown across Kuwait midnight if a post happened at 23:58 KWT', () => {
      const postedAt2358Kwt = Date.parse('2026-06-15T20:58:00.000Z');
      const at0001Kwt = Date.parse('2026-06-15T21:01:00.000Z'); // New day, only 3 mins later
      const at0003Kwt = Date.parse('2026-06-15T21:03:00.000Z'); // 5 mins later

      const record: HostingLimitRecord = {
        userId: 'u1',
        dailyCount: 3,
        lastPublishedAtMs: postedAt2358Kwt,
        lastGameId: 'game-late'
      };

      const status0001 = evaluateHostingLimitStatus(record, at0001Kwt);
      expect(status0001.isDailyLimitReached).toBe(false);
      expect(status0001.remainingToday).toBe(3);
      expect(status0001.isCooldownActive).toBe(true);
      expect(status0001.canPublishNow).toBe(false);
      expect(formatCooldownCountdown(status0001.cooldownRemainingMs, 'en')).toBe('2:00');

      const status0003 = evaluateHostingLimitStatus(record, at0003Kwt);
      expect(status0003.isCooldownActive).toBe(false);
      expect(status0003.canPublishNow).toBe(true);
    });
  });

  describe('4. Tampered Local Clock, Race Conditions & Failed Submissions', () => {
    it('resists device clock tampering when authoritative serverTimeOffsetMs is applied', () => {
      const trueServerNowMs = Date.parse('2026-06-15T15:00:00Z');
      const tamperedDeviceClockMs = trueServerNowMs + 2 * 24 * 60 * 60 * 1000; // Device set 2 days ahead
      const serverTimeOffsetMs = trueServerNowMs - tamperedDeviceClockMs; // -2 days

      const record: HostingLimitRecord = {
        userId: 'u1',
        dailyCount: 3,
        lastPublishedAtMs: trueServerNowMs - 10 * 60 * 1000,
        lastGameId: 'game-3'
      };

      // Authoritative clock = tamperedDeviceClockMs + serverTimeOffsetMs == trueServerNowMs
      const status = evaluateHostingLimitStatus(record, tamperedDeviceClockMs + serverTimeOffsetMs);
      expect(status.isDailyLimitReached).toBe(true);
      expect(status.canPublishNow).toBe(false);
    });

    it('prevents simultaneous publication requests from bypassing limits when serialized atomically', async () => {
      const store: { limit: HostingLimitRecord | null } = { limit: null };
      const nowMs = Date.parse('2026-06-15T14:00:00Z');

      // Simulate Firestore atomic transaction serialization on `/hostingLimits/{uid}`
      let lock = Promise.resolve();
      const attemptAtomicPublish = (gameId: string, shouldFailWrite = false) => {
        const task = lock.then(async () => {
          const { nextDailyCount } = computeNextHostingLimitWrite(store.limit, nowMs);
          if (shouldFailWrite) {
            throw new Error('Simulated network write failure');
          }
          store.limit = {
            userId: 'u1',
            dailyCount: nextDailyCount,
            lastPublishedAtMs: nowMs,
            lastGameId: gameId
          };
          return gameId;
        });
        lock = task.then(
          () => undefined,
          () => undefined
        );
        return task;
      };

      // Failed submission does not consume allowance
      await expect(attemptAtomicPublish('game-fail', true)).rejects.toThrow('Simulated network write failure');
      expect(store.limit).toBeNull();

      // Two simultaneous valid requests -> only the first succeeds, second is rejected by cooldown
      const [res1, res2] = await Promise.allSettled([
        attemptAtomicPublish('game-race-1'),
        attemptAtomicPublish('game-race-2')
      ]);

      expect(res1.status).toBe('fulfilled');
      expect(res2.status).toBe('rejected');
      expect(store.limit?.dailyCount).toBe(1);
      expect(store.limit?.lastGameId).toBe('game-race-1');
    });
  });

  describe('5. CreateGameModal Discreet UI, Editing Exemption, Moderation Independence & Bilingual RTL', () => {
    it('displays discreet remaining allowance in English & Arabic when creating a new game', () => {
      mockAppContextValue.current = buildBaseContext({
        language: 'en',
        hostingLimitRecord: null
      });
      const htmlEn = renderToStaticMarkup(<CreateGameModal />);
      expect(htmlEn).toContain('data-testid="hosting-limit-indicator"');
      expect(htmlEn).toContain('data-hosting-state="available"');
      expect(htmlEn).toContain('3 of 3 posts remaining today');
      expect(htmlEn).toContain('text-slate-500');
      expect(htmlEn).not.toContain('disabled=""');

      mockAppContextValue.current = buildBaseContext({
        language: 'ar',
        hostingLimitRecord: null
      });
      const htmlAr = renderToStaticMarkup(<CreateGameModal />);
      expect(htmlAr).toContain('متبقي ٣ من ٣ منشورات اليوم');
      expect(htmlAr).toContain('sm:text-end');
      expect(htmlAr).toContain('break-words');
    });

    it('disables publish button and shows live cooldown countdown discreetly in English & Arabic', () => {
      const fixedNowMs = Date.parse('2026-06-15T12:00:00Z');
      const offsetMs = fixedNowMs - Date.now();
      const record: HostingLimitRecord = {
        userId: 'user-kuwait-1',
        dailyCount: 1,
        lastPublishedAtMs: fixedNowMs - (5 * 60 - 222) * 1000, // 3:42 remaining
        lastGameId: 'game-1'
      };

      mockAppContextValue.current = buildBaseContext({
        language: 'en',
        hostingLimitRecord: record,
        serverTimeOffsetMs: offsetMs
      });
      const htmlEn = renderToStaticMarkup(<CreateGameModal />);
      expect(htmlEn).toContain('data-hosting-state="cooldown-active"');
      expect(htmlEn).toContain('Post again in 3:42');
      expect(htmlEn).toContain('disabled=""');
      expect(htmlEn).not.toContain('Booking Restricted');

      mockAppContextValue.current = buildBaseContext({
        language: 'ar',
        hostingLimitRecord: record,
        serverTimeOffsetMs: offsetMs
      });
      const htmlAr = renderToStaticMarkup(<CreateGameModal />);
      expect(htmlAr).toContain('تقدر تنشر مرة ثانية بعد ٣:٤٢');
      expect(htmlAr).toContain('disabled=""');
    });

    it('disables publish button with neutral muted text when daily limit (3/3) is reached', () => {
      const fixedNowMs = Date.parse('2026-06-15T12:00:00Z');
      const offsetMs = fixedNowMs - Date.now();
      const record: HostingLimitRecord = {
        userId: 'user-kuwait-1',
        dailyCount: 3,
        lastPublishedAtMs: fixedNowMs - 30 * 60 * 1000,
        lastGameId: 'game-3'
      };

      mockAppContextValue.current = buildBaseContext({
        language: 'en',
        hostingLimitRecord: record,
        serverTimeOffsetMs: offsetMs
      });
      const htmlEn = renderToStaticMarkup(<CreateGameModal />);
      expect(htmlEn).toContain('data-hosting-state="daily-limit-reached"');
      expect(htmlEn).toContain('Daily posting limit reached. Resets at midnight.');
      expect(htmlEn).toContain('disabled=""');
      // Must NOT look like a moderation suspension banner
      expect(htmlEn).not.toContain('data-testid="booking-restricted-banner"');
      expect(htmlEn).not.toContain('Booking Restricted');

      mockAppContextValue.current = buildBaseContext({
        language: 'ar',
        hostingLimitRecord: record,
        serverTimeOffsetMs: offsetMs
      });
      const htmlAr = renderToStaticMarkup(<CreateGameModal />);
      expect(htmlAr).toContain('وصلت للحد اليومي للنشر. يتجدد الساعة ١٢ بالليل.');
    });

    it('does NOT restrict or show posting limits when editing an existing game (even at 0 remaining)', () => {
      const nowMs = Date.now();
      const record: HostingLimitRecord = {
        userId: 'user-kuwait-1',
        dailyCount: 3,
        lastPublishedAtMs: nowMs - 60 * 1000, // Both daily limit reached AND within 5 mins
        lastGameId: 'game-3'
      };

      mockAppContextValue.current = buildBaseContext({
        language: 'en',
        hostingLimitRecord: record,
        createGamePrefill: {
          id: 'existing-game-123',
          title: 'Existing Match',
          sport: 'Football',
          date: '2026-06-20',
          startTime: '20:00',
          endTime: '21:30',
          courtName: 'Mishref Arena',
          area: 'Mishref',
          maxPlayers: 10
        }
      });

      const html = renderToStaticMarkup(<CreateGameModal />);
      expect(html).toContain('Save Match Settings');
      expect(html).not.toContain('data-testid="hosting-limit-indicator"');
      expect(html).not.toContain('Daily posting limit reached');
      expect(html).not.toContain('disabled=""');
    });

    it('keeps admin-imposed organizing restrictions completely separate and unaffected by daily reset', () => {
      // User has 3 of 3 daily posts available (e.g. after Kuwait midnight reset) BUT canOrganize === false
      mockAppContextValue.current = buildBaseContext({
        currentUser: { ...CURRENT_USER, canOrganize: false },
        hostingLimitRecord: null
      });

      const html = renderToStaticMarkup(<CreateGameModal />);
      expect(html).toContain('data-testid="booking-restricted-banner"');
      expect(html).toContain('Account restricted from organizing games');
      expect(html).toContain('disabled=""');
      expect(html).not.toContain('data-testid="hosting-limit-indicator"');
    });

    it('formats bilingual copy helpers cleanly', () => {
      expect(toArabicDigits('3:42')).toBe('٣:٤٢');
      expect(getRemainingAllowanceText(2, 3, 'en')).toBe('2 of 3 posts remaining today');
      expect(getRemainingAllowanceText(2, 3, 'ar')).toBe('متبقي ٢ من ٣ منشورات اليوم');
      expect(getCooldownCountdownText(222000, 'en')).toBe('Post again in 3:42');
      expect(getCooldownCountdownText(222000, 'ar')).toBe('تقدر تنشر مرة ثانية بعد ٣:٤٢');
      expect(getDailyLimitReachedText('en')).toBe('Daily posting limit reached. Resets at midnight.');
      expect(getDailyLimitReachedText('ar')).toBe('وصلت للحد اليومي للنشر. يتجدد الساعة ١٢ بالليل.');
    });
  });

  describe('6. Authoritative Firestore Security Rules Verification', () => {
    const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
    const rulesContent = fs.readFileSync(rulesPath, 'utf-8');

    it('enforces Kuwait UTC+3 day calculation, 5-minute cooldown, and 3/day cap using request.time', () => {
      expect(rulesContent).toContain("function kuwaitDayNumber(ts)");
      expect(rulesContent).toContain("duration.value(3, 'h')");
      expect(rulesContent).toContain("match /hostingLimits/{userId}");
      expect(rulesContent).toContain("request.time >= resource.data.lastPublishedAt + duration.value(300, 's')");
      expect(rulesContent).toContain("resource.data.dailyCount < 3");
      expect(rulesContent).toContain("data.lastPublishedAt == request.time");
      expect(rulesContent).toContain("data.updatedAt == request.time");
      // Cannot delete limit record to reset allowance
      expect(rulesContent).toContain("allow delete: if false;");
    });

    it('atomically couples /games/{gameId} creation with /hostingLimits/{uid} to block direct Firestore bypasses', () => {
      expect(rulesContent).toContain("request.resource.data.createdAt == request.time");
      expect(rulesContent).toContain("existsAfter(/databases/$(database)/documents/hostingLimits/$(request.auth.uid))");
      expect(rulesContent).toContain("getAfter(/databases/$(database)/documents/hostingLimits/$(request.auth.uid)).data.userId == request.auth.uid");
      expect(rulesContent).toContain("getAfter(/databases/$(database)/documents/hostingLimits/$(request.auth.uid)).data.lastGameId == gameId");
      expect(rulesContent).toContain("getAfter(/databases/$(database)/documents/hostingLimits/$(request.auth.uid)).data.lastPublishedAt == request.time");
      expect(rulesContent).toContain("canUserOrganize()");
    });
  });
});
