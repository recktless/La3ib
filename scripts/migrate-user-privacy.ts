#!/usr/bin/env npx tsx
/**
 * Opt-In User Privacy & Sensitive Field Migration Script (SEC-14)
 *
 * Migrates sensitive fields (`email`, `phone`, hidden `age`, full `privacy`,
 * legacy moderation/admin fields, and private-profile extended details) off
 * public `/users/{uid}` documents into protected subcollections:
 *   - `/users/{uid}/private/account` (owner-only)
 *   - `/users/{uid}/profileDetails/details` (owner/friends/admin)
 *   - `/userModeration/{uid}` (preserved if existing; backfilled only when missing
 *     using `currentDocument.exists=false` and proper Firestore Timestamp encoding)
 *
 * SAFETY DEFAULTS:
 * - DRY-RUN BY DEFAULT (prints full plan, performs ZERO writes).
 * - Targets project `influential-odyssey-hggh3` and named database
 *   `ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d` (blocks `(default)` unless
 *   `--allow-default-database` is explicitly passed).
 * - Full `nextPageToken` pagination across the entire `/users` collection (never silently
 *   truncated at 500 users; optional `--limit <N>` explicitly reports when truncated).
 * - Requires explicit `--execute` flag to perform Firestore writes.
 * - Requires explicit `--scrub-public` alongside `--execute` to delete old fields
 *   from `/users/{uid}` ONLY AFTER verifying required target documents exist, using
 *   `currentDocument.updateTime` optimistic concurrency preconditions.
 * - Includes `--dry-run --audit-public-only` mode compatible with `FIREBASE_ADMIN_ID_TOKEN`
 *   (Starter Tier / zero-IAM) so admins can verify whether ANY legacy PII remains on public
 *   `/users/{uid}` without weakening owner-only `/private/account` Firestore rules.
 *
 * AUTHENTICATION REQUIREMENTS:
 * - Full migration (`--execute` / `--scrub-public`) REQUIRES a Google Cloud OAuth2 / IAM
 *   credential (`GOOGLE_OAUTH_ACCESS_TOKEN`, `GOOGLE_ACCESS_TOKEN`, or
 *   `FIREBASE_SERVICE_ACCOUNT_JSON`) because `firestore.rules` intentionally blocks admins
 *   from reading/writing `/users/{uid}/private/account`, writing `/profileDetails/details`,
 *   or mutating `email`/`phone`/`age`/`privacy` on `/users/{uid}` (SEC-14 PII isolation).
 *
 * Usage:
 *   # Starter Tier / Zero-IAM read-only audit of public /users for legacy PII:
 *   FIREBASE_ADMIN_ID_TOKEN="<admin-id-token>" \
 *     npx tsx scripts/migrate-user-privacy.ts --dry-run --audit-public-only
 *
 *   # Full dry-run (requires IAM/OAuth token):
 *   GOOGLE_OAUTH_ACCESS_TOKEN="$(gcloud auth print-access-token)" \
 *     npx tsx scripts/migrate-user-privacy.ts --dry-run
 *
 *   # Phase 1: backfill protected docs without modifying /users/{uid}:
 *   GOOGLE_OAUTH_ACCESS_TOKEN="$(gcloud auth print-access-token)" \
 *     npx tsx scripts/migrate-user-privacy.ts --execute
 *
 *   # Phase 2: backfill + scrub sensitive fields from /users/{uid}:
 *   GOOGLE_OAUTH_ACCESS_TOKEN="$(gcloud auth print-access-token)" \
 *     npx tsx scripts/migrate-user-privacy.ts --execute --scrub-public
 */

import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  decodeFirestoreDocumentFields,
  getFirestoreRestBaseUrl,
  getGoogleServiceAccountAccessToken,
  parseServiceAccountJson
} from '../src/lib/serverAuth';
import {
  hasAnyLegacyModerationFields,
  isValidAge,
  planUserPrivacyMigration,
  PRIVATE_PROFILE_EXTENDED_FIELDS,
  type LegacyUserPrivacySnapshot,
  type UserPrivacyMigrationPlan,
  type UserPrivacyMigrationStep
} from '../src/lib/userPrivacyMigration';

export type PrivacyAuthMode = 'google_oauth' | 'service_account' | 'firebase_admin_id_token';

export interface PrivacyMigrationCliOptions {
  projectId: string;
  databaseId: string;
  execute: boolean;
  scrubPublic: boolean;
  auditPublicOnly: boolean;
  limit: number | null;
  actorUid: string;
  allowDefaultDatabase: boolean;
  help: boolean;
}

