/**
 * SEC-02 Authoritative Game Lifecycle & Kuwait (UTC+3) Expiration Utilities
 *
 * Pure, deterministic helpers shared across Firestore SDK wrappers, React UI,
 * migration utilities, and test suites. Mirrors the exact calculation enforced
 * server-side in `firestore.rules` (`computeKuwaitGameEndAt`).
 *
 * Kuwait Standard Time is fixed UTC+3 year-round with no Daylight Saving Time.
 */

import type { GameStatus } from '../types';

export const KUWAIT_UTC_OFFSET_MS = 3 * 60 * 60 * 1000;
export const DEFAULT_GAME_DURATION_MINUTES = 90;

const ISO_DATE_REGEX = /^20[2-9][0-9]-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
const TIME_24_REGEX = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

export interface GameScheduleLike {
  date?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  endAt?: unknown;
  status?: GameStatus | string | null;
  moderated?: boolean | null;
}

/**
 * Validates that a date string is strictly `YYYY-MM-DD` (years 2020–2099)
 * AND represents a real calendar date (rejects e.g. 2026-02-30 or 2026-04-31).
 */
export function isValidIsoDateString(date?: string | null): boolean {
  if (typeof date !== 'string') return false;
  const trimmed = date.trim();
  if (!ISO_DATE_REGEX.test(trimmed)) return false;

  const [yStr, mStr, dStr] = trimmed.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);

  const utcDate = new Date(Date.UTC(year, month - 1, day));
  return (
    utcDate.getUTCFullYear() === year &&
    utcDate.getUTCMonth() + 1 === month &&
    utcDate.getUTCDate() === day
  );
}

/**
 * Validates a 24-hour `HH:mm` time string (`00:00` through `23:59`).
 */
export function isValidTime24String(time?: string | null): boolean {
  if (typeof time !== 'string') return false;
  return TIME_24_REGEX.test(time.trim());
}

/**
 * Normalizes a game's `endTime` string:
 * - If `endTime` is a valid `HH:mm` string, returns it trimmed.
 * - If `endTime` is empty/omitted and `startTime` is valid `HH:mm`, computes `startTime + 90m` wrapped mod 24h.
 * - Otherwise returns `null` (fail-closed on malformed inputs).
 */
export function normalizeGameEndTime(
  startTime?: string | null,
  endTime?: string | null
): string | null {
  const trimmedEnd = typeof endTime === 'string' ? endTime.trim() : '';
  if (trimmedEnd) {
    return isValidTime24String(trimmedEnd) ? trimmedEnd : null;
  }

  const trimmedStart = typeof startTime === 'string' ? startTime.trim() : '';
  if (!isValidTime24String(trimmedStart)) {
    return null;
  }

  const [sh, sm] = trimmedStart.split(':').map(Number);
  const totalMin = sh * 60 + sm + DEFAULT_GAME_DURATION_MINUTES;
  const eh = Math.floor(totalMin / 60) % 24;
  const em = totalMin % 60;
  return `${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')}`;
}

/**
 * Safely parses a Firestore Timestamp, Date, `{ seconds, nanoseconds }`, or ISO string
 * into UTC epoch milliseconds. Returns `null` on missing, invalid, or malformed values.
 */
export function parseFirestoreTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;

  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  if (typeof value === 'object') {
    const obj = value as Record<string, any>;
    if (typeof obj.toMillis === 'function') {
      const ms = obj.toMillis();
      return typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
    }
    if (typeof obj.toDate === 'function') {
      const d = obj.toDate();
      if (d instanceof Date && Number.isFinite(d.getTime())) {
        return d.getTime();
      }
    }
    if (typeof obj.seconds === 'number' && Number.isFinite(obj.seconds)) {
      const nanos = typeof obj.nanoseconds === 'number' && Number.isFinite(obj.nanoseconds) ? obj.nanoseconds : 0;
      return obj.seconds * 1000 + Math.floor(nanos / 1_000_000);
    }
    return null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    // Only parse explicit ISO-8601 timestamps with timezone designator (Z or +/-HH:MM)
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
      return null;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }

  return null;
}

