#!/usr/bin/env tsx
/**
 * SEC-01 Authoritative Moderation Migration CLI
 *
 * Safely migrates legacy moderation fields (`isBanned`, `banReason`, `banExpiresAt`,
 * `bannedAt`, `bannedBy`, `canOrganize`, etc.) from `/users/{uid}` into the dedicated
 * protected `/userModeration/{uid}` collection in the La3ib named Firestore database
 * (`ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d`).
 *
 * SAFETY DEFAULTS:
 * - Runs in `--dry-run` mode by default (ZERO writes unless `--execute` is passed).
 * - Targets project `influential-odyssey-hggh3` and named database
 *   `ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d` (blocks `(default)` unless
 *   `--allow-default-database` is explicitly passed).
 * - When authenticating with `FIREBASE_ADMIN_ID_TOKEN`, automatically decodes the admin's
 *   UID from the JWT payload so `updatedBy == request.auth.uid` satisfies `firestore.rules`,
 *   and fails fast if an explicit `--actor-uid` / `ADMIN_UID` conflicts with the token UID.
 * - Uses `currentDocument.exists=false` on creates so concurrent admin moderation decisions
 *   are NEVER overwritten, and uses `updateMask` + `currentDocument.updateTime` on timestamp
 *   backfills so existing fields (including `hostingRestrictionExpiresAtTs` Timestamps) are
 *   never corrupted or clobbered.
 * - Optional `--clean-public-reasons` scrubs legacy moderation fields from `/users/{uid}`
 *   ONLY AFTER verifying the authoritative `/userModeration/{uid}` document exists, and
 *   detects legacy public `email`/`phone` PII that would violate `firestore.rules` under
 *   an admin ID token before attempting a doomed write.
 *
 * Usage:
 *   # 1. Dry-run preview (recommended first):
 *   FIREBASE_ADMIN_ID_TOKEN="<admin-firebase-id-token>" \
 *     npx tsx scripts/migrate-user-moderation.ts --dry-run
 *
 *   # 2. Execute migration (after reviewing dry-run output):
 *   FIREBASE_ADMIN_ID_TOKEN="<admin-firebase-id-token>" \
 *     npx tsx scripts/migrate-user-moderation.ts --execute
 *
 *   # 3. Optional cleanup of legacy moderation fields from public /users/{uid}:
 *   FIREBASE_ADMIN_ID_TOKEN="<admin-firebase-id-token>" \
 *     npx tsx scripts/migrate-user-moderation.ts --execute --clean-public-reasons
 */

import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  getGoogleServiceAccountAccessToken,
  parseServiceAccountJson
} from '../src/lib/serverAuth';
import {
  buildModerationMigrationPlan,
  hasLegacyModerationFlags,
  LEGACY_MODERATION_PROHIBITED_FIELDS,
  type LegacyUserDocSnapshot,
  type ModerationMigrationPlan
} from '../src/lib/moderationMigration';

const VALID_DOC_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Legacy moderation fields prohibited on public `/users/{uid}` by `firestore.rules`
 * (`hasProhibitedPublicUserFields`, excluding `email` & `phone` PII which belong to SEC-14).
 */
export const LEGACY_PUBLIC_MODERATION_PROHIBITED_FIELDS = LEGACY_MODERATION_PROHIBITED_FIELDS;

export const LEGACY_PUBLIC_PII_FIELDS = ['email', 'phone'] as const;

export type ModerationAuthMode = 'google_oauth' | 'service_account' | 'firebase_admin_id_token';

export interface ModerationMigrationCliOptions {
  projectId: string;
  databaseId: string;
  execute: boolean;
  cleanPublicReasons: boolean;
  actorUid: string;
  actorUidExplicit: boolean;
  allowDefaultDatabase: boolean;
  help: boolean;
}

export interface ModerationMigrationFailure {
  userId: string;
  step: 'create_moderation_doc' | 'backfill_moderation_doc' | 'scrub_public_user';
  error: string;
}

export interface ModerationMigrationRunResult {
  mode: 'dry-run' | 'execute';
  projectId: string;
  databaseId: string;
  authMode: ModerationAuthMode;
  actorUid: string;
  plan: ModerationMigrationPlan;
  createdCount: number;
  backfilledCount: number;
  skippedConcurrent: number;
  scrubbedCount: number;
  scrubBlockedByLegacyPiiCount: number;
  scrubSkippedConcurrentCount: number;
  failedCount: number;
  failures: ModerationMigrationFailure[];
}

export interface ModerationMigrationRunnerDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  nowIso?: string;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
}

interface ListedDoc {
  id: string;
  data: Record<string, any>;
  updateTime?: string;
}

function getDefaultProjectId(env: NodeJS.ProcessEnv = process.env): string {
  return env.FIREBASE_PROJECT_ID?.trim() || DEFAULT_FIREBASE_PROJECT_ID;
}

function getDefaultDatabaseId(env: NodeJS.ProcessEnv = process.env): string {
  return env.FIRESTORE_DATABASE_ID?.trim() || DEFAULT_FIRESTORE_DATABASE_ID;
}

/**
 * Decodes `user_id` / `sub` UID claim from a Firebase ID token payload for `updatedBy` attribution.
 * Cryptographic verification is enforced by Cloud Firestore on every request.
 */
export function decodeFirebaseIdTokenUid(idToken: string | undefined): string | null {
  if (!idToken || typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const json = Buffer.from(padded, 'base64').toString('utf8');
    const payload = JSON.parse(json) as { user_id?: unknown; sub?: unknown };
    const candidate =
      typeof payload.user_id === 'string' && payload.user_id.trim()
        ? payload.user_id.trim()
        : typeof payload.sub === 'string' && payload.sub.trim()
          ? payload.sub.trim()
          : null;
    return candidate && VALID_DOC_ID_REGEX.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function printHelp(env: NodeJS.ProcessEnv = process.env): void {
  console.log(`
La3ib SEC-01 User Moderation Migration Utility

Usage:
  npx tsx scripts/migrate-user-moderation.ts [options]

Options:
  --dry-run                         Preview migration plan only — ZERO writes (default)
  --execute                         Commit /userModeration/{uid} writes to Firestore
  --clean-public-reasons            Scrub legacy moderation fields from public /users/{uid}
                                    ONLY AFTER verifying /userModeration/{uid} exists
  --actor-uid <uid>                 Actor UID recorded in updatedBy (auto-decoded from
                                    FIREBASE_ADMIN_ID_TOKEN when using an admin ID token)
  --project <project-id>            Firebase project ID (default: ${getDefaultProjectId(env)})
  --database <database-id>          Firestore database ID (default: ${getDefaultDatabaseId(env)})
  --allow-default-database          Explicitly permit targeting the "(default)" database
  --help, -h                        Show this help message

Authentication (provide ONE via environment variable):
  FIREBASE_ADMIN_ID_TOKEN           Firebase ID token of an active, email-verified /admins/{uid} user
  GOOGLE_OAUTH_ACCESS_TOKEN         OAuth2 access token with Cloud Datastore/Firestore scope
  GOOGLE_ACCESS_TOKEN               Alias for GOOGLE_OAUTH_ACCESS_TOKEN
  FIREBASE_SERVICE_ACCOUNT_JSON     JSON string of a Google Cloud / Firebase service account key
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

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ModerationMigrationCliOptions {
  const envActorUid = env.ADMIN_UID?.trim() || '';
  const opts: ModerationMigrationCliOptions = {
    projectId: getDefaultProjectId(env),
    databaseId: getDefaultDatabaseId(env),
    execute: false,
    cleanPublicReasons: false,
    actorUid: envActorUid || 'migration-script-admin',
    actorUidExplicit: Boolean(envActorUid),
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
    } else if (arg === '--clean-public-reasons') {
      opts.cleanPublicReasons = true;
    } else if (arg === '--allow-default-database') {
      opts.allowDefaultDatabase = true;
    } else if (arg === '--actor-uid') {
      opts.actorUid = readRequiredFlagValue(argv, i, '--actor-uid');
      opts.actorUidExplicit = true;
      i += 1;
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

export async function resolveModerationAuthAndActor(
  opts: ModerationMigrationCliOptions,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<{ token: string; authMode: ModerationAuthMode; actorUid: string }> {
  const oauthToken = env.GOOGLE_OAUTH_ACCESS_TOKEN?.trim() || env.GOOGLE_ACCESS_TOKEN?.trim();
  if (oauthToken) {
    return { token: oauthToken, authMode: 'google_oauth', actorUid: opts.actorUid };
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
    return { token, authMode: 'service_account', actorUid: opts.actorUid };
  }

  if (env.FIREBASE_ADMIN_ID_TOKEN?.trim()) {
    const token = env.FIREBASE_ADMIN_ID_TOKEN.trim();
    const tokenUid = decodeFirebaseIdTokenUid(token);
    if (!tokenUid) {
      throw new Error(
        'FIREBASE_ADMIN_ID_TOKEN does not contain a valid JWT payload with a `user_id`/`sub` UID claim.'
      );
    }
    if (opts.actorUidExplicit && opts.actorUid !== tokenUid) {
      throw new Error(
        `Explicit actor UID "${opts.actorUid}" (from ADMIN_UID or --actor-uid) does not match ` +
          `FIREBASE_ADMIN_ID_TOKEN UID "${tokenUid}". Firestore rules require updatedBy == request.auth.uid.`
      );
    }
    return { token, authMode: 'firebase_admin_id_token', actorUid: tokenUid };
  }

  throw new Error(
    'Missing credentials. Set FIREBASE_ADMIN_ID_TOKEN (active email-verified admin), ' +
      'GOOGLE_OAUTH_ACCESS_TOKEN / GOOGLE_ACCESS_TOKEN, or FIREBASE_SERVICE_ACCOUNT_JSON.'
  );
}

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

export function encodeFirestoreValue(val: any): Record<string, any> {
  if (val === null || val === undefined) return { nullValue: null };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(encodeFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        fields[k] = encodeFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function sanitizeModerationPayloadForRules(payload: Record<string, any>): Record<string, any> {
  const uid = String(payload.userId || '').trim();
  if (!VALID_DOC_ID_REGEX.test(uid)) {
    throw new Error(`Invalid moderation payload userId: "${payload.userId}".`);
  }
  if (typeof payload.isBanned !== 'boolean' || typeof payload.canOrganize !== 'boolean') {
    throw new Error(`Moderation payload for ${uid} must have boolean isBanned and canOrganize.`);
  }
  if (typeof payload.updatedAt !== 'string' || !payload.updatedAt.trim()) {
    throw new Error(`Moderation payload for ${uid} is missing string updatedAt.`);
  }
  if (typeof payload.updatedBy !== 'string' || !payload.updatedBy.trim()) {
    throw new Error(`Moderation payload for ${uid} is missing string updatedBy.`);
  }

  const next: Record<string, any> = { ...payload, userId: uid };
  if (typeof next.banReason === 'string' && next.banReason.length > 1000) {
    next.banReason = next.banReason.slice(0, 1000);
  }
  if (typeof next.hostingRestrictionReason === 'string' && next.hostingRestrictionReason.length > 1000) {
    next.hostingRestrictionReason = next.hostingRestrictionReason.slice(0, 1000);
  }
  return next;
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

async function listCollectionDocs(
  projectId: string,
  databaseId: string,
  token: string,
  collectionName: string,
  fetchImpl: typeof fetch
): Promise<ListedDoc[]> {
  const results: ListedDoc[] = [];
  let pageToken: string | undefined;
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/${encodeURIComponent(collectionName)}`;

  do {
    const url = new URL(baseUrl);
    url.searchParams.set('pageSize', '200');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await fetchImpl(url.toString(), {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json'
      }
    });

    if (res.status === 404) break;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const authHint =
        res.status === 401 || res.status === 403
          ? ' Verify your token is unexpired and belongs to an active, email-verified /admins/{uid} user (or has Cloud Datastore IAM access).'
          : '';
      throw new Error(`Failed listing /${collectionName}: HTTP ${res.status} ${text}${authHint}`);
    }

    const body = (await res.json()) as {
      documents?: Array<{ name: string; fields?: Record<string, any>; updateTime?: string }>;
      nextPageToken?: string;
    };

    for (const d of body.documents || []) {
      const id = String(d.name || '').split('/').pop() || '';
      if (id) {
        results.push({ id, data: decodeDocFields(d.fields), updateTime: d.updateTime });
      }
    }
    pageToken = body.nextPageToken;
  } while (pageToken);

  return results;
}

async function createModerationDocIfAbsent(
  projectId: string,
  databaseId: string,
  token: string,
  userId: string,
  payload: Record<string, any>,
  fetchImpl: typeof fetch
): Promise<'created' | 'already_exists'> {
  const sanitized = sanitizeModerationPayloadForRules(payload);
  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/userModeration/${encodeURIComponent(userId)}`
  );
  // Precondition guarantees we NEVER overwrite a concurrent authoritative moderation record.
  url.searchParams.set('currentDocument.exists', 'false');

  const res = await fetchImpl(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ fields: encodeDocFields(sanitized) })
  });

  if (res.status === 409 || res.status === 412) {
    return 'already_exists';
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`CREATE userModeration/${userId} failed: HTTP ${res.status} ${text}`);
  }
  return 'created';
}

async function fetchModerationDocRest(
  projectId: string,
  databaseId: string,
  token: string,
  userId: string,
  fetchImpl: typeof fetch
): Promise<Record<string, any> | null> {
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/userModeration/${encodeURIComponent(userId)}`;
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json'
    }
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GET userModeration/${userId} failed: HTTP ${res.status} ${text}`);
  }
  const body = (await res.json()) as { fields?: Record<string, any> };
  return decodeDocFields(body.fields);
}

async function backfillModerationTimestamp(
  projectId: string,
  databaseId: string,
  token: string,
  userId: string,
  patch: {
    banExpiresAtTs?: Date;
    hostingRestrictionExpiresAtTs?: Date;
    updatedAt: string;
    updatedBy: string;
  },
  expectedUpdateTime: string | undefined,
  fetchImpl: typeof fetch
): Promise<'backfilled' | 'conflict_skipped'> {
  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/userModeration/${encodeURIComponent(userId)}`
  );
  // Strictly patch ONLY the missing timestamp-backfill fields + audit fields so existing
  // Firestore Timestamp fields (e.g. banExpiresAtTs / hostingRestrictionExpiresAtTs) are
  // never re-encoded or overwritten.
  const fieldsToPatch: Record<string, any> = {
    updatedAt: patch.updatedAt,
    updatedBy: patch.updatedBy
  };
  if (patch.banExpiresAtTs instanceof Date) {
    fieldsToPatch.banExpiresAtTs = patch.banExpiresAtTs;
  }
  if (patch.hostingRestrictionExpiresAtTs instanceof Date) {
    fieldsToPatch.hostingRestrictionExpiresAtTs = patch.hostingRestrictionExpiresAtTs;
  }
  for (const fieldPath of Object.keys(fieldsToPatch)) {
    url.searchParams.append('updateMask.fieldPaths', fieldPath);
  }
  if (expectedUpdateTime) {
    url.searchParams.set('currentDocument.updateTime', expectedUpdateTime);
  } else {
    url.searchParams.set('currentDocument.exists', 'true');
  }

  const res = await fetchImpl(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ fields: encodeDocFields(fieldsToPatch) })
  });

  if (res.status === 409 || res.status === 412) {
    return 'conflict_skipped';
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`BACKFILL userModeration/${userId} failed: HTTP ${res.status} ${text}`);
  }
  return 'backfilled';
}