export interface PrivacyMigrationFailure {
  uid: string;
  step: 'private_account' | 'profile_details' | 'moderation_backfill' | 'verify_destinations' | 'public_scrub';
  error: string;
}

export interface PrivacyMigrationRunResult {
  mode: 'dry-run' | 'dry-run-public-audit' | 'execute-phase1' | 'execute-phase2';
  projectId: string;
  databaseId: string;
  authMode: PrivacyAuthMode;
  pagesFetched: number;
  truncatedByLimit: boolean;
  plan: UserPrivacyMigrationPlan;
  privateAccountWritten: number;
  privateAccountSkippedConcurrent: number;
  profileDetailsWritten: number;
  profileDetailsSkippedConcurrent: number;
  moderationBackfilled: number;
  moderationSkippedConcurrent: number;
  publicScrubbed: number;
  publicScrubSkippedConcurrent: number;
  usersModified: number;
  usersNoOpInPhase1: number;
  failedCount: number;
  failures: PrivacyMigrationFailure[];
}

export interface PrivacyMigrationRunnerDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  nowIso?: string;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
}

interface ListedUserDoc {
  uid: string;
  publicDoc: Record<string, any>;
  updateTime?: string;
}

interface FetchedDocRest {
  data: Record<string, any>;
  updateTime?: string;
}

interface ScannedSubdocMeta {
  hadPrivateAccount: boolean;
  privateAccountUpdateTime?: string;
  hadProfileDetails: boolean;
  profileDetailsUpdateTime?: string;
  hadModerationDoc: boolean;
  moderationUpdateTime?: string;
}

function getDefaultProjectId(env: NodeJS.ProcessEnv = process.env): string {
  return env.FIREBASE_PROJECT_ID?.trim() || DEFAULT_FIREBASE_PROJECT_ID;
}

function getDefaultDatabaseId(env: NodeJS.ProcessEnv = process.env): string {
  return env.FIRESTORE_DATABASE_ID?.trim() || DEFAULT_FIRESTORE_DATABASE_ID;
}