/**
 * Computes the exact scheduled end instant (UTC epoch milliseconds) for a game schedule
 * in Kuwait time (UTC+3), matching Firestore Security Rules `computeKuwaitGameEndAt`.
 *
 * Midnight-crossing rule:
 * If `endTime <= startTime` (e.g. 23:00 -> 01:00), the game ends on the next calendar day
 * in Kuwait (+24h), properly crossing month, leap-year, and Dec 31 -> Jan 1 year boundaries.
 *
 * Returns `null` if `date`, `startTime`, or `endTime` is malformed or represents a non-existent date.
 */
export function computeKuwaitGameEndMs(schedule: {
  date?: string | null;
  startTime?: string | null;
  endTime?: string | null;
}): number | null;
export function computeKuwaitGameEndMs(
  date?: string | null,
  startTime?: string | null,
  endTime?: string | null
): number | null;
export function computeKuwaitGameEndMs(
  dateOrSchedule?: string | null | { date?: string | null; startTime?: string | null; endTime?: string | null },
  startTimeArg?: string | null,
  endTimeArg?: string | null
): number | null {
  const schedule =
    typeof dateOrSchedule === 'object' && dateOrSchedule !== null
      ? dateOrSchedule
      : { date: dateOrSchedule, startTime: startTimeArg, endTime: endTimeArg };

  if (!isValidIsoDateString(schedule.date)) return null;

  const trimmedDate = schedule.date!.trim();
  const trimmedStart = typeof schedule.startTime === 'string' ? schedule.startTime.trim() : '';
  if (!isValidTime24String(trimmedStart)) return null;

  const resolvedEnd = normalizeGameEndTime(trimmedStart, schedule.endTime);
  if (!resolvedEnd) return null;

  const [year, month, day] = trimmedDate.split('-').map(Number);
  const [sH, sM] = trimmedStart.split(':').map(Number);
  const [eH, eM] = resolvedEnd.split(':').map(Number);

  const startMin = sH * 60 + sM;
  const endMin = eH * 60 + eM;

  // Kuwait midnight (00:00+03:00) expressed in UTC epoch ms
  const kuwaitMidnightUtcMs = Date.UTC(year, month - 1, day) - KUWAIT_UTC_OFFSET_MS;
  const dayOffsetMs = endMin <= startMin ? 24 * 60 * 60 * 1000 : 0;

  return kuwaitMidnightUtcMs + dayOffsetMs + endMin * 60 * 1000;
}

/**
 * Computes the canonical `Date` object to store as Firestore `endAt` (persisted as Timestamp).
 * Returns `null` if the schedule is invalid.
 */
export function computeCanonicalGameEndAtDate(schedule: {
  date?: string | null;
  startTime?: string | null;
  endTime?: string | null;
}): Date | null;
export function computeCanonicalGameEndAtDate(
  date?: string | null,
  startTime?: string | null,
  endTime?: string | null
): Date | null;
export function computeCanonicalGameEndAtDate(
  dateOrSchedule?: string | null | { date?: string | null; startTime?: string | null; endTime?: string | null },
  startTimeArg?: string | null,
  endTimeArg?: string | null
): Date | null {
  const ms =
    typeof dateOrSchedule === 'object' && dateOrSchedule !== null
      ? computeKuwaitGameEndMs(dateOrSchedule)
      : computeKuwaitGameEndMs(dateOrSchedule, startTimeArg, endTimeArg);
  return ms === null ? null : new Date(ms);
}

/**
 * Verifies that a game document has valid explicit schedule fields (`date`, `startTime`, `endTime`)
 * AND a canonical `endAt` timestamp that strictly matches `computeKuwaitGameEndMs`.
 * Mirrors Firestore Security Rules `hasValidCanonicalEndAt(data)`.
 */
export function hasConsistentCanonicalEndAt(game: GameScheduleLike): boolean {
  if (
    !isValidIsoDateString(game.date) ||
    !isValidTime24String(game.startTime) ||
    !isValidTime24String(game.endTime)
  ) {
    return false;
  }

  const endAtMs = parseFirestoreTimestampMs(game.endAt);
  if (endAtMs === null) return false;

  const computedMs = computeKuwaitGameEndMs({
    date: game.date,
    startTime: game.startTime,
    endTime: game.endTime
  });
  return computedMs !== null && endAtMs === computedMs;
}

/**
 * Calculates the authoritative scheduled end timestamp (UTC epoch ms) of a game in Kuwait time.
 *
 * - When `endAt` is present and consistent with the schedule (or schedule fields are absent), returns `endAt`.
 * - Otherwise computes strictly from `(date, startTime, endTime)` in Kuwait UTC+3.
 * - Rejects malformed dates/times by returning `null`.
 */
