#!/usr/bin/env tsx
/**
 * SEC-02 Authoritative Game Expiration (`endAt`) Migration CLI
 *
 * Safely backfills the canonical Firestore `endAt` timestamp (and normalizes missing
 * `endTime` via the deterministic +90m rule) on existing `/games/{gameId}` documents
 * in the La3ib named Firestore database.
 *
 * SAFETY DEFAULTS:
 * - Runs in `--dry-run` mode by default (ZERO writes).
 * - Requires explicit `--execute` flag to commit writes.
 * - Preserves all existing schedules, statuses (including Completed and Cancelled),
 *   organizers, participants, and historical records. Never deletes games.
 * - Reports malformed legacy schedules explicitly without guessing.
 * - Uses Firestore REST `currentDocument.updateTime` optimistic concurrency preconditions
 *   on every PATCH so stale migration writes NEVER overwrite concurrent authorized changes.
 *
 * Usage (Linux/macOS):
 *   # 1. Dry-run preview (recommended first):
 *   FIREBASE_ADMIN_ID_TOKEN="<admin-firebase-id-token>" \
 *     npx tsx scripts/migrate-game-end-at.ts --dry-run
 *
 *   # 2. Execute migration (after reviewing dry-run output):
 *   FIREBASE_ADMIN_ID_TOKEN="<admin-firebase-id-token>" \
 *     npx tsx scripts/migrate-game-end-at.ts --execute
 *
 * Usage (Windows PowerShell):
 *   $env:FIREBASE_ADMIN_ID_TOKEN="<admin-firebase-id-token>"
 *   npx tsx scripts/migrate-game-end-at.ts --dry-run
 *   npx tsx scripts/migrate-game-end-at.ts --execute
 */

import {
  buildGameEndAtMigrationPlan,
  type LegacyGameDocSnapshot
} from '../src/lib/gameLifecycleMigration';

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'influential-odyssey-hggh3';
const DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID || 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d';

const args = new Set(process.argv.slice(2));
const isExecuteMode = args.has('--execute');
const isDryRun = !isExecuteMode || args.has('--dry-run');

const authToken = process.env.FIREBASE_ADMIN_ID_TOKEN || process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '';

function decodeFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('stringValue' in val) return val.stringValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('mapValue' in val) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val.mapValue?.fields || {})) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  if ('arrayValue' in val) {
    return (val.arrayValue?.values || []).map(decodeFirestoreValue);
  }
  return undefined;
}

function decodeDocFields(fields: Record<string, any> | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  if (!fields) return out;
  for (const [k, v] of Object.entries(fields)) {
    out[k] = decodeFirestoreValue(v);
  }
  return out;
}

function encodeFirestoreValue(val: any): Record<string, any> {
  if (val === null || val === undefined) return { nullValue: null };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  return { stringValue: String(val) };
}

function encodeDocFields(payload: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) {
      fields[k] = encodeFirestoreValue(v);
    }
  }
  return fields;
}

