#!/usr/bin/env tsx
/**
 * SEC-17 Atomic Username Registry Migration & Audit CLI
 *
 * Audits all `/users` profiles and `/usernames` reservation documents in the La3ib named
 * Firestore database (`ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d`) and backfills
 * missing uncontested `/usernames/{normalizedUsername}` reservation documents.
 *
 * SAFETY DEFAULTS:
 * - Runs in `--dry-run` mode by default (ZERO writes unless `--execute` is passed).
 * - NEVER auto-renames users on duplicate username conflicts.
 * - NEVER overwrites an existing `/usernames/{normalized}` reservation (uses Firestore
 *   `currentDocument.exists=false` precondition on every write).
 * - Reports duplicate conflicts, ownership mismatches, invalid legacy handles, and orphaned
 *   reservations for explicit manual review.
 *
 * Usage:
 *   # 1. Dry-run audit (default):
 *   npx tsx scripts/migrate-usernames.ts --dry-run
 *
 *   # 2. Execute uncontested reservation backfill:
 *   npx tsx scripts/migrate-usernames.ts --execute
 */

import { getGoogleServiceAccountAccessToken, parseServiceAccountJson } from '../src/lib/serverAuth';
import {
  planUsernameMigration,
  type ExistingReservationInput,
  type LegacyUserUsernameInput
} from '../src/lib/usernameMigration';

const DEFAULT_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'influential-odyssey-hggh3';
const DEFAULT_DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID || 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d';

interface CliOptions {
  projectId: string;
  databaseId: string;
  execute: boolean;
  help: boolean;
}

function printHelp(): void {
  console.log(`
La3ib SEC-17 Username Reservation Migration & Audit CLI

Usage:
  npx tsx scripts/migrate-usernames.ts [options]

Options:
  --dry-run                         Audit and preview only — ZERO writes (default)
  --execute                         Commit uncontested missing /usernames/{normalized} reservations
  --project <project-id>            Firebase project ID (default: ${DEFAULT_PROJECT_ID})
  --database <database-id>          Firestore database ID (default: ${DEFAULT_DATABASE_ID})
  --help, -h                        Show this help message

Authentication (provide ONE via environment variable):
  GOOGLE_OAUTH_ACCESS_TOKEN         OAuth2 access token with Cloud Datastore/Firestore scope
  FIREBASE_SERVICE_ACCOUNT_JSON     JSON string of a Google Cloud / Firebase service account key
  FIREBASE_ADMIN_ID_TOKEN           Firebase ID token of an active /admins/{uid} user
`);
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    projectId: DEFAULT_PROJECT_ID,
    databaseId: DEFAULT_DATABASE_ID,
    execute: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--execute') {
      opts.execute = true;
    } else if (arg === '--dry-run') {
      opts.execute = false;
    } else if (arg === '--project' && argv[i + 1]) {
      opts.projectId = argv[++i].trim();
    } else if (arg === '--database' && argv[i + 1]) {
      opts.databaseId = argv[++i].trim();
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  return opts;
}

function decodeFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('stringValue' in val) return val.stringValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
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

async function resolveBearerToken(): Promise<string> {
  if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN?.trim()) {
    return process.env.GOOGLE_OAUTH_ACCESS_TOKEN.trim();
  }
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()) {
    const creds = parseServiceAccountJson(process.env.FIREBASE_SERVICE_ACCOUNT_JSON.trim());
    if (!creds) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not a valid Google service account JSON object.');
    }
    const token = await getGoogleServiceAccountAccessToken(creds, [
      'https://www.googleapis.com/auth/datastore'
    ]);
    if (!token) {
      throw new Error('Failed to mint Google OAuth access token from FIREBASE_SERVICE_ACCOUNT_JSON.');
    }
    return token;
  }
  if (process.env.FIREBASE_ADMIN_ID_TOKEN?.trim()) {
    return process.env.FIREBASE_ADMIN_ID_TOKEN.trim();
  }
  throw new Error(
    'Missing credentials. Set GOOGLE_OAUTH_ACCESS_TOKEN, FIREBASE_SERVICE_ACCOUNT_JSON, or FIREBASE_ADMIN_ID_TOKEN.'
  );
}