export function getKuwaitGameEndTimestamp(game: GameScheduleLike): number | null {
  const computedMs = computeKuwaitGameEndMs(game);
  if (game.endAt !== undefined && game.endAt !== null) {
    const endAtMs = parseFirestoreTimestampMs(game.endAt);
    if (endAtMs !== null) {
      // If schedule fields are present and valid, require consistency; otherwise prefer computed schedule
      if (computedMs !== null) {
        return endAtMs === computedMs ? endAtMs : computedMs;
      }
      return endAtMs;
    }
  }
  return computedMs;
}

/**
 * Returns `true` if a game has concluded in Kuwait timezone (UTC+3) relative to `nowMs`
 * (which should be authoritative server-adjusted time `Date.now() + serverTimeOffsetMs`),
 * or is already marked `Completed` / `Cancelled`.
 */
export function isGameExpiredKuwait(
  game: GameScheduleLike,
  nowMs: number = Date.now()
): boolean {
  if (game.status === 'Completed' || game.status === 'Cancelled') {
    return true;
  }
  const endTimestamp = getKuwaitGameEndTimestamp(game);
  if (endTimestamp === null) {
    if (!game.date || !isValidIsoDateString(game.date)) return false;
    const nowInKuwait = new Date(nowMs + KUWAIT_UTC_OFFSET_MS);
    const todayKuwaitStr = nowInKuwait.toISOString().split('T')[0];
    return game.date < todayKuwaitStr;
  }
  return nowMs >= endTimestamp;
}

/**
 * Fail-closed lifecycle check: returns `true` ONLY when a game is active, non-moderated,
 * and strictly before its validated scheduled end time.
 *
 * Mirrors Firestore Security Rules `isGameActionable(data)`:
 * - Terminal statuses (`Completed`, `Cancelled`) or unknown statuses -> `false`
 * - `moderated === true` -> `false`
 * - If `endAt` is present: must be valid & consistent with schedule and `nowMs < endAtMs`
 * - If `endAt` is absent (legacy unmigrated doc): must have valid schedule and `nowMs < computedMs`
 * - Malformed schedules or malformed `endAt` -> `false` (fail-closed)
 */
export function isGameActionableNow(
  game: GameScheduleLike,
  nowMs: number = Date.now()
): boolean {
  if (game.status !== 'Open' && game.status !== 'Almost Full' && game.status !== 'Full') {
    return false;
  }
  if (game.moderated === true) {
    return false;
  }

  if (game.endAt !== undefined && game.endAt !== null) {
    if (!hasConsistentCanonicalEndAt(game)) {
      return false;
    }
    const endAtMs = parseFirestoreTimestampMs(game.endAt)!;
    return nowMs < endAtMs;
  }

  // Legacy unmigrated game fallback (must still have valid explicit date, startTime, endTime)
  if (
    !isValidIsoDateString(game.date) ||
    !isValidTime24String(game.startTime) ||
    !isValidTime24String(game.endTime)
  ) {
    return false;
  }
  const computedMs = computeKuwaitGameEndMs(game);
  return computedMs !== null && nowMs < computedMs;
}

/**
 * Strict eligibility check for automatic expiration transition (`Open`/`Almost Full`/`Full` -> `Completed`).
 * Mirrors Firestore Security Rules `isGameEligibleForAutoCompletion(data)`.
 *
 * Missing or malformed `endAt` or inconsistent schedules ALWAYS return `false` (fail-closed).
 */
export function isGameEligibleForAutoCompletionNow(
  game: GameScheduleLike,
  nowMs: number = Date.now()
): boolean {
  if (game.status !== 'Open' && game.status !== 'Almost Full' && game.status !== 'Full') {
    return false;
  }
  if (game.moderated === true) {
    return false;
  }
  if (!hasConsistentCanonicalEndAt(game)) {
    return false;
  }
  const endAtMs = parseFirestoreTimestampMs(game.endAt)!;
  return nowMs >= endAtMs;
}

/**
 * Deterministic active status calculation from participant count and max capacity.
 */
export function computeExpectedActiveGameStatus(
  currentPlayers: number,
  maxPlayers: number
): 'Open' | 'Almost Full' | 'Full' {
  if (currentPlayers >= maxPlayers) return 'Full';
  if (currentPlayers >= maxPlayers - 1) return 'Almost Full';
  return 'Open';
}