export function printHelp(env: NodeJS.ProcessEnv = process.env): void {
  console.log(`
La3ib SEC-14 User Privacy Migration Tool (Dry-Run by Default)
==============================================================
Target Project:  ${getDefaultProjectId(env)}
Target Database: ${getDefaultDatabaseId(env)}

Options:
  --dry-run                  Audit and preview only — ZERO writes (default)
  --audit-public-only        Read-only audit of public /users, /profileDetails, and /userModeration
                             without reading owner-only /private/account (compatible with
                             FIREBASE_ADMIN_ID_TOKEN on Starter Tier / zero-IAM environments)
  --execute                  Execute Phase 1 writes (/private/account, /profileDetails/details,
                             /userModeration). Does NOT scrub /users/{uid} unless --scrub-public
                             is also passed.
  --scrub-public             (Requires --execute) Phase 2: remove sensitive/private fields from
                             public /users/{uid} AFTER verifying protected target documents exist.
  --limit <N>                Optional max number of /users documents to scan (default: ALL pages).
  --actor-uid <uid>          Actor UID recorded in updatedBy for moderation backfills
                             (default: migration-sec14).
  --project <project-id>     Firebase project ID (default: ${getDefaultProjectId(env)})
  --database <database-id>   Firestore database ID (default: ${getDefaultDatabaseId(env)})
  --allow-default-database   Explicitly permit targeting the "(default)" database
  --help, -h                 Show this usage summary and exit.

Authentication:
  Full dry-run & --execute (requires IAM bypass of owner-only /private/account rules):
    GOOGLE_OAUTH_ACCESS_TOKEN       OAuth2 access token with Cloud Datastore/Firestore scope
    GOOGLE_ACCESS_TOKEN             Alias for GOOGLE_OAUTH_ACCESS_TOKEN
    FIREBASE_SERVICE_ACCOUNT_JSON   JSON string of a Google Cloud / Firebase service account key

  Read-only public PII audit (--dry-run --audit-public-only):
    FIREBASE_ADMIN_ID_TOKEN         Firebase ID token of an active, email-verified /admins/{uid} user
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

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): PrivacyMigrationCliOptions {
  const opts: PrivacyMigrationCliOptions = {
    projectId: getDefaultProjectId(env),
    databaseId: getDefaultDatabaseId(env),
    execute: false,
    scrubPublic: false,
    auditPublicOnly: false,
    limit: null,
    actorUid: env.ADMIN_UID?.trim() || 'migration-sec14',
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
    } else if (arg === '--scrub-public') {
      opts.scrubPublic = true;
    } else if (arg === '--audit-public-only') {
      opts.auditPublicOnly = true;
    } else if (arg === '--allow-default-database') {
      opts.allowDefaultDatabase = true;
    } else if (arg === '--limit') {
      const raw = readRequiredFlagValue(argv, i, '--limit');
      i += 1;
      if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid --limit value "${raw}". Must be a positive integer.`);
      }
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --limit value "${raw}". Must be >= 1.`);
      }
      opts.limit = parsed;
    } else if (arg === '--actor-uid') {
      opts.actorUid = readRequiredFlagValue(argv, i, '--actor-uid');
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
  if (opts.scrubPublic && !opts.execute) {
    throw new Error('--scrub-public cannot be used without --execute.');
  }
  if (opts.auditPublicOnly && opts.execute) {
    throw new Error('--audit-public-only is strictly read-only and cannot be combined with --execute.');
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

export async function resolvePrivacyAuth(
  opts: PrivacyMigrationCliOptions,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<{ token: string; authMode: PrivacyAuthMode }> {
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

  const adminIdToken = env.FIREBASE_ADMIN_ID_TOKEN?.trim();
  if (adminIdToken) {
    if (opts.auditPublicOnly && !opts.execute) {
      return { token: adminIdToken, authMode: 'firebase_admin_id_token' };
    }
    throw new Error(
      'FIREBASE_ADMIN_ID_TOKEN cannot execute SEC-14 privacy migration writes or read owner-only ' +
        '/users/{uid}/private/account documents because firestore.rules intentionally restricts ' +
        '/private/account and PII scrubbing from admin tokens (SEC-14 isolation). ' +
        'Either supply GOOGLE_OAUTH_ACCESS_TOKEN / GOOGLE_ACCESS_TOKEN / FIREBASE_SERVICE_ACCOUNT_JSON ' +
        'with Cloud Datastore IAM permissions, OR run with `--dry-run --audit-public-only` to audit ' +
        'whether any legacy PII exists on public /users documents on Starter Tier.'
    );
  }

  throw new Error(
    'Missing credentials. Set GOOGLE_OAUTH_ACCESS_TOKEN, GOOGLE_ACCESS_TOKEN, or FIREBASE_SERVICE_ACCOUNT_JSON ' +
      '(or FIREBASE_ADMIN_ID_TOKEN with `--dry-run --audit-public-only`). Run with --help for instructions.'
  );
}

/**
 * Encodes JS values into Cloud Firestore REST API values, properly preserving `Date`
 * instances as `{ timestampValue }` (required for `banExpiresAtTs` and
 * `hostingRestrictionExpiresAtTs` in `firestore.rules`).
 */
export function encodePrivacyFirestoreValue(val: any): Record<string, any> {
  if (val === null || val === undefined) return { nullValue: null };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(encodePrivacyFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        fields[k] = encodePrivacyFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function encodePrivacyFirestoreFields(obj: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      fields[k] = encodePrivacyFirestoreValue(v);
    }
  }
  return fields;
}

async function listUsersPaginated(
  baseUrl: string,
  token: string,
  limit: number | null,
  fetchImpl: typeof fetch
): Promise<{ docs: ListedUserDoc[]; pagesFetched: number; truncatedByLimit: boolean }> {
  const docs: ListedUserDoc[] = [];
  let pageToken: string | undefined;
  let pagesFetched = 0;
  let truncatedByLimit = false;

  do {
    const remaining = limit !== null ? limit - docs.length : 200;
    if (remaining <= 0) {
      if (pageToken) truncatedByLimit = true;
      break;
    }

    const pageSize = Math.min(200, remaining);
    const url = new URL(`${baseUrl}/users`);
    url.searchParams.set('pageSize', String(pageSize));
    if (pageToken) {
      url.searchParams.set('pageToken', pageToken);
    }

    const res = await fetchImpl(url.toString(), {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
    });
    if (res.status === 404) break;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Failed to list /users (HTTP ${res.status}): ${text}`);
    }

    pagesFetched += 1;
    const json = (await res.json()) as {
      documents?: Array<{ name: string; fields?: Record<string, any>; updateTime?: string }>;
      nextPageToken?: string;
    };

    for (const d of json.documents || []) {
      const uid = String(d.name || '').split('/').pop() || '';
      if (!uid) continue;
      docs.push({
        uid,
        publicDoc: decodeFirestoreDocumentFields(d.fields),
        updateTime: d.updateTime
      });
      if (limit !== null && docs.length >= limit) {
        if (json.nextPageToken) {
          truncatedByLimit = true;
        }
        break;
      }
    }

    if (limit !== null && docs.length >= limit) {
      if (json.nextPageToken) truncatedByLimit = true;
      break;
    }

    pageToken = json.nextPageToken;
  } while (pageToken);

  return { docs, pagesFetched, truncatedByLimit };
}

