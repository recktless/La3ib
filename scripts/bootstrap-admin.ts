#!/usr/bin/env tsx
/**
 * SEC-06 Owner-Controlled Administrator Bootstrap & Management CLI
 *
 * Manages the authoritative `/admins/{uid}` registry in the La3ib named Firestore database
 * (`ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d`).
 *
 * SECURITY PROPERTIES:
 * - Owner-only CLI tool (NO public HTTP endpoint exists for admin initialization).
 * - Runs in `--dry-run` mode by default (ZERO writes unless `--execute` is passed).
 * - Authenticates with `GOOGLE_OAUTH_ACCESS_TOKEN` or `FIREBASE_SERVICE_ACCOUNT_JSON`
 *   (or `FIREBASE_ADMIN_ID_TOKEN` for existing active admins adding/revoking peers).
 * - Prevents revoking the LAST active administrator unless `--force-last-admin` is passed.
 * - Appends an immutable audit entry to `/moderationLogs` on every `--execute` mutation.
 *
 * Usage:
 *   # Inspect current /admins registry (dry-run by default):
 *   npx tsx scripts/bootstrap-admin.ts --action inspect
 *
 *   # Preview granting initial owner admin (dry-run):
 *   npx tsx scripts/bootstrap-admin.ts --action grant --uid <FIREBASE_UID> --email <OWNER_EMAIL>
 *
 *   # Execute granting admin:
 *   npx tsx scripts/bootstrap-admin.ts --action grant --uid <FIREBASE_UID> --email <OWNER_EMAIL> --execute
 *
 *   # Revoke an admin safely (blocks if last active admin):
 *   npx tsx scripts/bootstrap-admin.ts --action revoke --uid <TARGET_UID> --execute
 */

import { getGoogleServiceAccountAccessToken, parseServiceAccountJson } from '../src/lib/serverAuth';

const DEFAULT_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'influential-odyssey-hggh3';
const DEFAULT_DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID || 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d';

export interface CliOptions {
  action: 'inspect' | 'grant' | 'revoke';
  uid: string;
  email: string;
  actorUid: string;
  actorUidExplicit: boolean;
  projectId: string;
  databaseId: string;
  execute: boolean;
  forceLastAdmin: boolean;
  help: boolean;
}

export interface BootstrapAdminAuditLogEntry {
  id: string;
  moderatorId: string;
  moderatorName: string;
  action: 'grant_admin' | 'revoke_admin';
  targetType: 'admin';
  targetId: string;
  targetName: string;
  outcome: 'success';
  previousState: string;
  updatedState: string;
  details: string;
  modifiedFields: string[];
  createdAt: string;
}

/**
 * Decodes the `user_id` / `sub` UID claim from a Firebase ID token payload (for audit attribution).
 * Cryptographic verification is performed by Firestore when the token is submitted.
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
    return candidate && /^[a-zA-Z0-9_-]{1,128}$/.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Builds a `/moderationLogs/{logId}` audit entry strictly conforming to `firestore.rules`:
 * - `action` in `['grant_admin', 'revoke_admin']`
 * - `targetType == 'admin'`
 * - `previousState` and `updatedState` are strings <= 500 chars
 * - `details` is a string <= 2000 chars
 * - `modifiedFields` is a list of strings
 */
export function buildBootstrapAdminAuditLog(params: {
  logId: string;
  action: 'grant_admin' | 'revoke_admin';
  actorUid: string;
  targetUid: string;
  targetEmail?: string;
  wasActive: boolean;
  nowIso: string;
}): BootstrapAdminAuditLogEntry {
  const previousState = params.wasActive ? 'active=true, role=admin' : 'active=false';
  const updatedState =
    params.action === 'grant_admin'
      ? 'active=true, role=admin, revokedAt=null'
      : `active=false, role=admin, revokedAt=${params.nowIso}`;
  const details =
    params.action === 'grant_admin'
      ? 'Administrator privilege granted via owner bootstrap CLI.'
      : 'Administrator privilege revoked via owner bootstrap CLI.';
  const modifiedFields =
    params.action === 'grant_admin'
      ? ['uid', 'role', 'active', 'grantedAt', 'grantedBy', 'revokedAt', 'revokedBy', 'updatedAt']
      : ['active', 'revokedAt', 'revokedBy', 'updatedAt'];

  return {
    id: params.logId,
    moderatorId: params.actorUid,
    moderatorName: 'Owner Bootstrap CLI',
    action: params.action,
    targetType: 'admin',
    targetId: params.targetUid,
    targetName: params.targetEmail || params.targetUid,
    outcome: 'success',
    previousState: previousState.slice(0, 500),
    updatedState: updatedState.slice(0, 500),
    details: details.slice(0, 2000),
    modifiedFields,
    createdAt: params.nowIso
  };
}