async function listCollectionDocs(
  projectId: string,
  databaseId: string,
  token: string,
  collectionName: string
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  const results: Array<{ id: string; data: Record<string, any> }> = [];
  let pageToken: string | undefined;
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/${encodeURIComponent(collectionName)}`;

  do {
    const url = new URL(baseUrl);
    url.searchParams.set('pageSize', '200');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
    });
    if (res.status === 404) break;
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Failed listing /${collectionName}: HTTP ${res.status} ${body}`);
    }
    const json = (await res.json()) as { documents?: any[]; nextPageToken?: string };
    for (const doc of json.documents || []) {
      const id = String(doc.name || '').split('/').pop() || '';
      results.push({ id, data: decodeDocFields(doc.fields) });
    }
    pageToken = json.nextPageToken;
  } while (pageToken);

  return results;
}

async function createReservationIfAbsent(
  projectId: string,
  databaseId: string,
  token: string,
  normalizedUsername: string,
  uid: string,
  nowIso: string
): Promise<'created' | 'already_exists'> {
  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/usernames/${encodeURIComponent(normalizedUsername)}`
  );
  // Precondition guarantees we NEVER overwrite a concurrent registration or existing owner.
  url.searchParams.set('currentDocument.exists', 'false');

  const res = await fetch(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({
      fields: {
        uid: { stringValue: uid },
        username: { stringValue: normalizedUsername },
        updatedAt: { timestampValue: nowIso },
        migratedBy: { stringValue: 'sec17-migrate-usernames-cli' }
      }
    })
  });

  if (res.status === 409 || res.status === 412) {
    return 'already_exists';
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed creating /usernames/${normalizedUsername}: HTTP ${res.status} ${body}`);
  }
  return 'created';
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const token = await resolveBearerToken();
  const [userDocs, reservationDocs] = await Promise.all([
    listCollectionDocs(opts.projectId, opts.databaseId, token, 'users'),
    listCollectionDocs(opts.projectId, opts.databaseId, token, 'usernames')
  ]);

  const users: LegacyUserUsernameInput[] = userDocs.map(d => ({
    uid: d.id,
    username: typeof d.data.username === 'string' ? d.data.username : undefined,
    createdAt: typeof d.data.createdAt === 'string' ? d.data.createdAt : undefined
  }));

  const reservations: ExistingReservationInput[] = reservationDocs.map(d => ({
    normalized: d.id,
    uid: typeof d.data.uid === 'string' ? d.data.uid : '',
    username: typeof d.data.username === 'string' ? d.data.username : undefined
  }));

  const plan = planUsernameMigration(users, reservations);
  const dupConflicts = plan.conflicts.filter(c => c.type === 'duplicate_across_users');
  const mismatchConflicts = plan.conflicts.filter(c => c.type === 'ownership_mismatch');
  const invalidConflicts = plan.conflicts.filter(c => c.type === 'invalid_username');
  const orphanConflicts = plan.conflicts.filter(c => c.type === 'orphaned_reservation');

  console.log(`Target project:       ${opts.projectId}`);
  console.log(`Target database:      ${opts.databaseId}`);
  console.log(`Mode:                 ${opts.execute ? 'EXECUTE (writes enabled)' : 'DRY-RUN (no writes)'}`);
  console.log(`Users scanned:        ${plan.totalUsersScanned}`);
  console.log(`Reservations scanned: ${plan.totalReservationsScanned}`);
  console.log(`Already consistent:   ${plan.alreadyConsistentCount}`);
  console.log(`Uncontested backfill: ${plan.actions.length}`);
  console.log(`Duplicate conflicts:  ${dupConflicts.length}`);
  console.log(`Ownership mismatches: ${mismatchConflicts.length}`);
  console.log(`Invalid usernames:    ${invalidConflicts.length}`);
  console.log(`Orphaned reservations:${orphanConflicts.length}`);

  if (plan.conflicts.length > 0) {
    console.log('\n[AUDIT FINDINGS — NO AUTOMATIC OVERWRITES OR RENAMES]:');
    for (const c of plan.conflicts) {
      console.log(`  - [${c.type}] ${c.details}`);
    }
  }

  if (!opts.execute) {
    console.log('\nDRY-RUN complete. No documents were modified. Re-run with --execute to backfill uncontested reservations.');
    return;
  }

  let createdCount = 0;
  let skippedConcurrent = 0;
  const nowIso = new Date().toISOString();

  for (const item of plan.actions) {
    const outcome = await createReservationIfAbsent(
      opts.projectId,
      opts.databaseId,
      token,
      item.normalized,
      item.uid,
      nowIso
    );
    if (outcome === 'created') {
      createdCount++;
    } else {
      skippedConcurrent++;
      console.log(`  [SKIPPED] @${item.normalized} already created concurrently.`);
    }
  }

  console.log(`\nMigration complete: created=${createdCount}, skippedConcurrent=${skippedConcurrent}.`);
}

main().catch(err => {
  console.error('[migrate-usernames] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