async function listGameDocs(): Promise<LegacyGameDocSnapshot[]> {
  const results: LegacyGameDocSnapshot[] = [];
  let pageToken: string | undefined;
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/games`;

  do {
    const url = new URL(baseUrl);
    url.searchParams.set('pageSize', '200');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${authToken}`,
        Accept: 'application/json'
      }
    });

    if (res.status === 404) break;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Failed listing /games: HTTP ${res.status} ${text}`);
    }

    const body = (await res.json()) as {
      documents?: Array<{ name: string; updateTime?: string; fields?: Record<string, any> }>;
      nextPageToken?: string;
    };

    for (const d of body.documents || []) {
      const gameId = d.name.split('/').pop() || '';
      if (gameId) {
        results.push({
          gameId,
          updateTime: d.updateTime,
          data: decodeDocFields(d.fields)
        });
      }
    }
    pageToken = body.nextPageToken;
  } while (pageToken);

  return results;
}

async function patchGameWithConcurrencyGuard(
  gameId: string,
  payload: Record<string, any>,
  expectedUpdateTime?: string
): Promise<'updated' | 'conflict_skipped'> {
  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/games/${encodeURIComponent(gameId)}`
  );

  for (const field of Object.keys(payload)) {
    url.searchParams.append('updateMask.fieldPaths', field);
  }
  // Optimistic concurrency precondition: reject write if document changed since scan
  if (expectedUpdateTime) {
    url.searchParams.set('currentDocument.updateTime', expectedUpdateTime);
  } else {
    url.searchParams.set('currentDocument.exists', 'true');
  }

  const res = await fetch(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: encodeDocFields(payload) })
  });

  if (res.status === 400 || res.status === 409 || res.status === 412) {
    const text = await res.text().catch(() => '');
    if (text.includes('FAILED_PRECONDITION') || text.includes('update_time') || res.status === 412) {
      console.warn(`  [CONFLICT SKIPPED] games/${gameId} was modified concurrently; re-run migration to re-evaluate.`);
      return 'conflict_skipped';
    }
    throw new Error(`PATCH games/${gameId} failed: HTTP ${res.status} ${text}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`PATCH games/${gameId} failed: HTTP ${res.status} ${text}`);
  }

  return 'updated';
}

async function main() {
  console.log('=== La3ib SEC-02 Game Canonical endAt Migration Utility ===');
  console.log(`Project:  ${PROJECT_ID}`);
  console.log(`Database: ${DATABASE_ID}`);
  console.log(`Mode:     ${isDryRun ? 'DRY-RUN (no writes will be performed)' : 'EXECUTE (live writes enabled)'}`);

  if (!authToken) {
    console.error('\nERROR: Missing FIREBASE_ADMIN_ID_TOKEN (or GOOGLE_OAUTH_ACCESS_TOKEN) environment variable.');
    console.error('Provide an authenticated admin token before running against Firestore.');
    process.exit(1);
  }

  const gameDocs = await listGameDocs();
  const plan = buildGameEndAtMigrationPlan(gameDocs);

  console.log('\n--- Migration Plan Summary ---');
  console.log(`Total /games scanned:             ${plan.totalGamesScanned}`);
  console.log(`New endAt backfills planned:      ${plan.backfillsPlanned}`);
  console.log(`Inconsistent endAt repairs:       ${plan.repairsPlanned}`);
  console.log(`Already valid (idempotent skip):  ${plan.alreadyValidSkipped}`);
  console.log(`Malformed legacy schedules:       ${plan.malformedCount}`);

  const actionable = plan.actions.filter(
    (a) => a.action === 'backfill_end_at' || a.action === 'repair_inconsistent_end_at'
  );

  for (const item of actionable) {
    console.log(`  [${item.action}] gameId=${item.gameId} — ${item.reason}`);
  }

  if (plan.malformedGames.length > 0) {
    console.log('\n--- Malformed Legacy Schedules (Manual Admin Review Required) ---');
    for (const bad of plan.malformedGames) {
      console.warn(`  [MALFORMED] gameId=${bad.gameId} — ${bad.reason}`, bad.malformedDetails);
    }
  }

  if (isDryRun) {
    console.log('\nDRY-RUN COMPLETE. Zero documents were modified.');
    console.log('Re-run with --execute to apply this migration.');
    return;
  }

  let updated = 0;
  let conflicts = 0;
  for (const item of actionable) {
    if (!item.patchPayload) continue;
    const outcome = await patchGameWithConcurrencyGuard(
      item.gameId,
      item.patchPayload,
      item.updateTime
    );
    if (outcome === 'updated') {
      updated += 1;
    } else {
      conflicts += 1;
    }
  }

  console.log(`\nMIGRATION COMPLETE. Updated ${updated} games; skipped ${conflicts} concurrent conflicts; ${plan.malformedCount} malformed games reported.`);
}

main().catch((err) => {
  console.error('[Migration Failed]', err?.message || err);
  process.exit(1);
});