function printHelp(): void {
  console.log(`
La3ib SEC-06 Administrator Bootstrap & Registry CLI

Usage:
  npx tsx scripts/bootstrap-admin.ts [options]

Options:
  --action <inspect|grant|revoke>   Action to perform (default: inspect)
  --uid <firebase-uid>              Target Firebase Auth UID (required for grant/revoke)
  --email <email>                   Optional informational email metadata stored on /admins/{uid}
  --actor-uid <uid>                 Actor UID recorded in grantedBy/revokedBy (default: owner-bootstrap-cli)
  --project <project-id>            Firebase project ID (default: ${DEFAULT_PROJECT_ID})
  --database <database-id>          Firestore database ID (default: ${DEFAULT_DATABASE_ID})
  --dry-run                         Preview without writing (default)
  --execute                         Commit writes to Firestore
  --force-last-admin                Allow revoking the last active administrator (dangerous)
  --help, -h                        Show this help message

Authentication (provide ONE via environment variable):
  GOOGLE_OAUTH_ACCESS_TOKEN         OAuth2 access token with Cloud Datastore/Firestore scope
                                    (e.g. from \`gcloud auth print-access-token\`)
  FIREBASE_SERVICE_ACCOUNT_JSON     JSON string of a Google Cloud / Firebase service account key
  FIREBASE_ADMIN_ID_TOKEN           Firebase ID token of an already-active admin (for adding/revoking peers)
`);
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    action: 'inspect',
    uid: '',
    email: '',
    actorUid: process.env.ADMIN_UID || 'owner-bootstrap-cli',
    actorUidExplicit: Boolean(process.env.ADMIN_UID),
    projectId: DEFAULT_PROJECT_ID,
    databaseId: DEFAULT_DATABASE_ID,
    execute: false,
    forceLastAdmin: false,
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
    } else if (arg === '--force-last-admin') {
      opts.forceLastAdmin = true;
    } else if (arg === '--action' && argv[i + 1]) {
      const val = argv[++i];
      if (val !== 'inspect' && val !== 'grant' && val !== 'revoke') {
        throw new Error(`Invalid --action "${val}". Must be inspect, grant, or revoke.`);
      }
      opts.action = val;
    } else if (arg === '--uid' && argv[i + 1]) {
      opts.uid = argv[++i].trim();
    } else if (arg === '--email' && argv[i + 1]) {
      opts.email = argv[++i].trim().toLowerCase();
    } else if (arg === '--actor-uid' && argv[i + 1]) {
      opts.actorUid = argv[++i].trim();
      opts.actorUidExplicit = true;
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
  if ('mapValue' in val) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val.mapValue?.fields || {})) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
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
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = encodeFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function encodeDocFields(payload: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) fields[k] = encodeFirestoreValue(v);
  }
  return fields;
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
    'Missing credentials. Set GOOGLE_OAUTH_ACCESS_TOKEN (recommended for initial owner bootstrap), ' +
      'FIREBASE_SERVICE_ACCOUNT_JSON, or FIREBASE_ADMIN_ID_TOKEN.'
  );
}

