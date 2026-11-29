/**
 * SEC-02 Existing Game Schedule & Canonical `endAt` Migration Planner
 *
 * Pure, deterministic planner for backfilling canonical Firestore `endAt` timestamps
 * (and normalizing missing `endTime` using the existing deterministic +90m fallback)
 * onto legacy `/games/{gameId}` documents.
 *
 * Safety invariants:
 * - Idempotent: games already having a valid, consistent canonical `endAt` are untouched.
 * - Preserves all schedules, organizer/participant rosters, historical games, and statuses
 *   (including Completed and Cancelled).
 * - Never deletes any game document.
 * - Never guesses malformed or impossible calendar schedules; reports them explicitly for manual review.
 * - Carries document `updateTime` precondition so live execution rejects stale overwrites
 *   if a game was concurrently modified by an organizer, participant, or admin.
 */

import {
  computeCanonicalGameEndAtDate,
  hasConsistentCanonicalEndAt,
  isValidIsoDateString,
  isValidTime24String,
  normalizeGameEndTime,
  parseFirestoreTimestampMs
} from './gameLifecycle';

export interface LegacyGameDocSnapshot {
  gameId: string;
  updateTime?: string;
  data: Record<string, any>;
}

export type GameMigrationActionType =
  | 'backfill_end_at'
  | 'repair_inconsistent_end_at'
  | 'skip_already_valid'
  | 'report_malformed';

export interface GameMigrationAction {
  gameId: string;
  action: GameMigrationActionType;
  reason: string;
  updateTime?: string;
  patchPayload?: {
    endAt: Date;
    endTime?: string;
    updatedAtISO: string;
  };
  malformedDetails?: {
    date?: unknown;
    startTime?: unknown;
    endTime?: unknown;
    endAt?: unknown;
    status?: unknown;
  };
}

export interface GameMigrationPlan {
  totalGamesScanned: number;
  backfillsPlanned: number;
  repairsPlanned: number;
  alreadyValidSkipped: number;
  malformedCount: number;
  malformedGames: GameMigrationAction[];
  actions: GameMigrationAction[];
}

export function buildGameEndAtMigrationPlan(
  games: LegacyGameDocSnapshot[],
  nowISO: string = new Date().toISOString()
): GameMigrationPlan {
  const actions: GameMigrationAction[] = [];
  const malformedGames: GameMigrationAction[] = [];

  let backfillsPlanned = 0;
  let repairsPlanned = 0;
  let alreadyValidSkipped = 0;

  for (const snapshot of games) {
    const { gameId, updateTime, data } = snapshot;
    const rawDate = data.date;
    const rawStartTime = data.startTime;
    const rawEndTime = data.endTime;
    const rawEndAt = data.endAt;

    // 1. Already has valid explicit schedule and exact canonical endAt -> idempotent no-op
    if (hasConsistentCanonicalEndAt({
      date: rawDate,
      startTime: rawStartTime,
      endTime: rawEndTime,
      endAt: rawEndAt
    })) {
      alreadyValidSkipped += 1;
      actions.push({
        gameId,
        action: 'skip_already_valid',
        reason: 'Canonical endAt already exists and matches Kuwait schedule.',
        updateTime
      });
      continue;
    }

    // 2. Validate date and startTime strictly (never guess malformed dates/times)
    if (!isValidIsoDateString(rawDate)) {
      const entry: GameMigrationAction = {
        gameId,
        action: 'report_malformed',
        reason: `Invalid or non-existent calendar date: ${JSON.stringify(rawDate)}`,
        updateTime,
        malformedDetails: {
          date: rawDate,
          startTime: rawStartTime,
          endTime: rawEndTime,
          endAt: rawEndAt,
          status: data.status
        }
      };
      malformedGames.push(entry);
      actions.push(entry);
      continue;
    }

    if (!isValidTime24String(rawStartTime)) {
      const entry: GameMigrationAction = {
        gameId,
        action: 'report_malformed',
        reason: `Invalid startTime format (expected HH:mm): ${JSON.stringify(rawStartTime)}`,
        updateTime,
        malformedDetails: {
          date: rawDate,
          startTime: rawStartTime,
          endTime: rawEndTime,
          endAt: rawEndAt,
          status: data.status
        }
      };
      malformedGames.push(entry);
      actions.push(entry);
      continue;
    }

    // 3. Validate explicit endTime OR deterministically normalize empty endTime (+90m)
    const normalizedEndTime = normalizeGameEndTime(rawStartTime, rawEndTime);
    if (!normalizedEndTime) {
      const entry: GameMigrationAction = {
        gameId,
        action: 'report_malformed',
        reason: `Invalid endTime format (expected HH:mm): ${JSON.stringify(rawEndTime)}`,
        updateTime,
        malformedDetails: {
          date: rawDate,
          startTime: rawStartTime,
          endTime: rawEndTime,
          endAt: rawEndAt,
          status: data.status
        }
      };
      malformedGames.push(entry);
      actions.push(entry);
      continue;
    }

    const canonicalEndAt = computeCanonicalGameEndAtDate({
      date: rawDate,
      startTime: rawStartTime,
      endTime: normalizedEndTime
    });
    if (!canonicalEndAt) {
      const entry: GameMigrationAction = {
        gameId,
        action: 'report_malformed',
        reason: 'Could not compute canonical Kuwait endAt timestamp from schedule.',
        updateTime,
        malformedDetails: {
          date: rawDate,
          startTime: rawStartTime,
          endTime: rawEndTime,
          endAt: rawEndAt,
          status: data.status
        }
      };
      malformedGames.push(entry);
      actions.push(entry);
      continue;
    }

    const needsEndTimeBackfill = !isValidTime24String(rawEndTime);
    const hadExistingEndAt = rawEndAt !== undefined && rawEndAt !== null;
    const existingEndAtMs = parseFirestoreTimestampMs(rawEndAt);

    const patchPayload: { endAt: Date; endTime?: string; updatedAtISO: string } = {
      endAt: canonicalEndAt,
      updatedAtISO: nowISO
    };
    if (needsEndTimeBackfill) {
      patchPayload.endTime = normalizedEndTime;
    }

    if (hadExistingEndAt) {
      repairsPlanned += 1;
      actions.push({
        gameId,
        action: 'repair_inconsistent_end_at',
        reason:
          existingEndAtMs === null
            ? `Malformed non-timestamp endAt replaced with canonical ${canonicalEndAt.toISOString()}`
            : `Inconsistent endAt (${new Date(existingEndAtMs).toISOString()}) aligned to schedule ${canonicalEndAt.toISOString()}`,
        updateTime,
        patchPayload
      });
    } else {
      backfillsPlanned += 1;
      actions.push({
        gameId,
        action: 'backfill_end_at',
        reason: needsEndTimeBackfill
          ? `Backfill canonical endAt=${canonicalEndAt.toISOString()} and default endTime=${normalizedEndTime}`
          : `Backfill canonical endAt=${canonicalEndAt.toISOString()}`,
        updateTime,
        patchPayload
      });
    }
  }

  return {
    totalGamesScanned: games.length,
    backfillsPlanned,
    repairsPlanned,
    alreadyValidSkipped,
    malformedCount: malformedGames.length,
    malformedGames,
    actions
  };
}
