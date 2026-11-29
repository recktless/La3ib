#!/usr/bin/env npx tsx
/**
 * Opt-In User Privacy & Sensitive Field Migration Script (SEC-14)
 *
 * Migrates sensitive fields (`email`, `phone`, hidden `age`, full `privacy`,
 * legacy moderation/admin fields, and private-profile extended details) off
 * public `/users/{uid}` documents into protected subcollections:
 *   - `/users/{uid}/private/account` (owner-only)
 *   - `/users/{uid}/profileDetails/details` (owner/friends/admin)
 *   - `/userModeration/{uid}` (preserved if existing; backfilled only when missing)
 *
 * SAFETY DEFAULTS:
 * - DRY-RUN BY DEFAULT (prints full plan, performs zero writes).
 * - Requires explicit `--execute` flag to perform Firestore writes.
 * - Requires explicit `--scrub-public` alongside `--execute` to delete old fields
 *   from `/users/{uid}` ONLY AFTER verifying target documents were written first!
 *   (Two-phase safe rollout: run `--execute` first, verify reads, then `--execute --scrub-public`.)
 * - Targets named Firestore DB `ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d`.
 * - Idempotent: safe to re-run multiple times.
 *
 * ROLLBACK GUIDANCE:
 * - Phase 1 (`--execute` without `--scrub-public`) is non-destructive; legacy fields remain
 *   untouched on `/users/{uid}` while new protected docs are populated.
 * - Before running Phase 2 (`--execute --scrub-public`), export a Firestore backup snapshot
 *   via `gcloud firestore export gs://<backup-bucket>/pre-sec14-backup --database=ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d`.
 *
 * Usage:
 *   npx tsx scripts/migrate-user-privacy.ts                         # Dry-run report only
 *   npx tsx scripts/migrate-user-privacy.ts --execute               # Phase 1: backfill private/details/moderation docs
 *   npx tsx scripts/migrate-user-privacy.ts --execute --scrub-public # Phase 2: backfill + scrub sensitive fields from /users/{uid}
 *   npx tsx scripts/migrate-user-privacy.ts --help
 */

import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  decodeFirestoreDocumentFields,
  encodeFirestoreFields,
  getFirestoreRestBaseUrl
} from '../src/lib/serverAuth';
import {
  planUserPrivacyMigration,
  type LegacyUserPrivacySnapshot
} from '../src/lib/userPrivacyMigration';

function printHelp() {
  console.log(`
La3ib SEC-14 User Privacy Migration Tool (Dry-Run by Default)
==============================================================
Target Project:  ${process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID}
Target Database: ${process.env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID}

Options:
  --help            Show this usage summary and exit.
  --execute         Execute Phase 1 writes (/private/account, /profileDetails/details, /userModeration).
                    Does NOT delete legacy fields from /users/{uid} unless --scrub-public is also passed.
  --scrub-public    (Requires --execute) Phase 2: remove sensitive/private fields from public /users/{uid}
                    AFTER verifying protected documents exist.
  --limit <N>       Maximum number of /users documents to scan (default: 500).

Authentication:
  Provide a Google Cloud / Firebase Admin OAuth2 bearer token via:
    export GOOGLE_ACCESS_TOKEN="$(gcloud auth print-access-token)"
  (Requires IAM permissions on the named Firestore database.)
`);
}