function getLegacyModerationFieldsToScrubFromUserDoc(userData: Record<string, any>): string[] {
  return LEGACY_PUBLIC_MODERATION_PROHIBITED_FIELDS.filter(
    (field) => Object.prototype.hasOwnProperty.call(userData, field) && userData[field] !== undefined
  );
}

function getLegacyPublicPiiFields(userData: Record<string, any>): string[] {
  return LEGACY_PUBLIC_PII_FIELDS.filter(
    (field) => Object.prototype.hasOwnProperty.call(userData, field) && userData[field] !== undefined
  );
}

async function scrubFieldsFromPublicUserDoc(
  projectId: string,
  databaseId: string,
  token: string,
  userId: string,
  fieldsToRemove: string[],
  expectedUpdateTime: string | undefined,
  fetchImpl: typeof fetch
): Promise<'scrubbed' | 'conflict_skipped'> {
  if (fieldsToRemove.length === 0) return 'scrubbed';
  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/users/${encodeURIComponent(userId)}`
  );
  for (const field of fieldsToRemove) {
    url.searchParams.append('updateMask.fieldPaths', field);
  }
  if (expectedUpdateTime) {
    url.searchParams.set('currentDocument.updateTime', expectedUpdateTime);
  } else {
    url.searchParams.set('currentDocument.exists', 'true');
  }

  const res = await fetchImpl(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ fields: {} })
  });

  if (res.status === 409 || res.status === 412) {
    return 'conflict_skipped';
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Scrubbing public moderation fields on users/${userId} failed: HTTP ${res.status} ${text}`);
  }
  return 'scrubbed';
}

