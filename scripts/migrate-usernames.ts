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
 * - Targets project `influential-odyssey-hggh3` and named database
 *   `ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d` (blocks `(default)` unless
 *   `--allow-default-database` is explicitly passed).
 * - NEVER auto-renames users on duplicate username conflicts.
 * - NEVER overwrites an existing `/usernames/{normalized}` reservation (enforces Firestore
 *   `currentDocument.exists=false` precondition on every write).
 * - Writes strictly `firestore.rules`-compliant reservation payloads:
 *   `{ uid, username, normalized, createdAt, updatedAt }` with string timestamps <= 64 chars.
 * - Reports duplicate conflicts, ownership mismatches, invalid legacy handles, orphaned
 *   reservations, and legacy reservation schema anomalies for explicit manual review.
 *
 * Usage:
 *   # 1. Dry-run audit (default):
 *   FIREBASE_ADMIN_ID_TOKEN="<admin-id-token>" npx tsx scripts/migrate-usernames.ts --dry-run
 *
 *   # 2. Execute uncontested reservation backfill:
 *   FIREBASE_ADMIN_ID_TOKEN="<admin-id-token>" npx tsx scripts/migrate-usernames.ts --execute
 */

import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  getGoogleServiceAccountAccessToken,
  parseServiceAccountJson
} from '../src/lib/serverAuth';
import {
  planUsernameMigration,
  type ExistingReservationInput,
  type LegacyUserUsernameInput,
  type UsernameBackfillAction,
  type UsernameMigrationPlan
} from '../src/lib/usernameMigration';
import { NORMALIZED_USERNAME_REGEX } from '../src/lib/usernameService';

const VALID_DOC_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

export type MigrationAuthMode = 'google_oauth' | 'service_account' | 'firebase_admin_id_token';

export interface UsernameMigrationCliOptions {
  projectId: string;
  databaseId: string;
  execute: boolean;
  allowDefaultDatabase: boolean;
  help: boolean;
}

export interface LegacyReservationSchemaWarning {
  normalized: string;
  uid: string;
  issues: string[];
}

export interface UsernameMigrationFailure {
  normalized: string;
  uid: string;
  error: string;
}

export interface UsernameMigrationRunResult {
  mode: 'dry-run' | 'execute';
  projectId: string;
  databaseId: string;
  authMode: MigrationAuthMode;
  plan: UsernameMigrationPlan;
  legacyReservationSchemaWarnings: LegacyReservationSchemaWarning[];
  createdCount: number;
  skippedConcurrent: number;
  failedCount: number;
  failures: UsernameMigrationFailure[];
}

export interface UsernameMigrationRunnerDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  nowIso?: string;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
}

function getDefaultProjectId(env: NodeJS.ProcessEnv = process.env): string {
  return env.FIREBASE_PROJECT_ID?.trim() || DEFAULT_FIREBASE_PROJECT_ID;
}

function getDefaultDatabaseId(env: NodeJS.ProcessEnv = process.env): string {
  return env.FIRESTORE_DATABASE_ID?.trim() || DEFAULT_FIRESTORE_DATABASE_ID;
}

export function printHelp(env: NodeJS.ProcessEnv = process.env): void {
  console.log(`
La3ib SEC-17 Username Reservation Migration & Audit CLI

Usage:
  npx tsx scripts/migrate-usernames.ts [options]

Options:
  --dry-run                         Audit and preview only — ZERO writes (default)
  --execute                         Commit uncontested missing /usernames/{normalized} reservations
  --project <project-id>            Firebase project ID (default: ${getDefaultProjectId(env)})
  --database <database-id>          Firestore database ID (default: ${getDefaultDatabaseId(env)})
  --allow-default-database          Explicitly permit targeting the "(default)" database (not used in La3ib prod)
  --help, -h                        Show this help message

Authentication (provide ONE via environment variable):
  GOOGLE_OAUTH_ACCESS_TOKEN         OAuth2 access token with Cloud Datastore/Firestore scope
  GOOGLE_ACCESS_TOKEN               Alias for GOOGLE_OAUTH_ACCESS_TOKEN
  FIREBASE_SERVICE_ACCOUNT_JSON     JSON string of a Google Cloud / Firebase service account key
  FIREBASE_ADMIN_ID_TOKEN           Firebase ID token of an active, email-verified /admins/{uid} user
`);
}