async function fetchDocRest(url: string, token: string): Promise<Record<string, any> | null> {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Firestore GET ${url} failed (${res.status}): ${await res.text()}`);
  }
  const json = (await res.json()) as { fields?: Record<string, any> };
  return decodeFirestoreDocumentFields(json.fields);
}

async function patchDocRest(url: string, token: string, fieldsObj: Record<string, any>): Promise<void> {
  const fieldPaths = Object.keys(fieldsObj).filter((k) => fieldsObj[k] !== undefined);
  const maskParams = fieldPaths.map((p) => `updateMask.fieldPaths=${encodeURIComponent(p)}`).join('&');
  const targetUrl = maskParams ? `${url}?${maskParams}` : url;
  const res = await fetch(targetUrl, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: encodeFirestoreFields(fieldsObj) })
  });
  if (!res.ok) {
    throw new Error(`Firestore PATCH ${targetUrl} failed (${res.status}): ${await res.text()}`);
  }
}

async function scrubFieldsRest(
  url: string,
  token: string,
  fieldsToDelete: string[],
  updates: Record<string, any>
): Promise<void> {
  const maskPaths = [...fieldsToDelete, ...Object.keys(updates)];
  if (maskPaths.length === 0) return;
  const maskParams = maskPaths.map((p) => `updateMask.fieldPaths=${encodeURIComponent(p)}`).join('&');
  const targetUrl = `${url}?${maskParams}`;
  // In Firestore REST PATCH, any field listed in updateMask.fieldPaths that is omitted from `fields` is deleted.
  const res = await fetch(targetUrl, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: encodeFirestoreFields(updates) })
  });
  if (!res.ok) {
    throw new Error(`Firestore scrub PATCH ${targetUrl} failed (${res.status}): ${await res.text()}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    process.exit(0);
  }

  const execute = args.includes('--execute');
  const scrubPublic = args.includes('--scrub-public');
  const limitIdx = args.indexOf('--limit');
  const scanLimit = limitIdx !== -1 && args[limitIdx + 1] ? Math.max(1, parseInt(args[limitIdx + 1], 10) || 500) : 500;

  if (scrubPublic && !execute) {
    console.error('[ERROR] --scrub-public cannot be used without --execute.');
    process.exit(1);
  }

  const token = process.env.GOOGLE_ACCESS_TOKEN || '';
  if (!token) {
    console.error('[ERROR] Missing GOOGLE_ACCESS_TOKEN environment variable. Run with --help for instructions.');
    process.exit(1);
  }

  const projectId = process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID;
  const databaseId = process.env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID;
  const baseUrl = getFirestoreRestBaseUrl(projectId, databaseId);

  console.log(`[SEC-14 Migration] Mode: ${execute ? (scrubPublic ? 'EXECUTE (PHASE 1 + PHASE 2 SCRUB)' : 'EXECUTE (PHASE 1 BACKFILL ONLY)') : 'DRY-RUN (NO WRITES)'}`);
  console.log(`[SEC-14 Migration] Target: projects/${projectId}/databases/${databaseId}`);

  // 1. Scan /users collection
  const listRes = await fetch(`${baseUrl}/users?pageSize=${Math.min(500, scanLimit)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  });
  if (!listRes.ok) {
    throw new Error(`Failed to list /users (${listRes.status}): ${await listRes.text()}`);
  }
  const listJson = (await listRes.json()) as { documents?: Array<{ name: string; fields?: Record<string, any> }> };
  const docs = listJson.documents || [];

  const snapshots: LegacyUserPrivacySnapshot[] = [];
  for (const d of docs) {
    const uid = d.name.split('/').pop() || '';
    if (!uid) continue;
    const publicDoc = decodeFirestoreDocumentFields(d.fields);
    const [privateAccountDoc, profileDetailsDoc, moderationDoc] = await Promise.all([
      fetchDocRest(`${baseUrl}/users/${encodeURIComponent(uid)}/private/account`, token),
      fetchDocRest(`${baseUrl}/users/${encodeURIComponent(uid)}/profileDetails/details`, token),
      fetchDocRest(`${baseUrl}/userModeration/${encodeURIComponent(uid)}`, token)
    ]);
    snapshots.push({ uid, publicDoc, privateAccountDoc, profileDetailsDoc, moderationDoc });
  }

  const plan = planUserPrivacyMigration(snapshots);
  console.log('\n[SEC-14 Migration Plan Summary]');
  console.log(JSON.stringify({
    totalUsersScanned: plan.totalUsersScanned,
    usersNeedingMigration: plan.usersNeedingMigration,
    usersAlreadyClean: plan.usersAlreadyClean,
    privateAccountWrites: plan.privateAccountWrites,
    profileDetailsWrites: plan.profileDetailsWrites,
    moderationBackfills: plan.moderationBackfills,
    publicScrubs: plan.publicScrubs,
    anomalyCount: plan.anomalies.length
  }, null, 2));

  if (plan.anomalies.length > 0) {
    console.warn('\n[Anomalies Detected]:');
    for (const a of plan.anomalies) {
      console.warn(`  - ${a.uid}: ${a.message}`);
    }
  }

  if (!execute) {
    console.log('\n[DRY-RUN] No writes were performed. Re-run with --execute to backfill protected docs.');
    process.exit(0);
  }

  const nowIso = new Date().toISOString();
  let migratedCount = 0;

  for (const step of plan.steps) {
    if (step.noOp) continue;
    const encUid = encodeURIComponent(step.uid);

    // Phase 1: Write protected docs FIRST (non-destructive)
    if (step.privateAccountMerge) {
      await patchDocRest(`${baseUrl}/users/${encUid}/private/account`, token, step.privateAccountMerge);
    }
    if (step.profileDetailsMerge) {
      await patchDocRest(`${baseUrl}/users/${encUid}/profileDetails/details`, token, step.profileDetailsMerge);
    }
    if (step.moderationBackfill) {
      await patchDocRest(`${baseUrl}/userModeration/${encUid}`, token, step.moderationBackfill);
    }

    // Phase 2: Scrub sensitive fields from public /users/{uid} ONLY when --scrub-public is explicitly passed
    if (scrubPublic && (step.publicFieldsToDelete.length > 0 || step.publicPrivacyNormalized)) {
      const updates: Record<string, any> = { updatedAt: nowIso };
      if (step.publicPrivacyNormalized) {
        updates.privacy = step.publicPrivacyNormalized;
      }
      await scrubFieldsRest(`${baseUrl}/users/${encUid}`, token, step.publicFieldsToDelete, updates);
    }

    migratedCount += 1;
  }

  console.log(`\n[SEC-14 Migration] Completed successfully for ${migratedCount} user(s).`);
}

main().catch((err) => {
  console.error('[SEC-14 Migration] Fatal error:', err);
  process.exit(1);
});