export async function runModerationMigration(
  opts: ModerationMigrationCliOptions,
  deps: ModerationMigrationRunnerDeps = {}
): Promise<ModerationMigrationRunResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowIso = deps.nowIso ?? new Date().toISOString();
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const errorLog = deps.error ?? console.error;

  const { token, authMode, actorUid } = await resolveModerationAuthAndActor(opts, env, fetchImpl);

  log('=== La3ib SEC-01 User Moderation Migration Utility ===');
  log(`Project:   ${opts.projectId}`);
  log(`Database:  ${opts.databaseId}`);
  log(`Auth mode: ${authMode}`);
  log(`Actor UID: ${actorUid}`);
  log(`Mode:      ${opts.execute ? 'EXECUTE (live writes enabled)' : 'DRY-RUN (no writes will be performed)'}`);
  log(
    `Scrub PII: ${
      opts.cleanPublicReasons
        ? 'YES (remove legacy prohibited moderation fields from /users/{uid} after verifying /userModeration/{uid})'
        : 'NO'
    }`
  );

  const [userDocs, existingModDocs] = await Promise.all([
    listCollectionDocs(opts.projectId, opts.databaseId, token, 'users', fetchImpl),
    listCollectionDocs(opts.projectId, opts.databaseId, token, 'userModeration', fetchImpl)
  ]);

  const userDocById = new Map<string, ListedDoc>();
  const legacySnapshots: LegacyUserDocSnapshot[] = [];
  for (const u of userDocs) {
    userDocById.set(u.id, u);
    legacySnapshots.push({ userId: u.id, data: u.data });
  }

  const existingModMap: Record<string, Record<string, any> | null> = {};
  const existingModUpdateTimeById = new Map<string, string | undefined>();
  for (const m of existingModDocs) {
    existingModMap[m.id] = m.data;
    existingModUpdateTimeById.set(m.id, m.updateTime);
  }

  const plan = buildModerationMigrationPlan(legacySnapshots, existingModMap, {
    actorUid,
    nowIso,
    scrubPublicPrivateReasons: opts.cleanPublicReasons
  });

  log('\n--- Migration Plan Summary ---');
  log(`Total /users scanned:              ${plan.totalUsersScanned}`);
  log(`Restricted users detected:         ${plan.restrictedUsersFound}`);
  log(`New /userModeration docs planned:  ${plan.createsPlanned}`);
  log(`Timestamp backfills planned:       ${plan.backfillsPlanned}`);
  log(`Already migrated (preserved):      ${plan.alreadyMigratedSkipped}`);
  log(`Unrestricted (no-op):              ${plan.unrestrictedSkipped}`);
  log(`Public docs with private reasons:  ${plan.publicDocsWithPrivateReasonsToScrub}`);

  const actionable = plan.actions.filter((a) => {
    const userDoc = userDocById.get(a.userId);
    const hasModFieldsToScrub =
      opts.cleanPublicReasons && userDoc
        ? getLegacyModerationFieldsToScrubFromUserDoc(userDoc.data).length > 0
        : false;
    return a.action === 'create_moderation_doc' || a.action === 'backfill_moderation_doc' || hasModFieldsToScrub;
  });

  let previewBlockedByLegacyPii = 0;

  for (const item of actionable) {
    const userDoc = userDocById.get(item.userId);
    const scrubFields =
      opts.cleanPublicReasons && userDoc ? getLegacyModerationFieldsToScrubFromUserDoc(userDoc.data) : [];
    const legacyPii = userDoc ? getLegacyPublicPiiFields(userDoc.data) : [];

    log(`  [${item.action}] uid=${item.userId} — ${item.reason}`);
    if (scrubFields.length > 0) {
      if (authMode === 'firebase_admin_id_token' && legacyPii.length > 0) {
        previewBlockedByLegacyPii += 1;
        warn(
          `      -> [SCRUB_BLOCKED_BY_LEGACY_PII] Cannot scrub [${scrubFields.join(', ')}] via FIREBASE_ADMIN_ID_TOKEN ` +
            `while legacy public PII (${legacyPii.join(', ')}) remains on /users/${item.userId} (firestore.rules blocks ` +
            'admin updates when prohibited PII fields remain). Run migrate-user-privacy.ts --execute --scrub-public with an OAuth/IAM token.'
        );
      } else {
        log(`      -> scrub public legacy moderation fields: ${scrubFields.join(', ')}`);
      }
    }
  }

  if (!opts.execute) {
    log('\nDRY-RUN COMPLETE. Zero documents were modified.');
    log('Re-run with --execute to apply this migration.');
    return {
      mode: 'dry-run',
      projectId: opts.projectId,
      databaseId: opts.databaseId,
      authMode,
      actorUid,
      plan,
      createdCount: 0,
      backfilledCount: 0,
      skippedConcurrent: 0,
      scrubbedCount: 0,
      scrubBlockedByLegacyPiiCount: previewBlockedByLegacyPii,
      scrubSkippedConcurrentCount: 0,
      failedCount: 0,
      failures: []
    };
  }

  let createdCount = 0;
  let backfilledCount = 0;
  let skippedConcurrent = 0;
  let scrubbedCount = 0;
  let scrubBlockedByLegacyPiiCount = 0;
  let scrubSkippedConcurrentCount = 0;
  const failures: ModerationMigrationFailure[] = [];

  for (let i = 0; i < actionable.length; i++) {
    const item = actionable[i];
    const progress = `[${i + 1}/${actionable.length}]`;
    const userDoc = userDocById.get(item.userId);
    let moderationDocVerified = Boolean(existingModMap[item.userId]);

    if (item.action === 'create_moderation_doc' && item.moderationPayload) {
      try {
        const outcome = await createModerationDocIfAbsent(
          opts.projectId,
          opts.databaseId,
          token,
          item.userId,
          item.moderationPayload,
          fetchImpl
        );
        if (outcome === 'created') {
          createdCount += 1;
          moderationDocVerified = true;
          log(`  ${progress} [CREATED] /userModeration/${item.userId}`);
        } else {
          skippedConcurrent += 1;
          moderationDocVerified = true;
          log(`  ${progress} [SKIPPED] /userModeration/${item.userId} already exists concurrently (preserved).`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push({ userId: item.userId, step: 'create_moderation_doc', error: msg });
        errorLog(`  ${progress} [FAILED] create /userModeration/${item.userId}: ${msg}`);
        continue;
      }
    } else if (item.action === 'backfill_moderation_doc' && (item.backfillPatchFields || item.moderationPayload)) {
      try {
        const banExpDate =
          item.backfillPatchFields?.banExpiresAtTs ??
          (item.moderationPayload?.banExpiresAtTs instanceof Date ? item.moderationPayload.banExpiresAtTs : undefined);
        const hostExpDate =
          item.backfillPatchFields?.hostingRestrictionExpiresAtTs ??
          (item.moderationPayload?.hostingRestrictionExpiresAtTs instanceof Date
            ? item.moderationPayload.hostingRestrictionExpiresAtTs
            : undefined);

        if (!(banExpDate instanceof Date) && !(hostExpDate instanceof Date)) {
          throw new Error('Missing Date instance for banExpiresAtTs / hostingRestrictionExpiresAtTs backfill.');
        }

        const patchedNames = [
          ...(banExpDate instanceof Date ? ['banExpiresAtTs'] : []),
          ...(hostExpDate instanceof Date ? ['hostingRestrictionExpiresAtTs'] : [])
        ];

        const outcome = await backfillModerationTimestamp(
          opts.projectId,
          opts.databaseId,
          token,
          item.userId,
          {
            ...(banExpDate instanceof Date ? { banExpiresAtTs: banExpDate } : {}),
            ...(hostExpDate instanceof Date ? { hostingRestrictionExpiresAtTs: hostExpDate } : {}),
            updatedAt: nowIso,
            updatedBy: actorUid
          },
          existingModUpdateTimeById.get(item.userId),
          fetchImpl
        );
        if (outcome === 'backfilled') {
          backfilledCount += 1;
          moderationDocVerified = true;
          log(`  ${progress} [BACKFILLED] /userModeration/${item.userId} ${patchedNames.join(' & ')}`);
        } else {
          skippedConcurrent += 1;
          moderationDocVerified = true;
          log(`  ${progress} [SKIPPED] /userModeration/${item.userId} changed concurrently during backfill.`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push({ userId: item.userId, step: 'backfill_moderation_doc', error: msg });
        errorLog(`  ${progress} [FAILED] backfill /userModeration/${item.userId}: ${msg}`);
        continue;
      }
    }

    if (opts.cleanPublicReasons && userDoc) {
      const scrubFields = getLegacyModerationFieldsToScrubFromUserDoc(userDoc.data);
      if (scrubFields.length > 0) {
        const requiresVerifiedModerationDoc = hasLegacyModerationFlags(userDoc.data);

        if (requiresVerifiedModerationDoc) {
          try {
            const liveModDoc = await fetchModerationDocRest(
              opts.projectId,
              opts.databaseId,
              token,
              item.userId,
              fetchImpl
            );
            moderationDocVerified = Boolean(
              liveModDoc && typeof liveModDoc.isBanned === 'boolean' && typeof liveModDoc.canOrganize === 'boolean'
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            failures.push({ userId: item.userId, step: 'scrub_public_user', error: msg });
            errorLog(`  ${progress} [FAILED] verify /userModeration/${item.userId} before scrub: ${msg}`);
            continue;
          }

          if (!moderationDocVerified) {
            const msg = 'Refusing to scrub public legacy moderation fields because /userModeration/{uid} is not verified.';
            failures.push({ userId: item.userId, step: 'scrub_public_user', error: msg });
            errorLog(`  ${progress} [FAILED] scrub /users/${item.userId}: ${msg}`);
            continue;
          }
        }

        const legacyPii = getLegacyPublicPiiFields(userDoc.data);
        if (authMode === 'firebase_admin_id_token' && legacyPii.length > 0) {
          scrubBlockedByLegacyPiiCount += 1;
          warn(
            `  ${progress} [SCRUB_BLOCKED_BY_LEGACY_PII] Skipped scrubbing /users/${item.userId} because legacy ` +
              `PII (${legacyPii.join(', ')}) remains on the document and firestore.rules denies admin edits while prohibited PII exists.`
          );
          continue;
        }

        try {
          const outcome = await scrubFieldsFromPublicUserDoc(
            opts.projectId,
            opts.databaseId,
            token,
            item.userId,
            scrubFields,
            userDoc.updateTime,
            fetchImpl
          );
          if (outcome === 'scrubbed') {
            scrubbedCount += 1;
            log(`  ${progress} [SCRUBBED] /users/${item.userId} (${scrubFields.join(', ')})`);
          } else {
            scrubSkippedConcurrentCount += 1;
            log(`  ${progress} [SKIPPED] /users/${item.userId} changed concurrently before scrub; re-run to retry.`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          failures.push({ userId: item.userId, step: 'scrub_public_user', error: msg });
          errorLog(`  ${progress} [FAILED] scrub /users/${item.userId}: ${msg}`);
        }
      }
    }
  }

  log(
    `\nMIGRATION SUMMARY: created=${createdCount}, backfilled=${backfilledCount}, skippedConcurrent=${skippedConcurrent}, ` +
      `scrubbed=${scrubbedCount}, scrubBlockedByLegacyPii=${scrubBlockedByLegacyPiiCount}, ` +
      `scrubSkippedConcurrent=${scrubSkippedConcurrentCount}, failed=${failures.length}.`
  );

  return {
    mode: 'execute',
    projectId: opts.projectId,
    databaseId: opts.databaseId,
    authMode,
    actorUid,
    plan,
    createdCount,
    backfilledCount,
    skippedConcurrent,
    scrubbedCount,
    scrubBlockedByLegacyPiiCount,
    scrubSkippedConcurrentCount,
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

  const result = await runModerationMigration(opts);
  if (result.failedCount > 0) {
    process.exit(1);
  }
}

const isDirectCliExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  /migrate-user-moderation(\.[cm]?[jt]s)?$/i.test(process.argv[1]);

if (isDirectCliExecution) {
  main().catch((err) => {
    console.error('[migrate-user-moderation] Error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