async function listAdmins(
  projectId: string,
  databaseId: string,
  token: string
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  const results: Array<{ id: string; data: Record<string, any> }> = [];
  let pageToken: string | undefined;
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/admins`;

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
      const bootstrapHint =
        res.status === 403 && !process.env.GOOGLE_OAUTH_ACCESS_TOKEN && !process.env.FIREBASE_SERVICE_ACCOUNT_JSON
          ? ' Note: Listing or bootstrapping the initial admin requires GOOGLE_OAUTH_ACCESS_TOKEN (e.g. `gcloud auth print-access-token`) or FIREBASE_SERVICE_ACCOUNT_JSON with owner/Datastore IAM permissions.'
          : '';
      throw new Error(`Failed to list /admins: HTTP ${res.status} ${body}${bootstrapHint}`);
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

function isRecordActiveAdmin(doc: { id: string; data: Record<string, any> }): boolean {
  return (
    doc.data.active === true &&
    doc.data.role === 'admin' &&
    doc.data.uid === doc.id &&
    (doc.data.revokedAt === null || doc.data.revokedAt === undefined)
  );
}

async function writeDocument(
  projectId: string,
  databaseId: string,
  token: string,
  collection: string,
  docId: string,
  payload: Record<string, any>
): Promise<void> {
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ fields: encodeDocFields(payload) })
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const bootstrapHint =
      res.status === 403 && !process.env.GOOGLE_OAUTH_ACCESS_TOKEN && !process.env.FIREBASE_SERVICE_ACCOUNT_JSON
        ? ' Note: First-time /admins bootstrap requires GOOGLE_OAUTH_ACCESS_TOKEN or FIREBASE_SERVICE_ACCOUNT_JSON (Firebase ID tokens cannot write /admins unless already active).'
        : '';
    throw new Error(`Failed writing /${collection}/${docId}: HTTP ${res.status} ${body}${bootstrapHint}`);
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const token = await resolveBearerToken();
  const admins = await listAdmins(opts.projectId, opts.databaseId, token);
  const activeAdmins = admins.filter(isRecordActiveAdmin);

  console.log(`Target project:  ${opts.projectId}`);
  console.log(`Target database: ${opts.databaseId}`);
  console.log(`Mode:            ${opts.execute ? 'EXECUTE (writes enabled)' : 'DRY-RUN (no writes)'}`);
  console.log(`Action:          ${opts.action}`);
  console.log(`Existing /admins docs: ${admins.length} (active: ${activeAdmins.length})`);

  if (opts.action === 'inspect') {
    for (const a of admins) {
      const status = isRecordActiveAdmin(a) ? 'ACTIVE' : 'INACTIVE/REVOKED';
      console.log(
        `  - ${a.id} [${status}] role=${a.data.role || 'n/a'} email=${a.data.email || 'n/a'} grantedBy=${a.data.grantedBy || 'n/a'}`
      );
    }
    return;
  }

  if (!opts.uid || opts.uid.length < 3 || opts.uid.length > 128) {
    throw new Error('--uid <firebase-uid> is required for grant/revoke actions.');
  }

  if (!opts.actorUidExplicit && process.env.FIREBASE_ADMIN_ID_TOKEN && !process.env.GOOGLE_OAUTH_ACCESS_TOKEN && !process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const tokenUid = decodeFirebaseIdTokenUid(process.env.FIREBASE_ADMIN_ID_TOKEN);
    if (tokenUid) {
      opts.actorUid = tokenUid;
    }
  }

  const existing = admins.find(a => a.id === opts.uid);
  const nowIso = new Date().toISOString();

  if (opts.action === 'grant') {
    const nextDoc: Record<string, any> = {
      uid: opts.uid,
      role: 'admin',
      active: true,
      grantedAt: existing?.data?.grantedAt || nowIso,
      grantedBy: opts.actorUid,
      revokedAt: null,
      revokedBy: null,
      updatedAt: nowIso
    };
    if (opts.email) {
      nextDoc.email = opts.email;
    } else if (existing?.data?.email) {
      nextDoc.email = existing.data.email;
    }

    const logId = `admin-grant-${opts.uid}-${Date.now()}`;
    const auditLog = buildBootstrapAdminAuditLog({
      logId,
      action: 'grant_admin',
      actorUid: opts.actorUid,
      targetUid: opts.uid,
      targetEmail: nextDoc.email,
      wasActive: existing ? isRecordActiveAdmin(existing) : false,
      nowIso
    });

    console.log('\nPlanned /admins/' + opts.uid + ' payload:');
    console.log(JSON.stringify(nextDoc, null, 2));
    console.log('\nPlanned /moderationLogs/' + logId + ' payload:');
    console.log(JSON.stringify(auditLog, null, 2));

    if (!opts.execute) {
      console.log('\nDRY-RUN complete. Re-run with --execute to commit.');
      return;
    }

    await writeDocument(opts.projectId, opts.databaseId, token, 'admins', opts.uid, nextDoc);
    await writeDocument(opts.projectId, opts.databaseId, token, 'moderationLogs', logId, auditLog);

    console.log(`\nSuccessfully granted active admin privileges to /admins/${opts.uid}.`);
    return;
  }

  if (opts.action === 'revoke') {
    if (!existing) {
      throw new Error(`Admin document /admins/${opts.uid} does not exist.`);
    }

    const remainingActive = activeAdmins.filter(a => a.id !== opts.uid);
    if (remainingActive.length === 0 && !opts.forceLastAdmin) {
      throw new Error(
        `Refusing to revoke ${opts.uid} because it is the LAST active administrator. ` +
          'Grant another active administrator first, or pass --force-last-admin if intentional.'
      );
    }

    const nextDoc: Record<string, any> = {
      ...existing.data,
      uid: opts.uid,
      role: 'admin',
      active: false,
      revokedAt: nowIso,
      revokedBy: opts.actorUid,
      updatedAt: nowIso
    };

    const logId = `admin-revoke-${opts.uid}-${Date.now()}`;
    const auditLog = buildBootstrapAdminAuditLog({
      logId,
      action: 'revoke_admin',
      actorUid: opts.actorUid,
      targetUid: opts.uid,
      targetEmail: typeof existing.data?.email === 'string' ? existing.data.email : undefined,
      wasActive: isRecordActiveAdmin(existing),
      nowIso
    });

    console.log('\nPlanned /admins/' + opts.uid + ' revocation payload:');
    console.log(JSON.stringify(nextDoc, null, 2));
    console.log('\nPlanned /moderationLogs/' + logId + ' payload:');
    console.log(JSON.stringify(auditLog, null, 2));

    if (!opts.execute) {
      console.log('\nDRY-RUN complete. Re-run with --execute to commit.');
      return;
    }

    await writeDocument(opts.projectId, opts.databaseId, token, 'admins', opts.uid, nextDoc);
    await writeDocument(opts.projectId, opts.databaseId, token, 'moderationLogs', logId, auditLog);

    console.log(`\nSuccessfully revoked admin privileges for /admins/${opts.uid}.`);
  }
}

const isDirectCliExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  /bootstrap-admin(\.[cm]?[jt]s)?$/i.test(process.argv[1]);

if (isDirectCliExecution) {
  main().catch(err => {
    console.error('[bootstrap-admin] Error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
