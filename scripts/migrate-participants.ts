#!/usr/bin/env tsx
/**
 * SEC-04 Authoritative Game Participants Subcollection Migration CLI
 *
 * Audits all `/games/{gameId}` documents in the La3ib named Firestore database
 * (`ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d`) and backfills missing
 * `/games/{gameId}/participants/{uid}` subcollection documents.
 *
 * SAFETY DEFAULTS:
 * - Runs in `--dry-run` mode by default (ZERO writes unless `--execute` is passed).
 * - NEVER mutates or deletes existing `/games/{gameId}` parent documents.
 * - NEVER overwrites existing `/games/{gameId}/participants/{uid}` subdocs
 *   (enforces Firestore `currentDocument.exists=false` precondition on every write).
 * - Idempotent and safe to re-run; reports created, skipped, and roster anomalies.
 *
 * Usage:
 *   # 1. Dry-run audit (default):
 *   npx tsx scripts/migrate-participants.ts --dry-run
 *
 *   # 2. Execute backfill:
 *   npx tsx scripts/migrate-participants.ts --execute
 */

import {
  decodeFirestoreDocumentFields,
  encodeFirestoreFields,
  getGoogleServiceAccountAccessToken,
  parseServiceAccountJson
} from '../src/lib/serverAuth';
import {
  planParticipantMigration,
  type ExistingParticipantSubdocInput,
  type LegacyGameRosterInput,
  type PlannedParticipantBackfill
} from '../src/lib/participantMigration';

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
La3ib SEC-04 Authoritative Participants Subcollection Migration CLI

Usage:
  npx tsx scripts/migrate-participants.ts [options]

Options:
  --dry-run                         Audit and preview only — ZERO writes (default)
  --execute                         Backfill missing /games/{gameId}/participants/{uid} subdocs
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

async function listCollectionPath(
  projectId: string,
  databaseId: string,
  token: string,
  collectionPath: string
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  const results: Array<{ id: string; data: Record<string, any> }> = [];
  let pageToken: string | undefined;
  const encodedSegments = collectionPath.split('/').map(encodeURIComponent).join('/');
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/${encodedSegments}`;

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
      throw new Error(`Failed listing /${collectionPath}: HTTP ${res.status} ${body}`);
    }
    const json = (await res.json()) as { documents?: any[]; nextPageToken?: string };
    for (const doc of json.documents || []) {
      const id = String(doc.name || '').split('/').pop() || '';
      results.push({ id, data: decodeFirestoreDocumentFields(doc.fields) });
    }
    pageToken = json.nextPageToken;
  } while (pageToken);

  return results;
}

async function createParticipantSubdocIfAbsent(
  projectId: string,
  databaseId: string,
  token: string,
  item: PlannedParticipantBackfill,
  nowIso: string
): Promise<'created' | 'already_exists'> {
  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/games/${encodeURIComponent(item.gameId)}/participants/${encodeURIComponent(item.uid)}`
  );
  // Precondition guarantees we NEVER overwrite an existing participant subdoc.
  url.searchParams.set('currentDocument.exists', 'false');

  const res = await fetch(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({
      fields: encodeFirestoreFields({
        ...item.document,
        updatedAt: nowIso
      })
    })
  });

  if (res.status === 409 || res.status === 412) {
    return 'already_exists';
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed creating /games/${item.gameId}/participants/${item.uid}: HTTP ${res.status} ${body}`);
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
  const gameDocs = await listCollectionPath(opts.projectId, opts.databaseId, token, 'games');

  const existingSubdocs: ExistingParticipantSubdocInput[] = [];
  for (const g of gameDocs) {
    const subdocs = await listCollectionPath(opts.projectId, opts.databaseId, token, `games/${g.id}/participants`);
    for (const s of subdocs) {
      existingSubdocs.push({ gameId: g.id, uid: s.id });
    }
  }

  const gameInputs: LegacyGameRosterInput[] = gameDocs.map((g) => ({
    gameId: g.id,
    organizerId: typeof g.data.organizerId === 'string' ? g.data.organizerId : '',
    pricePerPlayerKWD: typeof g.data.pricePerPlayerKWD === 'number' ? g.data.pricePerPlayerKWD : 0,
    status: typeof g.data.status === 'string' ? g.data.status : undefined,
    createdAt: typeof g.data.createdAt === 'string' ? g.data.createdAt : undefined,
    participants: Array.isArray(g.data.participants) ? g.data.participants : [],
    participantIds: Array.isArray(g.data.participantIds) ? g.data.participantIds : []
  }));

  const plan = planParticipantMigration(gameInputs, existingSubdocs);

  console.log(`Target project:          ${opts.projectId}`);
  console.log(`Target database:         ${opts.databaseId}`);
  console.log(`Mode:                    ${opts.execute ? 'EXECUTE (writes enabled)' : 'DRY-RUN (no writes)'}`);
  console.log(`Games scanned:           ${plan.totalGamesScanned}`);
  console.log(`Existing subdocs found:  ${plan.totalExistingSubdocsScanned}`);
  console.log(`Already consistent:      ${plan.alreadyConsistentCount}`);
  console.log(`Subdocs to backfill:     ${plan.actions.length}`);
  console.log(`Anomalies detected:      ${plan.anomalies.length}`);

  if (plan.anomalies.length > 0) {
    console.log('\n[ROSTER ANOMALIES — PARENT GAMES NOT MODIFIED]:');
    for (const a of plan.anomalies) {
      console.log(`  - [${a.type}] ${a.details}`);
    }
  }

  if (!opts.execute) {
    console.log('\nDRY-RUN complete. No documents were modified. Re-run with --execute to backfill missing participant subdocs.');
    return;
  }

  let createdCount = 0;
  let skippedCount = 0;
  const nowIso = new Date().toISOString();

  for (const item of plan.actions) {
    const outcome = await createParticipantSubdocIfAbsent(
      opts.projectId,
      opts.databaseId,
      token,
      item,
      nowIso
    );
    if (outcome === 'created') {
      createdCount++;
    } else {
      skippedCount++;
    }
  }

  console.log(`\nMigration complete: created=${createdCount}, skippedConcurrent=${skippedCount}, anomalies=${plan.anomalies.length}.`);
}

main().catch((err) => {
  console.error('[migrate-participants] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