async function fetchDocRest(
  url: string,
  token: string,
  fetchImpl: typeof fetch
): Promise<FetchedDocRest | null> {
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Firestore GET ${url} failed (HTTP ${res.status}): ${await res.text().catch(() => '')}`);
  }
  const json = (await res.json()) as { fields?: Record<string, any>; updateTime?: string };
  return {
    data: decodeFirestoreDocumentFields(json.fields),
    updateTime: json.updateTime
  };
}

async function patchDocRest(
  url: string,
  token: string,
  fieldsObj: Record<string, any>,
  fetchImpl: typeof fetch,
  options: { requireAbsent?: boolean; expectedUpdateTime?: string } = {}
): Promise<'written' | 'conflict_skipped'> {
  const targetUrl = new URL(url);
  if (options.requireAbsent) {
    // Document did not exist at scan time: guarantee we NEVER clobber a concurrent create.
    targetUrl.searchParams.set('currentDocument.exists', 'false');
  } else {
    const fieldPaths = Object.keys(fieldsObj).filter((k) => fieldsObj[k] !== undefined);
    for (const p of fieldPaths) {
      targetUrl.searchParams.append('updateMask.fieldPaths', p);
    }
    // Optimistic concurrency precondition: reject write if document changed or was deleted since scan.
    if (options.expectedUpdateTime) {
      targetUrl.searchParams.set('currentDocument.updateTime', options.expectedUpdateTime);
    } else {
      targetUrl.searchParams.set('currentDocument.exists', 'true');
    }
  }

  const res = await fetchImpl(targetUrl.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ fields: encodePrivacyFirestoreFields(fieldsObj) })
  });

  if (res.status === 409 || res.status === 412) {
    return 'conflict_skipped';
  }
  if (!res.ok) {
    throw new Error(
      `Firestore PATCH ${targetUrl.toString()} failed (HTTP ${res.status}): ${await res.text().catch(() => '')}`
    );
  }
  return 'written';
}

/**
 * Verifies live destination documents fetched immediately prior to Phase 2 scrubbing contain
 * every migrated field about to be deleted from public `/users/{uid}`.
 */
export function verifyLiveDestinationsBeforeScrub(
  step: UserPrivacyMigrationStep,
  publicDoc: Record<string, any>,
  requirements: {
    requiresPrivateAccount: boolean;
    requiresProfileDetails: boolean;
    requiresModeration: boolean;
  },
  liveDocs: {
    privateAccountDoc: Record<string, any> | null;
    profileDetailsDoc: Record<string, any> | null;
    moderationDoc: Record<string, any> | null;
  }
): string[] {
  const issues: string[] = [];

  if (requirements.requiresPrivateAccount) {
    const priv = liveDocs.privateAccountDoc;
    if (!priv) {
      issues.push('/private/account (document missing)');
    } else {
      if (
        step.publicFieldsToDelete.includes('email') &&
        typeof publicDoc.email === 'string' &&
        publicDoc.email.trim().length > 0 &&
        (typeof priv.email !== 'string' || priv.email.trim().length === 0)
      ) {
        issues.push('/private/account.email (missing migrated email)');
      }
      if (
        step.publicFieldsToDelete.includes('phone') &&
        typeof publicDoc.phone === 'string' &&
        publicDoc.phone.trim().length > 0 &&
        (typeof priv.phone !== 'string' || priv.phone.trim().length === 0)
      ) {
        issues.push('/private/account.phone (missing migrated phone)');
      }
      if (
        step.publicFieldsToDelete.includes('age') &&
        isValidAge(publicDoc.age) &&
        !isValidAge(priv.age)
      ) {
        issues.push('/private/account.age (missing migrated age)');
      }
      if (step.publicPrivacyNormalized && (!priv.privacy || typeof priv.privacy !== 'object')) {
        issues.push('/private/account.privacy (missing privacy settings)');
      }
    }
  }

  if (requirements.requiresProfileDetails) {
    const details = liveDocs.profileDetailsDoc;
    if (!details) {
      issues.push('/profileDetails/details (document missing)');
    } else {
      if (
        step.publicFieldsToDelete.includes('bio') &&
        typeof publicDoc.bio === 'string' &&
        publicDoc.bio.trim().length > 0 &&
        (typeof details.bio !== 'string' || details.bio.trim().length === 0)
      ) {
        issues.push('/profileDetails/details.bio (missing migrated bio)');
      }
      if (
        step.publicFieldsToDelete.includes('favoriteSports') &&
        Array.isArray(publicDoc.favoriteSports) &&
        publicDoc.favoriteSports.length > 0 &&
        (!Array.isArray(details.favoriteSports) || details.favoriteSports.length === 0)
      ) {
        issues.push('/profileDetails/details.favoriteSports (missing migrated favoriteSports)');
      }
      if (
        step.publicFieldsToDelete.includes('skills') &&
        publicDoc.skills &&
        typeof publicDoc.skills === 'object' &&
        !Array.isArray(publicDoc.skills) &&
        Object.keys(publicDoc.skills).length > 0 &&
        (!details.skills || typeof details.skills !== 'object' || Object.keys(details.skills).length === 0)
      ) {
        issues.push('/profileDetails/details.skills (missing migrated skills)');
      }
    }
  }

  if (requirements.requiresModeration) {
    const mod = liveDocs.moderationDoc;
    if (!mod) {
      issues.push('/userModeration (document missing)');
    } else if (typeof mod.isBanned !== 'boolean' || typeof mod.canOrganize !== 'boolean') {
      issues.push('/userModeration (missing boolean isBanned/canOrganize)');
    }
  }

  return issues;
}

async function scrubFieldsRest(
  url: string,
  token: string,
  fieldsToDelete: string[],
  updates: Record<string, any>,
  expectedUpdateTime: string | undefined,
  fetchImpl: typeof fetch
): Promise<'scrubbed' | 'conflict_skipped'> {
  const maskPaths = [...new Set([...fieldsToDelete, ...Object.keys(updates)])];
  if (maskPaths.length === 0) return 'scrubbed';
  const targetUrl = new URL(url);
  for (const p of maskPaths) {
    targetUrl.searchParams.append('updateMask.fieldPaths', p);
  }
  if (expectedUpdateTime) {
    targetUrl.searchParams.set('currentDocument.updateTime', expectedUpdateTime);
  } else {
    targetUrl.searchParams.set('currentDocument.exists', 'true');
  }

  // In Firestore REST PATCH, any field listed in updateMask.fieldPaths that is omitted from `fields` is deleted.
  const res = await fetchImpl(targetUrl.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ fields: encodePrivacyFirestoreFields(updates) })
  });
  if (res.status === 409 || res.status === 412) {
    return 'conflict_skipped';
  }
  if (!res.ok) {
    throw new Error(
      `Firestore scrub PATCH ${targetUrl.toString()} failed (HTTP ${res.status}): ${await res.text().catch(() => '')}`
    );
  }
  return 'scrubbed';
}

export async function runPrivacyMigration(
  opts: PrivacyMigrationCliOptions,
  deps: PrivacyMigrationRunnerDeps = {}
): Promise<PrivacyMigrationRunResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowIso = deps.nowIso ?? new Date().toISOString();
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const errorLog = deps.error ?? console.error;

  const { token, authMode } = await resolvePrivacyAuth(opts, env, fetchImpl);
  const baseUrl = getFirestoreRestBaseUrl(opts.projectId, opts.databaseId);

  const mode: PrivacyMigrationRunResult['mode'] = opts.execute
    ? opts.scrubPublic
      ? 'execute-phase2'
      : 'execute-phase1'
    : opts.auditPublicOnly
      ? 'dry-run-public-audit'
      : 'dry-run';

  log(`[SEC-14 Migration] Mode:   ${mode}`);
  log(`[SEC-14 Migration] Auth:   ${authMode}`);
  log(`[SEC-14 Migration] Target: projects/${opts.projectId}/databases/${opts.databaseId}`);
  if (opts.limit !== null) {
    log(`[SEC-14 Migration] Limit:  ${opts.limit} users`);
  }

  // 1. Scan /users collection across ALL pages (until exhausted or --limit reached)
  const { docs, pagesFetched, truncatedByLimit } = await listUsersPaginated(
    baseUrl,
    token,
    opts.limit,
    fetchImpl
  );

  if (truncatedByLimit) {
    warn(
      `[SEC-14 Migration] Scan stopped at --limit ${opts.limit} (${pagesFetched} page(s) fetched); additional /users documents remain unscanned.`
    );
  }

  const listedByUid = new Map<string, ListedUserDoc>();
  const subdocMetaByUid = new Map<string, ScannedSubdocMeta>();
  const snapshots: LegacyUserPrivacySnapshot[] = [];

  for (const item of docs) {
    listedByUid.set(item.uid, item);
    const encUid = encodeURIComponent(item.uid);
    const [privateAccountRes, profileDetailsRes, moderationRes] = await Promise.all([
      opts.auditPublicOnly
        ? Promise.resolve(null)
        : fetchDocRest(`${baseUrl}/users/${encUid}/private/account`, token, fetchImpl),
      fetchDocRest(`${baseUrl}/users/${encUid}/profileDetails/details`, token, fetchImpl),
      fetchDocRest(`${baseUrl}/userModeration/${encUid}`, token, fetchImpl)
    ]);

    subdocMetaByUid.set(item.uid, {
      hadPrivateAccount: Boolean(privateAccountRes),
      privateAccountUpdateTime: privateAccountRes?.updateTime,
      hadProfileDetails: Boolean(profileDetailsRes),
      profileDetailsUpdateTime: profileDetailsRes?.updateTime,
      hadModerationDoc: Boolean(moderationRes),
      moderationUpdateTime: moderationRes?.updateTime
    });

    snapshots.push({
      uid: item.uid,
      publicDoc: item.publicDoc,
      privateAccountDoc: privateAccountRes?.data ?? null,
      profileDetailsDoc: profileDetailsRes?.data ?? null,
      moderationDoc: moderationRes?.data ?? null
    });
  }

  const plan = planUserPrivacyMigration(snapshots, nowIso, opts.actorUid, {
    auditPublicOnly: opts.auditPublicOnly
  });

  log('\n[SEC-14 Migration Plan Summary]');
  log(
    JSON.stringify(
      {
        mode,
        pagesFetched,
        truncatedByLimit,
        totalUsersScanned: plan.totalUsersScanned,
        usersNeedingMigration: plan.usersNeedingMigration,
        usersAlreadyClean: plan.usersAlreadyClean,
        privateAccountWrites: opts.auditPublicOnly ? '(not inspected in --audit-public-only)' : plan.privateAccountWrites,
        profileDetailsWrites: plan.profileDetailsWrites,
        moderationBackfills: plan.moderationBackfills,
        publicScrubs: plan.publicScrubs,
        anomalyCount: plan.anomalies.length
      },
      null,
      2
    )
  );

  if (plan.anomalies.length > 0) {
    warn('\n[Anomalies Detected]:');
    for (const a of plan.anomalies) {
      warn(`  - ${a.uid}: ${a.message}`);
    }
  }

  if (!opts.execute) {
    if (opts.auditPublicOnly) {
      if (plan.publicScrubs === 0 && plan.moderationBackfills === 0 && plan.profileDetailsWrites === 0) {
        log(
          '\n[DRY-RUN PUBLIC AUDIT] Zero legacy PII, moderation, or private-profile leaks found on public /users documents.'
        );
      } else {
        warn(
          `\n[DRY-RUN PUBLIC AUDIT] Found ${plan.publicScrubs} public user document(s) needing privacy scrubbing, ` +
            `${plan.profileDetailsWrites} missing /profileDetails backfill(s), and ${plan.moderationBackfills} missing /userModeration backfill(s). ` +
            'Full remediation requires an IAM/OAuth token.'
        );
      }
    } else {
      log('\n[DRY-RUN] Zero writes were performed. Re-run with --execute to backfill protected docs.');
    }

    return {
      mode,
      projectId: opts.projectId,
      databaseId: opts.databaseId,
      authMode,
      pagesFetched,
      truncatedByLimit,
      plan,
      privateAccountWritten: 0,
      privateAccountSkippedConcurrent: 0,
      profileDetailsWritten: 0,
      profileDetailsSkippedConcurrent: 0,
      moderationBackfilled: 0,
      moderationSkippedConcurrent: 0,
      publicScrubbed: 0,
      publicScrubSkippedConcurrent: 0,
      usersModified: 0,
      usersNoOpInPhase1: 0,
      failedCount: 0,
      failures: []
    };
  }

  let privateAccountWritten = 0;
  let privateAccountSkippedConcurrent = 0;
  let profileDetailsWritten = 0;
  let profileDetailsSkippedConcurrent = 0;
  let moderationBackfilled = 0;
  let moderationSkippedConcurrent = 0;
  let publicScrubbed = 0;
  let publicScrubSkippedConcurrent = 0;
  let usersModified = 0;
  let usersNoOpInPhase1 = 0;
  const failures: PrivacyMigrationFailure[] = [];

  const snapshotByUid = new Map<string, LegacyUserPrivacySnapshot>(snapshots.map((s) => [s.uid, s]));
  const actionableSteps = plan.steps.filter((s) => !s.noOp);

  for (let i = 0; i < actionableSteps.length; i++) {
    const step = actionableSteps[i];
    const progress = `[${i + 1}/${actionableSteps.length}]`;
    const encUid = encodeURIComponent(step.uid);
    const snap = snapshotByUid.get(step.uid);
    const listed = listedByUid.get(step.uid);
    const meta = subdocMetaByUid.get(step.uid);

    let modifiedThisUser = false;
    let phase1Failed = false;
    let phase1Conflict = false;

    // Phase 1: Write protected destination documents FIRST (non-destructive, with concurrency preconditions)
    if (step.privateAccountMerge) {
      try {
        const precondition = meta?.hadPrivateAccount
          ? { expectedUpdateTime: meta.privateAccountUpdateTime }
          : { requireAbsent: true };
        const outcome = await patchDocRest(
          `${baseUrl}/users/${encUid}/private/account`,
          token,
          step.privateAccountMerge,
          fetchImpl,
          precondition
        );
        if (outcome === 'written') {
          privateAccountWritten += 1;
          modifiedThisUser = true;
          log(`  ${progress} [PRIVATE_ACCOUNT] wrote /users/${step.uid}/private/account`);
        } else {
          privateAccountSkippedConcurrent += 1;
          phase1Conflict = true;
          log(
            `  ${progress} [SKIPPED] /users/${step.uid}/private/account changed concurrently since scan; re-run to reconcile.`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push({ uid: step.uid, step: 'private_account', error: msg });
        errorLog(`  ${progress} [FAILED] /users/${step.uid}/private/account: ${msg}`);
        phase1Failed = true;
      }
    }

    if (step.profileDetailsMerge) {
      try {
        const precondition = meta?.hadProfileDetails
          ? { expectedUpdateTime: meta.profileDetailsUpdateTime }
          : { requireAbsent: true };
        const outcome = await patchDocRest(
          `${baseUrl}/users/${encUid}/profileDetails/details`,
          token,
          step.profileDetailsMerge,
          fetchImpl,
          precondition
        );
        if (outcome === 'written') {
          profileDetailsWritten += 1;
          modifiedThisUser = true;
          log(`  ${progress} [PROFILE_DETAILS] wrote /users/${step.uid}/profileDetails/details`);
        } else {
          profileDetailsSkippedConcurrent += 1;
          phase1Conflict = true;
          log(
            `  ${progress} [SKIPPED] /users/${step.uid}/profileDetails/details changed concurrently since scan; re-run to reconcile.`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push({ uid: step.uid, step: 'profile_details', error: msg });
        errorLog(`  ${progress} [FAILED] /users/${step.uid}/profileDetails/details: ${msg}`);
        phase1Failed = true;
      }
    }

    if (step.moderationBackfill) {
      try {
        const outcome = await patchDocRest(
          `${baseUrl}/userModeration/${encUid}`,
          token,
          step.moderationBackfill,
          fetchImpl,
          { requireAbsent: true }
        );
        if (outcome === 'written') {
          moderationBackfilled += 1;
          modifiedThisUser = true;
          log(`  ${progress} [MODERATION] backfilled /userModeration/${step.uid}`);
        } else {
          moderationSkippedConcurrent += 1;
          log(`  ${progress} [SKIPPED] /userModeration/${step.uid} already exists concurrently (preserved).`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push({ uid: step.uid, step: 'moderation_backfill', error: msg });
        errorLog(`  ${progress} [FAILED] /userModeration/${step.uid}: ${msg}`);
        phase1Failed = true;
      }
    }

    // Phase 2: Scrub sensitive fields from public /users/{uid} ONLY when --scrub-public is passed,
    // Phase 1 had zero failures/conflicts, AND live GET confirms every required destination document
    // AND every migrated field about to be deleted is present.
    const needsPublicScrub = step.publicFieldsToDelete.length > 0 || Boolean(step.publicPrivacyNormalized);
    if (opts.scrubPublic && needsPublicScrub) {
      if (phase1Failed) {
        const msg = 'Skipped Phase 2 public scrub because a Phase 1 protected write failed for this user.';
        failures.push({ uid: step.uid, step: 'verify_destinations', error: msg });
        errorLog(`  ${progress} [ABORTED_SCRUB] /users/${step.uid}: ${msg}`);
      } else if (phase1Conflict) {
        publicScrubSkippedConcurrent += 1;
        log(
          `  ${progress} [SKIPPED] Deferred Phase 2 scrub on /users/${step.uid} because a Phase 1 destination changed concurrently; re-run to reconcile.`
        );
      } else {
        const requiresPrivateAccount =
          step.publicFieldsToDelete.some((f) => f === 'email' || f === 'phone' || f === 'age') ||
          Boolean(step.publicPrivacyNormalized);
        const requiresProfileDetails = step.publicFieldsToDelete.some((f) =>
          (PRIVATE_PROFILE_EXTENDED_FIELDS as readonly string[]).includes(f)
        );
        const requiresModeration = Boolean(snap && hasAnyLegacyModerationFields(snap.publicDoc));

        try {
          const [livePrivate, liveDetails, liveModeration] = await Promise.all([
            requiresPrivateAccount
              ? fetchDocRest(`${baseUrl}/users/${encUid}/private/account`, token, fetchImpl)
              : Promise.resolve(null),
            requiresProfileDetails
              ? fetchDocRest(`${baseUrl}/users/${encUid}/profileDetails/details`, token, fetchImpl)
              : Promise.resolve(null),
            requiresModeration
              ? fetchDocRest(`${baseUrl}/userModeration/${encUid}`, token, fetchImpl)
              : Promise.resolve(null)
          ]);

          const missingDestinations = verifyLiveDestinationsBeforeScrub(
            step,
            snap?.publicDoc || {},
            { requiresPrivateAccount, requiresProfileDetails, requiresModeration },
            {
              privateAccountDoc: livePrivate?.data ?? null,
              profileDetailsDoc: liveDetails?.data ?? null,
              moderationDoc: liveModeration?.data ?? null
            }
          );

          if (missingDestinations.length > 0) {
            const msg = `Refusing to scrub /users/${step.uid}: live destination verification failed for ${missingDestinations.join(', ')}.`;
            failures.push({ uid: step.uid, step: 'verify_destinations', error: msg });
            errorLog(`  ${progress} [ABORTED_SCRUB] ${msg}`);
          } else {
            const updates: Record<string, any> = { updatedAt: nowIso };
            if (step.publicPrivacyNormalized) {
              updates.privacy = step.publicPrivacyNormalized;
            }
            const outcome = await scrubFieldsRest(
              `${baseUrl}/users/${encUid}`,
              token,
              step.publicFieldsToDelete,
              updates,
              listed?.updateTime,
              fetchImpl
            );
            if (outcome === 'scrubbed') {
              publicScrubbed += 1;
              modifiedThisUser = true;
              log(`  ${progress} [SCRUBBED] /users/${step.uid} (removed=${step.publicFieldsToDelete.length})`);
            } else {
              publicScrubSkippedConcurrent += 1;
              log(`  ${progress} [SKIPPED] /users/${step.uid} changed concurrently before scrub; re-run to retry.`);
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          failures.push({ uid: step.uid, step: 'public_scrub', error: msg });
          errorLog(`  ${progress} [FAILED] scrub /users/${step.uid}: ${msg}`);
        }
      }
    }

    if (modifiedThisUser) {
      usersModified += 1;
    } else if (!opts.scrubPublic && !phase1Failed && !phase1Conflict && needsPublicScrub) {
      usersNoOpInPhase1 += 1;
    }
  }

  log(
    `\n[SEC-14 Migration Summary] usersModified=${usersModified}, usersNoOpInPhase1=${usersNoOpInPhase1}, ` +
      `privateAccountWritten=${privateAccountWritten}, privateAccountSkippedConcurrent=${privateAccountSkippedConcurrent}, ` +
      `profileDetailsWritten=${profileDetailsWritten}, profileDetailsSkippedConcurrent=${profileDetailsSkippedConcurrent}, ` +
      `moderationBackfilled=${moderationBackfilled}, moderationSkippedConcurrent=${moderationSkippedConcurrent}, ` +
      `publicScrubbed=${publicScrubbed}, publicScrubSkippedConcurrent=${publicScrubSkippedConcurrent}, ` +
      `failed=${failures.length}.`
  );

  return {
    mode,
    projectId: opts.projectId,
    databaseId: opts.databaseId,
    authMode,
    pagesFetched,
    truncatedByLimit,
    plan,
    privateAccountWritten,
    privateAccountSkippedConcurrent,
    profileDetailsWritten,
    profileDetailsSkippedConcurrent,
    moderationBackfilled,
    moderationSkippedConcurrent,
    publicScrubbed,
    publicScrubSkippedConcurrent,
    usersModified,
    usersNoOpInPhase1,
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

  const result = await runPrivacyMigration(opts);
  if (result.failedCount > 0) {
    process.exit(1);
  }
}

const isDirectCliExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  /migrate-user-privacy(\.[cm]?[jt]s)?$/i.test(process.argv[1]);

if (isDirectCliExecution) {
  main().catch((err) => {
    console.error('[migrate-user-privacy] Fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
