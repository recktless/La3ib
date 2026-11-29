#!/usr/bin/env tsx
/**
 * SEC-01 Authoritative Moderation Migration CLI
 *
 * Safely migrates legacy moderation fields (`isBanned`, `banReason`, `banExpiresAt`,
 * `bannedAt`, `bannedBy`, `canOrganize`) from `/users/{uid}` into the dedicated
 * protected `/userModeration/{uid}` collection in the La3ib named Firestore database.
 *
 * SAFETY DEFAULTS:
 * - Runs in `--dry-run` mode by default (ZERO writes).
 * - Requires explicit `--execute` flag to commit writes.
 * - Optional `--clean-public-reasons` scrubs private `banReason` / `bannedBy` from `/users/{uid}`
 *   ONLY AFTER verifying the authoritative `/userModeration/{uid}` write succeeded.
 * - Idempotent: never overwrites existing `/userModeration/{uid}` decisions and never defaults
 *   restricted accounts to unrestricted.
 *
 * Usage:
 *   # 1. Dry-run preview (recommended first):
 *   FIREBASE_ADMIN_ID_TOKEN="<admin-firebase-id-token>" ADMIN_UID="<admin-uid>" \
 *     npx tsx scripts/migrate-user-moderation.ts --dry-run
 *
 *   # 2. Execute migration (after reviewing dry-run output):
 *   FIREBASE_ADMIN_ID_TOKEN="<admin-firebase-id-token>" ADMIN_UID="<admin-uid>" \
 *     npx tsx scripts/migrate-user-moderation.ts --execute
 *
 *   # 3. Optional cleanup of legacy private banReason/bannedBy from public /users/{uid}:
 *   FIREBASE_ADMIN_ID_TOKEN="<admin-firebase-id-token>" ADMIN_UID="<admin-uid>" \
 *     npx tsx scripts/migrate-user-moderation.ts --execute --clean-public-reasons
 */

import {
  buildModerationMigrationPlan,
  type LegacyUserDocSnapshot
} from '../src/lib/moderationMigration';

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'influential-odyssey-hggh3';
const DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID || 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d';

const args = new Set(process.argv.slice(2));
const isExecuteMode = args.has('--execute');
const isDryRun = !isExecuteMode || args.has('--dry-run');
const scrubPublicReasons = args.has('--clean-public-reasons');

const authToken = process.env.FIREBASE_ADMIN_ID_TOKEN || process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '';
const actorUid = process.env.ADMIN_UID || 'migration-script-admin';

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

async function listCollectionDocs(collectionName: string): Promise<Array<{ id: string; data: Record<string, any> }>> {
  const results: Array<{ id: string; data: Record<string, any> }> = [];
  let pageToken: string | undefined;
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${collectionName}`;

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
      throw new Error(`Failed listing ${collectionName}: HTTP ${res.status} ${text}`);
    }

    const body = (await res.json()) as {
      documents?: Array<{ name: string; fields?: Record<string, any> }>;
      nextPageToken?: string;
    };

    for (const d of body.documents || []) {
      const id = d.name.split('/').pop() || '';
      if (id) {
        results.push({ id, data: decodeDocFields(d.fields) });
      }
    }
    pageToken = body.nextPageToken;
  } while (pageToken);

  return results;
}

async function patchDoc(path: string, payload: Record<string, any>): Promise<void> {
  const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${path}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: encodeDocFields(payload) })
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`PATCH ${path} failed: HTTP ${res.status} ${text}`);
  }
}

async function scrubFieldsFromPublicUserDoc(userId: string, fieldsToRemove: string[]): Promise<void> {
  if (fieldsToRemove.length === 0) return;
  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/users/${encodeURIComponent(userId)}`
  );
  for (const field of fieldsToRemove) {
    url.searchParams.append('updateMask.fieldPaths', field);
  }
  const res = await fetch(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: {} })
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Scrubbing public fields on users/${userId} failed: HTTP ${res.status} ${text}`);
  }
}

async function main() {
  console.log('=== La3ib SEC-01 User Moderation Migration Utility ===');
  console.log(`Project:   ${PROJECT_ID}`);
  console.log(`Database:  ${DATABASE_ID}`);
  console.log(`Mode:      ${isDryRun ? 'DRY-RUN (no writes will be performed)' : 'EXECUTE (live writes enabled)'}`);
  console.log(`Scrub PII: ${scrubPublicReasons ? 'YES (remove banReason/bannedBy from /users/{uid})' : 'NO'}`);

  if (!authToken) {
    console.error('\nERROR: Missing FIREBASE_ADMIN_ID_TOKEN (or GOOGLE_OAUTH_ACCESS_TOKEN) environment variable.');
    console.error('Provide an authenticated admin token before running against Firestore.');
    process.exit(1);
  }

  const [userDocs, existingModDocs] = await Promise.all([
    listCollectionDocs('users'),
    listCollectionDocs('userModeration')
  ]);

  const legacySnapshots: LegacyUserDocSnapshot[] = userDocs.map((u) => ({
    userId: u.id,
    data: u.data
  }));

  const existingModMap: Record<string, Record<string, any> | null> = {};
  for (const m of existingModDocs) {
    existingModMap[m.id] = m.data;
  }

  const plan = buildModerationMigrationPlan(legacySnapshots, existingModMap, {
    actorUid,
    scrubPublicPrivateReasons: scrubPublicReasons
  });

  console.log('\n--- Migration Plan Summary ---');
  console.log(`Total /users scanned:              ${plan.totalUsersScanned}`);
  console.log(`Restricted users detected:         ${plan.restrictedUsersFound}`);
  console.log(`New /userModeration docs planned:  ${plan.createsPlanned}`);
  console.log(`Timestamp backfills planned:       ${plan.backfillsPlanned}`);
  console.log(`Already migrated (preserved):      ${plan.alreadyMigratedSkipped}`);
  console.log(`Unrestricted (no-op):              ${plan.unrestrictedSkipped}`);
  console.log(`Public docs with private reasons:  ${plan.publicDocsWithPrivateReasonsToScrub}`);

  const actionable = plan.actions.filter(
    (a) => a.action === 'create_moderation_doc' || a.action === 'backfill_moderation_doc' || (a.publicProfileFieldsToScrub?.length || 0) > 0
  );

  for (const item of actionable) {
    console.log(`  [${item.action}] uid=${item.userId} — ${item.reason}`);
    if (item.publicProfileFieldsToScrub?.length) {
      console.log(`      -> scrub public fields: ${item.publicProfileFieldsToScrub.join(', ')}`);
    }
  }

  if (isDryRun) {
    console.log('\nDRY-RUN COMPLETE. Zero documents were modified.');
    console.log('Re-run with --execute to apply this migration.');
    return;
  }

  let applied = 0;
  let scrubbed = 0;
  for (const item of actionable) {
    if ((item.action === 'create_moderation_doc' || item.action === 'backfill_moderation_doc') && item.moderationPayload) {
      await patchDoc(`userModeration/${encodeURIComponent(item.userId)}`, item.moderationPayload);
      applied += 1;
    }
    if (scrubPublicReasons && item.publicProfileFieldsToScrub?.length) {
      await scrubFieldsFromPublicUserDoc(item.userId, item.publicProfileFieldsToScrub);
      scrubbed += 1;
    }
  }

  console.log(`\nMIGRATION COMPLETE. Wrote ${applied} /userModeration documents; scrubbed ${scrubbed} public user profiles.`);
}

main().catch((err) => {
  console.error('[Migration Failed]', err?.message || err);
  process.exit(1);
});