function readRequiredFlagValue(argv: string[], idx: number, flag: string): string {
  const next = argv[idx + 1];
  if (!next || next.startsWith('--')) {
    throw new Error(`Missing value for ${flag}.`);
  }
  const trimmed = next.trim();
  if (!trimmed) {
    throw new Error(`Empty value provided for ${flag}.`);
  }
  return trimmed;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): UsernameMigrationCliOptions {
  const opts: UsernameMigrationCliOptions = {
    projectId: getDefaultProjectId(env),
    databaseId: getDefaultDatabaseId(env),
    execute: false,
    allowDefaultDatabase: false,
    help: false
  };

  let sawExecute = false;
  let sawDryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--execute') {
      sawExecute = true;
      opts.execute = true;
    } else if (arg === '--dry-run') {
      sawDryRun = true;
      opts.execute = false;
    } else if (arg === '--allow-default-database') {
      opts.allowDefaultDatabase = true;
    } else if (arg === '--project') {
      opts.projectId = readRequiredFlagValue(argv, i, '--project');
      i += 1;
    } else if (arg === '--database') {
      opts.databaseId = readRequiredFlagValue(argv, i, '--database');
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  if (sawExecute && sawDryRun) {
    throw new Error('Cannot combine --dry-run and --execute. Choose one mode explicitly.');
  }

  if (!opts.help) {
    if (!opts.projectId || opts.projectId.includes('/')) {
      throw new Error(`Invalid Firebase project ID: "${opts.projectId}".`);
    }
    if (!opts.databaseId || opts.databaseId.includes('/')) {
      throw new Error(`Invalid Firestore database ID: "${opts.databaseId}".`);
    }
    if (opts.databaseId === '(default)' && !opts.allowDefaultDatabase) {
      throw new Error(
        `Refusing to target "(default)" database. La3ib uses named database "${DEFAULT_FIRESTORE_DATABASE_ID}". ` +
          'Pass --allow-default-database only if you intentionally target a non-production default database.'
      );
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

export async function resolveBearerToken(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<{ token: string; authMode: MigrationAuthMode }> {
  const oauthToken = env.GOOGLE_OAUTH_ACCESS_TOKEN?.trim() || env.GOOGLE_ACCESS_TOKEN?.trim();
  if (oauthToken) {
    return { token: oauthToken, authMode: 'google_oauth' };
  }
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()) {
    const creds = parseServiceAccountJson(env.FIREBASE_SERVICE_ACCOUNT_JSON.trim());
    if (!creds) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not a valid Google service account JSON object.');
    }
    const token = await getGoogleServiceAccountAccessToken(
      creds,
      ['https://www.googleapis.com/auth/datastore'],
      fetchImpl
    );
    if (!token) {
      throw new Error('Failed to mint Google OAuth access token from FIREBASE_SERVICE_ACCOUNT_JSON.');
    }
    return { token, authMode: 'service_account' };
  }
  if (env.FIREBASE_ADMIN_ID_TOKEN?.trim()) {
    return { token: env.FIREBASE_ADMIN_ID_TOKEN.trim(), authMode: 'firebase_admin_id_token' };
  }
  throw new Error(
    'Missing credentials. Set FIREBASE_ADMIN_ID_TOKEN (active email-verified admin), ' +
      'GOOGLE_OAUTH_ACCESS_TOKEN / GOOGLE_ACCESS_TOKEN, or FIREBASE_SERVICE_ACCOUNT_JSON.'
  );
}

/**
 * Builds a Firestore REST `fields` payload for `/usernames/{normalized}` that strictly
 * satisfies `firestore.rules` (SEC-17):
 * - Required keys: `uid`, `username`, `normalized`, `createdAt`
 * - Allowed keys ONLY: `uid`, `username`, `normalized`, `createdAt`, `updatedAt`
 * - `normalized` matches `^[a-z0-9_]{3,25}$`
 * - `username` is a string 3..25 chars with `username.lower() == normalized`
 * - `createdAt` and `updatedAt` are ISO strings <= 64 chars (NOT Firestore Timestamp)
 */
export function buildUsernameReservationFields(
  action: UsernameBackfillAction,
  nowIso: string
): Record<string, { stringValue: string }> {
  const uid = String(action.uid || '').trim();
  if (!VALID_DOC_ID_REGEX.test(uid)) {
    throw new Error(`Invalid user UID "${action.uid}" for username reservation.`);
  }

  const normalized = String(action.normalized || '').trim().toLowerCase();
  if (!NORMALIZED_USERNAME_REGEX.test(normalized)) {
    throw new Error(`Invalid normalized username "${action.normalized}". Must match ^[a-z0-9_]{3,25}$.`);
  }

  const rawDisplay = typeof action.username === 'string' ? action.username.trim().replace(/^@+/, '') : '';
  const displayUsername =
    rawDisplay.length >= 3 && rawDisplay.length <= 25 && rawDisplay.toLowerCase() === normalized
      ? rawDisplay
      : normalized;

  const safeNowIso = (nowIso || new Date().toISOString()).trim().slice(0, 64);
  const rawCreatedAt = typeof action.createdAt === 'string' ? action.createdAt.trim() : '';
  const safeCreatedAt = rawCreatedAt.length > 0 && rawCreatedAt.length <= 64 ? rawCreatedAt : safeNowIso;

  return {
    uid: { stringValue: uid },
    username: { stringValue: displayUsername },
    normalized: { stringValue: normalized },
    createdAt: { stringValue: safeCreatedAt },
    updatedAt: { stringValue: safeNowIso }
  };
}

function inspectLegacyReservationSchema(
  docId: string,
  rawFields: Record<string, any> | undefined
): LegacyReservationSchemaWarning | null {
  const issues: string[] = [];
  const uid = decodeFirestoreValue(rawFields?.uid);
  const normalized = decodeFirestoreValue(rawFields?.normalized);
  const username = decodeFirestoreValue(rawFields?.username);
  const createdAt = rawFields?.createdAt;
  const updatedAt = rawFields?.updatedAt;

  if (typeof uid !== 'string' || !VALID_DOC_ID_REGEX.test(uid)) {
    issues.push('missing or invalid uid');
  }
  if (normalized !== docId) {
    issues.push(`missing or mismatched normalized field (expected "${docId}")`);
  }
  if (typeof username !== 'string' || username.toLowerCase() !== docId) {
    issues.push('missing or inconsistent username field');
  }
  if (!createdAt || typeof createdAt.stringValue !== 'string') {
    issues.push('missing or non-string createdAt');
  }
  if (updatedAt && typeof updatedAt.stringValue !== 'string') {
    issues.push('non-string updatedAt (firestore.rules expects string)');
  }
  if (rawFields) {
    const allowed = new Set(['uid', 'username', 'normalized', 'createdAt', 'updatedAt']);
    const extraKeys = Object.keys(rawFields).filter((k) => !allowed.has(k));
    if (extraKeys.length > 0) {
      issues.push(`unexpected extra keys: ${extraKeys.join(', ')}`);
    }
  }

  if (issues.length === 0) return null;
  return {
    normalized: docId,
    uid: typeof uid === 'string' ? uid : '',
    issues
  };
}

async function listCollectionDocs(
  projectId: string,
  databaseId: string,
  token: string,
  collectionName: string,
  fetchImpl: typeof fetch
): Promise<Array<{ id: string; data: Record<string, any>; rawFields?: Record<string, any> }>> {
  const results: Array<{ id: string; data: Record<string, any>; rawFields?: Record<string, any> }> = [];
  let pageToken: string | undefined;
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/${encodeURIComponent(collectionName)}`;

  do {
    const url = new URL(baseUrl);
    url.searchParams.set('pageSize', '200');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await fetchImpl(url.toString(), {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
    });
    if (res.status === 404) break;
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const authHint =
        res.status === 401 || res.status === 403
          ? ' Verify your token is unexpired and belongs to an active, email-verified /admins/{uid} user (or has Cloud Datastore IAM access).'
          : '';
      throw new Error(`Failed listing /${collectionName}: HTTP ${res.status} ${body}${authHint}`);
    }
    const json = (await res.json()) as { documents?: any[]; nextPageToken?: string };
    for (const doc of json.documents || []) {
      const id = String(doc.name || '').split('/').pop() || '';
      if (id) {
        results.push({ id, data: decodeDocFields(doc.fields), rawFields: doc.fields });
      }
    }
    pageToken = json.nextPageToken;
  } while (pageToken);

  return results;
}

export async function createReservationIfAbsent(
  projectId: string,
  databaseId: string,
  token: string,
  action: UsernameBackfillAction,
  nowIso: string,
  fetchImpl: typeof fetch = fetch
): Promise<'created' | 'already_exists'> {
  const fields = buildUsernameReservationFields(action, nowIso);
  const normalized = fields.normalized.stringValue;

  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/usernames/${encodeURIComponent(normalized)}`
  );
  // Precondition guarantees we NEVER overwrite a concurrent registration or existing owner.
  url.searchParams.set('currentDocument.exists', 'false');

  const res = await fetchImpl(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ fields })
  });

  if (res.status === 409 || res.status === 412) {
    return 'already_exists';
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed creating /usernames/${normalized}: HTTP ${res.status} ${body}`);
  }
  return 'created';
}

export async function runUsernameMigration(
  opts: UsernameMigrationCliOptions,
  deps: UsernameMigrationRunnerDeps = {}
): Promise<UsernameMigrationRunResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowIso = deps.nowIso ?? new Date().toISOString();
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const errorLog = deps.error ?? console.error;

  const { token, authMode } = await resolveBearerToken(env, fetchImpl);

  log('=== La3ib SEC-17 Username Registry Migration & Audit ===');
  log(`Target project:       ${opts.projectId}`);
  log(`Target database:      ${opts.databaseId}`);
  log(`Auth mode:            ${authMode}`);
  log(`Mode:                 ${opts.execute ? 'EXECUTE (writes enabled)' : 'DRY-RUN (no writes)'}`);

  const [userDocs, reservationDocs] = await Promise.all([
    listCollectionDocs(opts.projectId, opts.databaseId, token, 'users', fetchImpl),
    listCollectionDocs(opts.projectId, opts.databaseId, token, 'usernames', fetchImpl)
  ]);

  const users: LegacyUserUsernameInput[] = userDocs.map((d) => ({
    uid: d.id,
    username: typeof d.data.username === 'string' ? d.data.username : undefined,
    createdAt: typeof d.data.createdAt === 'string' ? d.data.createdAt : undefined
  }));

  const reservations: ExistingReservationInput[] = reservationDocs.map((d) => ({
    normalized: d.id,
    uid: typeof d.data.uid === 'string' ? d.data.uid : '',
    username: typeof d.data.username === 'string' ? d.data.username : undefined
  }));

  const legacyReservationSchemaWarnings: LegacyReservationSchemaWarning[] = [];
  for (const rDoc of reservationDocs) {
    const warning = inspectLegacyReservationSchema(rDoc.id, rDoc.rawFields);
    if (warning) {
      legacyReservationSchemaWarnings.push(warning);
    }
  }

  const plan = planUsernameMigration(users, reservations, nowIso);
  const dupConflicts = plan.conflicts.filter((c) => c.type === 'duplicate_across_users');
  const mismatchConflicts = plan.conflicts.filter((c) => c.type === 'ownership_mismatch');
  const invalidConflicts = plan.conflicts.filter((c) => c.type === 'invalid_username');
  const orphanConflicts = plan.conflicts.filter((c) => c.type === 'orphaned_reservation');

  log('\n--- Migration Plan Summary ---');
  log(`Users scanned:        ${plan.totalUsersScanned}`);
  log(`Reservations scanned: ${plan.totalReservationsScanned}`);
  log(`Already consistent:   ${plan.alreadyConsistentCount}`);
  log(`Uncontested backfill: ${plan.actions.length}`);
  log(`Duplicate conflicts:  ${dupConflicts.length}`);
  log(`Ownership mismatches: ${mismatchConflicts.length}`);
  log(`Invalid usernames:    ${invalidConflicts.length}`);
  log(`Orphaned reservations:${orphanConflicts.length}`);
  log(`Legacy schema warns:  ${legacyReservationSchemaWarnings.length}`);

  if (plan.conflicts.length > 0) {
    warn('\n[AUDIT FINDINGS — NO AUTOMATIC OVERWRITES OR RENAMES]:');
    for (const c of plan.conflicts) {
      warn(`  - [${c.type}] ${c.details}`);
    }
  }

  if (legacyReservationSchemaWarnings.length > 0) {
    warn('\n[EXISTING RESERVATION SCHEMA WARNINGS — PRESERVED UNTOUCHED]:');
    for (const w of legacyReservationSchemaWarnings) {
      warn(`  - /usernames/${w.normalized} (uid=${w.uid || 'missing'}): ${w.issues.join('; ')}`);
    }
  }

  if (!opts.execute) {
    if (plan.actions.length > 0) {
      log('\n[DRY-RUN PLANNED CREATES]:');
      for (const item of plan.actions) {
        log(`  - /usernames/${item.normalized} -> uid=${item.uid} (display="${item.username}")`);
      }
    }
    log(
      '\nDRY-RUN complete. Zero documents were modified. Re-run with --execute to backfill uncontested reservations.'
    );
    return {
      mode: 'dry-run',
      projectId: opts.projectId,
      databaseId: opts.databaseId,
      authMode,
      plan,
      legacyReservationSchemaWarnings,
      createdCount: 0,
      skippedConcurrent: 0,
      failedCount: 0,
      failures: []
    };
  }

  let createdCount = 0;
  let skippedConcurrent = 0;
  const failures: UsernameMigrationFailure[] = [];

  for (let i = 0; i < plan.actions.length; i++) {
    const item = plan.actions[i];
    const progress = `[${i + 1}/${plan.actions.length}]`;
    try {
      const outcome = await createReservationIfAbsent(
        opts.projectId,
        opts.databaseId,
        token,
        item,
        nowIso,
        fetchImpl
      );
      if (outcome === 'created') {
        createdCount += 1;
        log(`  ${progress} [CREATED] /usernames/${item.normalized} -> uid=${item.uid}`);
      } else {
        skippedConcurrent += 1;
        log(`  ${progress} [SKIPPED] /usernames/${item.normalized} already created concurrently.`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push({ normalized: item.normalized, uid: item.uid, error: message });
      errorLog(`  ${progress} [FAILED] /usernames/${item.normalized} (uid=${item.uid}): ${message}`);
    }
  }

  log(
    `\nMigration summary: created=${createdCount}, skippedConcurrent=${skippedConcurrent}, failed=${failures.length}.`
  );

  return {
    mode: 'execute',
    projectId: opts.projectId,
    databaseId: opts.databaseId,
    authMode,
    plan,
    legacyReservationSchemaWarnings,
    createdCount,
    skippedConcurrent,
    failedCount: failures.length,
    failures
  };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const result = await runUsernameMigration(opts);
  if (result.failedCount > 0) {
    process.exit(1);
  }
}

const isDirectCliExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  /migrate-usernames(\.[cm]?[jt]s)?$/i.test(process.argv[1]);

if (isDirectCliExecution) {
  main().catch((err) => {
    console.error('[migrate-usernames] Error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
