/**
 * Task 8C — Production Migration Scripts Verification Suite
 *
 * Tests `scripts/migrate-usernames.ts`, `scripts/migrate-user-moderation.ts`, and
 * `scripts/migrate-user-privacy.ts` against an in-memory Cloud Firestore REST API
 * harness enforcing preconditions (`currentDocument.exists`, `currentDocument.updateTime`),
 * `updateMask.fieldPaths`, multi-page `nextPageToken` pagination, and exact `firestore.rules`
 * field schemas.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  parseArgs as parseUsernameArgs,
  buildUsernameReservationFields,
  runUsernameMigration
} from '../scripts/migrate-usernames';
import {
  parseArgs as parseModerationArgs,
  decodeFirebaseIdTokenUid,
  resolveModerationAuthAndActor,
  encodeFirestoreValue as encodeModerationValue,
  runModerationMigration
} from '../scripts/migrate-user-moderation';
import {
  parseArgs as parsePrivacyArgs,
  resolvePrivacyAuth,
  encodePrivacyFirestoreFields,
  verifyLiveDestinationsBeforeScrub,
  runPrivacyMigration
} from '../scripts/migrate-user-privacy';
import {
  hasAnyLegacyModerationFields,
  planSingleUserPrivacyMigration,
  planUserPrivacyMigration
} from '../src/lib/userPrivacyMigration';
import {
  buildModerationMigrationPlan,
  hasLegacyModerationFlags,
  LEGACY_MODERATION_PROHIBITED_FIELDS
} from '../src/lib/moderationMigration';

const EXPECTED_PROJECT = 'influential-odyssey-hggh3';
const EXPECTED_DATABASE = 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d';
const EXPECTED_BASE = `https://firestore.googleapis.com/v1/projects/${EXPECTED_PROJECT}/databases/${EXPECTED_DATABASE}/documents`;

function makeUnsignedJwt(payload: Record<string, any>): string {
  const b64url = (obj: Record<string, any>) =>
    Buffer.from(JSON.stringify(obj), 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  return `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url(payload)}.fake-sig`;
}

interface StoredDoc {
  fields: Record<string, any>;
  updateTime: string;
}

/**
 * Lightweight in-memory Firestore REST API simulator supporting:
 * - Paginated collection listing (`pageSize`, `pageToken`, `nextPageToken`)
 * - Document GET (`404` when absent)
 * - Document PATCH with `currentDocument.exists`, `currentDocument.updateTime`, and `updateMask.fieldPaths`
 * - Request recording for asserting zero writes in dry-run and exact URL/payload assertions
 */
function createMockFirestoreRest(options: {
  initialDocs?: Record<string, StoredDoc>;
  pageSizeOverride?: number;
  onPatchHook?: (docPath: string, url: URL, body: any) => Response | null;
  onGetHook?: (docPath: string, url: URL) => Response | null;
} = {}) {
  const docs = new Map<string, StoredDoc>();
  for (const [k, v] of Object.entries(options.initialDocs || {})) {
    docs.set(k, {
      fields: JSON.parse(JSON.stringify(v.fields)),
      updateTime: v.updateTime
    });
  }

  let clockCounter = 1;
  const requests: Array<{ method: string; url: string; body?: any }> = [];

  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const url = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, url: urlStr, body });

    const prefix = `${EXPECTED_BASE}/`;
    if (!urlStr.startsWith(prefix)) {
      return new Response(JSON.stringify({ error: { message: `Unexpected target URL: ${urlStr}` } }), {
        status: 400
      });
    }

    const rawPath = url.pathname.split('/documents/')[1] || '';
    const decodedPath = rawPath
      .split('/')
      .map((s) => decodeURIComponent(s))
      .join('/');

    if (method === 'GET') {
      if (options.onGetHook) {
        const hooked = options.onGetHook(decodedPath, url);
        if (hooked) return hooked;
      }

      const segments = decodedPath.split('/').filter(Boolean);
      // Odd segment count => collection list
      if (segments.length % 2 === 1) {
        const colPrefix = `${decodedPath}/`;
        const matching = Array.from(docs.entries())
          .filter(([p]) => p.startsWith(colPrefix) && !p.slice(colPrefix.length).includes('/'))
          .sort(([a], [b]) => a.localeCompare(b));

        const requestedPageSize = Number(url.searchParams.get('pageSize') || '200');
        const effectivePageSize = options.pageSizeOverride
          ? Math.min(options.pageSizeOverride, requestedPageSize)
          : requestedPageSize;
        const startIdx = Number(url.searchParams.get('pageToken') || '0');
        const slice = matching.slice(startIdx, startIdx + effectivePageSize);
        const nextIdx = startIdx + slice.length;
        const nextPageToken = nextIdx < matching.length ? String(nextIdx) : undefined;

        return new Response(
          JSON.stringify({
            documents: slice.map(([p, d]) => ({
              name: `projects/${EXPECTED_PROJECT}/databases/${EXPECTED_DATABASE}/documents/${p}`,
              fields: d.fields,
              updateTime: d.updateTime
            })),
            ...(nextPageToken ? { nextPageToken } : {})
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      // Even segment count => document get
      const existing = docs.get(decodedPath);
      if (!existing) {
        return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          name: `projects/${EXPECTED_PROJECT}/databases/${EXPECTED_DATABASE}/documents/${decodedPath}`,
          fields: existing.fields,
          updateTime: existing.updateTime
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (method === 'PATCH') {
      if (options.onPatchHook) {
        const hooked = options.onPatchHook(decodedPath, url, body);
        if (hooked) return hooked;
      }

      const existing = docs.get(decodedPath);
      const reqExists = url.searchParams.get('currentDocument.exists');
      const reqUpdateTime = url.searchParams.get('currentDocument.updateTime');

      if (reqExists === 'false' && existing) {
        return new Response(JSON.stringify({ error: { status: 'ALREADY_EXISTS' } }), { status: 409 });
      }
      if (reqExists === 'true' && !existing) {
        return new Response(JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } }), { status: 412 });
      }
      if (reqUpdateTime && (!existing || existing.updateTime !== reqUpdateTime)) {
        return new Response(JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } }), { status: 412 });
      }

      const maskPaths = url.searchParams.getAll('updateMask.fieldPaths');
      const incomingFields = body?.fields || {};
      let nextFields: Record<string, any>;

      if (maskPaths.length > 0) {
        nextFields = existing ? JSON.parse(JSON.stringify(existing.fields)) : {};
        for (const p of maskPaths) {
          if (Object.prototype.hasOwnProperty.call(incomingFields, p)) {
            nextFields[p] = incomingFields[p];
          } else {
            delete nextFields[p];
          }
        }
      } else {
        nextFields = JSON.parse(JSON.stringify(incomingFields));
      }

      clockCounter += 1;
      const nextUpdateTime = `2026-12-01T12:00:${String(clockCounter).padStart(2, '0')}.000Z`;
      docs.set(decodedPath, { fields: nextFields, updateTime: nextUpdateTime });

      return new Response(
        JSON.stringify({
          name: `projects/${EXPECTED_PROJECT}/databases/${EXPECTED_DATABASE}/documents/${decodedPath}`,
          fields: nextFields,
          updateTime: nextUpdateTime
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response('Method not allowed', { status: 405 });
  }) as unknown as typeof fetch;

  return { docs, requests, fetchImpl };
}

describe('Task 8C: CLI Target Validation & Safety Rails (All 3 Scripts)', () => {
  it('defaults all three scripts to La3ib project and named Firestore database and rejects (default)', () => {
    const u = parseUsernameArgs([], {});
    expect(u.projectId).toBe(EXPECTED_PROJECT);
    expect(u.databaseId).toBe(EXPECTED_DATABASE);
    expect(u.execute).toBe(false);

    const m = parseModerationArgs([], {});
    expect(m.projectId).toBe(EXPECTED_PROJECT);
    expect(m.databaseId).toBe(EXPECTED_DATABASE);
    expect(m.execute).toBe(false);

    const p = parsePrivacyArgs([], {});
    expect(p.projectId).toBe(EXPECTED_PROJECT);
    expect(p.databaseId).toBe(EXPECTED_DATABASE);
    expect(p.execute).toBe(false);
    expect(p.limit).toBeNull();

    // All three refuse `(default)` unless explicitly allowed
    expect(() => parseUsernameArgs(['--database', '(default)'], {})).toThrow(/Refusing to target "\(default\)"/i);
    expect(() => parseModerationArgs(['--database', '(default)'], {})).toThrow(/Refusing to target "\(default\)"/i);
    expect(() => parsePrivacyArgs(['--database', '(default)'], {})).toThrow(/Refusing to target "\(default\)"/i);

    // Explicit opt-in works if ever needed in a non-prod test DB
    expect(parseUsernameArgs(['--database', '(default)', '--allow-default-database'], {}).databaseId).toBe('(default)');
  });

  it('rejects contradictory flags, unknown flags, and malformed --limit values', () => {
    expect(() => parseUsernameArgs(['--dry-run', '--execute'], {})).toThrow(/Cannot combine/i);
    expect(() => parseUsernameArgs(['--exec'], {})).toThrow(/Unknown or incomplete argument/i);

    expect(() => parseModerationArgs(['--dry-run', '--execute'], {})).toThrow(/Cannot combine/i);
    expect(() => parseModerationArgs(['--typo-flag'], {})).toThrow(/Unknown or incomplete argument/i);

    expect(() => parsePrivacyArgs(['--dry-run', '--execute'], {})).toThrow(/Cannot combine/i);
    expect(() => parsePrivacyArgs(['--scrub-public'], {})).toThrow(/cannot be used without --execute/i);
    expect(() => parsePrivacyArgs(['--audit-public-only', '--execute'], {})).toThrow(/cannot be combined with --execute/i);
    expect(() => parsePrivacyArgs(['--limit', '0'], {})).toThrow(/Invalid --limit/i);
    expect(() => parsePrivacyArgs(['--limit', 'abc'], {})).toThrow(/Invalid --limit/i);
  });
});

describe('Task 8C: migrate-usernames.ts', () => {
  const NOW = '2026-12-01T10:00:00.000Z';

  it('builds strictly firestore.rules-compliant reservation payloads (no migratedBy, string timestamps, normalized included)', () => {
    const fields = buildUsernameReservationFields(
      {
        uid: 'user_123',
        username: 'Khalid_KW',
        normalized: 'khalid_kw',
        createdAt: '2026-11-01T09:00:00.000Z'
      },
      NOW
    );

    expect(Object.keys(fields).sort()).toEqual(['createdAt', 'normalized', 'uid', 'updatedAt', 'username']);
    expect(fields.uid).toEqual({ stringValue: 'user_123' });
    expect(fields.username).toEqual({ stringValue: 'Khalid_KW' });
    expect(fields.normalized).toEqual({ stringValue: 'khalid_kw' });
    expect(fields.createdAt).toEqual({ stringValue: '2026-11-01T09:00:00.000Z' });
    expect(fields.updatedAt).toEqual({ stringValue: NOW });
    expect((fields as any).migratedBy).toBeUndefined();
  });

  it('dry-run performs zero writes; execute backfills uncontested reservations with exists=false; repeat execution is idempotent', async () => {
    const mock = createMockFirestoreRest({
      initialDocs: {
        'users/u1': {
          fields: {
            username: { stringValue: '@Faisal_KW' },
            createdAt: { stringValue: '2026-10-15T08:00:00.000Z' }
          },
          updateTime: '2026-11-01T00:00:00.000Z'
        },
        'users/u2': {
          fields: {
            username: { stringValue: 'Existing_User' },
            createdAt: { stringValue: '2026-10-10T08:00:00.000Z' }
          },
          updateTime: '2026-11-01T00:00:00.000Z'
        },
        'users/u3': {
          fields: { username: { stringValue: 'DupName' } },
          updateTime: '2026-11-01T00:00:00.000Z'
        },
        'users/u4': {
          fields: { username: { stringValue: 'dupname' } },
          updateTime: '2026-11-01T00:00:00.000Z'
        },
        'usernames/existing_user': {
          fields: {
            uid: { stringValue: 'u2' },
            username: { stringValue: 'Existing_User' },
            normalized: { stringValue: 'existing_user' },
            createdAt: { stringValue: '2026-10-10T08:00:00.000Z' },
            updatedAt: { stringValue: '2026-10-10T08:00:00.000Z' }
          },
          updateTime: '2026-11-01T00:00:00.000Z'
        }
      }
    });

    const env = { FIREBASE_ADMIN_ID_TOKEN: makeUnsignedJwt({ user_id: 'admin-1' }) };
    const noop = () => {};

    // 1. Dry-run performs ZERO PATCH writes
    const dryResult = await runUsernameMigration(parseUsernameArgs(['--dry-run'], env), {
      env,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });
    expect(dryResult.mode).toBe('dry-run');
    expect(dryResult.plan.actions).toHaveLength(1);
    expect(dryResult.plan.conflicts.some((c) => c.type === 'duplicate_across_users')).toBe(true);
    expect(mock.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
    expect(mock.docs.has('usernames/faisal_kw')).toBe(false);

    // 2. Execute creates ONLY the uncontested reservation with currentDocument.exists=false
    const execResult = await runUsernameMigration(parseUsernameArgs(['--execute'], env), {
      env,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });
    expect(execResult.createdCount).toBe(1);
    expect(execResult.failedCount).toBe(0);

    const patchReqs = mock.requests.filter((r) => r.method === 'PATCH');
    expect(patchReqs).toHaveLength(1);
    expect(patchReqs[0].url).toContain('currentDocument.exists=false');
    expect(mock.docs.get('usernames/faisal_kw')?.fields).toEqual({
      uid: { stringValue: 'u1' },
      username: { stringValue: 'Faisal_KW' },
      normalized: { stringValue: 'faisal_kw' },
      createdAt: { stringValue: '2026-10-15T08:00:00.000Z' },
      updatedAt: { stringValue: NOW }
    });
    // Duplicates were NEVER written or auto-renamed
    expect(mock.docs.has('usernames/dupname')).toBe(false);

    // 3. Repeat execution is a 0-write no-op
    mock.requests.length = 0;
    const repeatResult = await runUsernameMigration(parseUsernameArgs(['--execute'], env), {
      env,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });
    expect(repeatResult.createdCount).toBe(0);
    expect(repeatResult.plan.alreadyConsistentCount).toBe(2);
    expect(mock.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
  });

  it('handles concurrent 409/412 creation without failing and flags legacy reservation schema warnings', async () => {
    const mock = createMockFirestoreRest({
      initialDocs: {
        'users/u1': {
          fields: { username: { stringValue: 'RacePlayer' } },
          updateTime: '2026-11-01T00:00:00.000Z'
        },
        'users/u2': {
          fields: { username: { stringValue: 'OldSchema' } },
          updateTime: '2026-11-01T00:00:00.000Z'
        },
        'usernames/oldschema': {
          fields: {
            uid: { stringValue: 'u2' },
            username: { stringValue: 'oldschema' },
            updatedAt: { timestampValue: '2026-11-01T00:00:00.000Z' },
            migratedBy: { stringValue: 'legacy-script' }
          },
          updateTime: '2026-11-01T00:00:00.000Z'
        }
      },
      onPatchHook: (docPath) => {
        if (docPath === 'usernames/raceplayer') {
          return new Response(JSON.stringify({ error: { status: 'ALREADY_EXISTS' } }), { status: 409 });
        }
        return null;
      }
    });

    const env = { FIREBASE_ADMIN_ID_TOKEN: makeUnsignedJwt({ user_id: 'admin-1' }) };
    const noop = () => {};
    const result = await runUsernameMigration(parseUsernameArgs(['--execute'], env), {
      env,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });

    expect(result.createdCount).toBe(0);
    expect(result.skippedConcurrent).toBe(1);
    expect(result.failedCount).toBe(0);
    expect(result.legacyReservationSchemaWarnings).toHaveLength(1);
    expect(result.legacyReservationSchemaWarnings[0].normalized).toBe('oldschema');
  });
});

describe('Task 8C: migrate-user-moderation.ts', () => {
  const NOW = '2026-12-01T10:00:00.000Z';

  it('auto-decodes actorUid from FIREBASE_ADMIN_ID_TOKEN and rejects mismatched explicit ADMIN_UID', async () => {
    const token = makeUnsignedJwt({ user_id: 'admin-uid-99', email_verified: true });
    expect(decodeFirebaseIdTokenUid(token)).toBe('admin-uid-99');

    const resolved = await resolveModerationAuthAndActor(parseModerationArgs([], {}), {
      FIREBASE_ADMIN_ID_TOKEN: token
    });
    expect(resolved.authMode).toBe('firebase_admin_id_token');
    expect(resolved.actorUid).toBe('admin-uid-99');

    // Explicit mismatch must fail fast before writing
    await expect(
      resolveModerationAuthAndActor(parseModerationArgs(['--actor-uid', 'wrong-uid'], {}), {
        FIREBASE_ADMIN_ID_TOKEN: token
      })
    ).rejects.toThrow(/does not match FIREBASE_ADMIN_ID_TOKEN UID/i);

    await expect(
      resolveModerationAuthAndActor(parseModerationArgs([], { ADMIN_UID: 'other-admin' }), {
        FIREBASE_ADMIN_ID_TOKEN: token
      })
    ).rejects.toThrow(/does not match FIREBASE_ADMIN_ID_TOKEN UID/i);
  });

  it('preserves existing Timestamp fields on backfill via updateMask, skips PII-blocked scrubs safely, and is idempotent on rerun', async () => {
    const longReason = 'R'.repeat(1200);
    const mock = createMockFirestoreRest({
      initialDocs: {
        // 1. Legacy banned user WITHOUT public PII -> create + scrub all legacy moderation fields
        'users/u-clean-ban': {
          fields: {
            isBanned: { booleanValue: true },
            banReason: { stringValue: longReason },
            bannedBy: { stringValue: 'old-admin' },
            bannedAt: { stringValue: '2026-11-01T00:00:00.000Z' },
            banExpiresAt: { stringValue: '2026-12-20T00:00:00.000Z' },
            canOrganize: { booleanValue: false }
          },
          updateTime: '2026-11-20T00:00:00.000Z'
        },
        // 2. Legacy banned user WITH public email -> create moderation doc succeeds, scrub safely skipped under admin ID token
        'users/u-has-email': {
          fields: {
            email: { stringValue: 'legacy@example.com' },
            isBanned: { booleanValue: true },
            banReason: { stringValue: 'Spam' },
            bannedBy: { stringValue: 'old-admin' }
          },
          updateTime: '2026-11-20T00:00:00.000Z'
        },
        // 3. Existing moderation doc missing banExpiresAtTs, while ALSO having hostingRestrictionExpiresAtTs Timestamp
        'users/u-backfill': {
          fields: {
            isBanned: { booleanValue: true },
            banExpiresAt: { stringValue: '2026-12-25T00:00:00.000Z' }
          },
          updateTime: '2026-11-20T00:00:00.000Z'
        },
        'userModeration/u-backfill': {
          fields: {
            userId: { stringValue: 'u-backfill' },
            isBanned: { booleanValue: true },
            canOrganize: { booleanValue: false },
            banExpiresAt: { stringValue: '2026-12-25T00:00:00.000Z' },
            hostingRestrictionExpiresAtTs: { timestampValue: '2027-01-01T00:00:00.000Z' },
            updatedAt: { stringValue: '2026-11-10T00:00:00.000Z' },
            updatedBy: { stringValue: 'prior-admin' }
          },
          updateTime: '2026-11-10T00:00:00.000Z'
        }
      }
    });

    const env = { FIREBASE_ADMIN_ID_TOKEN: makeUnsignedJwt({ user_id: 'admin-khalid' }) };
    const noop = () => {};

    // 1. Dry-run performs ZERO writes and reports legacy PII scrub warning
    const dryRes = await runModerationMigration(
      parseModerationArgs(['--dry-run', '--clean-public-reasons'], env),
      { env, fetchImpl: mock.fetchImpl, nowIso: NOW, log: noop, warn: noop, error: noop }
    );
    expect(dryRes.mode).toBe('dry-run');
    expect(dryRes.actorUid).toBe('admin-khalid');
    expect(dryRes.scrubBlockedByLegacyPiiCount).toBe(1);
    expect(mock.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);

    // 2. Execute
    const execRes = await runModerationMigration(
      parseModerationArgs(['--execute', '--clean-public-reasons'], env),
      { env, fetchImpl: mock.fetchImpl, nowIso: NOW, log: noop, warn: noop, error: noop }
    );
    expect(execRes.createdCount).toBe(2);
    expect(execRes.backfilledCount).toBe(1);
    expect(execRes.scrubbedCount).toBe(2); // u-clean-ban and u-backfill (neither has email/phone)
    expect(execRes.scrubBlockedByLegacyPiiCount).toBe(1); // u-has-email skipped cleanly
    expect(execRes.failedCount).toBe(0);

    // Verify created doc has auto-decoded updatedBy, clamped banReason <= 1000, and Timestamp banExpiresAtTs
    const cleanMod = mock.docs.get('userModeration/u-clean-ban')!.fields;
    expect(cleanMod.updatedBy).toEqual({ stringValue: 'admin-khalid' });
    expect(cleanMod.banReason.stringValue.length).toBe(1000);
    expect(cleanMod.banExpiresAtTs).toEqual({ timestampValue: '2026-12-20T00:00:00.000Z' });

    // Verify ALL prohibited legacy moderation fields were scrubbed from u-clean-ban
    const cleanPublic = mock.docs.get('users/u-clean-ban')!.fields;
    expect(cleanPublic.banReason).toBeUndefined();
    expect(cleanPublic.bannedBy).toBeUndefined();
    expect(cleanPublic.bannedAt).toBeUndefined();
    expect(cleanPublic.banExpiresAt).toBeUndefined();

    // Verify backfill patched ONLY banExpiresAtTs/updatedAt/updatedBy and preserved hostingRestrictionExpiresAtTs Timestamp!
    const backfillMod = mock.docs.get('userModeration/u-backfill')!.fields;
    expect(backfillMod.banExpiresAtTs).toEqual({ timestampValue: '2026-12-25T00:00:00.000Z' });
    expect(backfillMod.hostingRestrictionExpiresAtTs).toEqual({ timestampValue: '2027-01-01T00:00:00.000Z' });
    expect(backfillMod.updatedBy).toEqual({ stringValue: 'admin-khalid' });

    // 3. Repeat execution makes ZERO writes (u-has-email still skipped due to legacy PII, no failures)
    mock.requests.length = 0;
    const repeatRes = await runModerationMigration(
      parseModerationArgs(['--execute', '--clean-public-reasons'], env),
      { env, fetchImpl: mock.fetchImpl, nowIso: NOW, log: noop, warn: noop, error: noop }
    );
    expect(repeatRes.createdCount).toBe(0);
    expect(repeatRes.backfilledCount).toBe(0);
    expect(repeatRes.scrubbedCount).toBe(0);
    expect(repeatRes.scrubBlockedByLegacyPiiCount).toBe(1);
    expect(mock.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
  });

  it('encodes Date values as Firestore timestampValue', () => {
    expect(encodeModerationValue(new Date('2026-12-31T00:00:00.000Z'))).toEqual({
      timestampValue: '2026-12-31T00:00:00.000Z'
    });
  });
});

describe('Task 8C: migrate-user-privacy.ts & userPrivacyMigration.ts', () => {
  const NOW = '2026-12-01T10:00:00.000Z';

  it('rejects FIREBASE_ADMIN_ID_TOKEN for full dry-run/execute while permitting read-only --audit-public-only', async () => {
    const adminEnv = { FIREBASE_ADMIN_ID_TOKEN: makeUnsignedJwt({ user_id: 'admin-1' }) };

    await expect(resolvePrivacyAuth(parsePrivacyArgs(['--dry-run'], adminEnv), adminEnv)).rejects.toThrow(
      /cannot execute SEC-14 privacy migration/i
    );
    await expect(resolvePrivacyAuth(parsePrivacyArgs(['--execute'], adminEnv), adminEnv)).rejects.toThrow(
      /cannot execute SEC-14 privacy migration/i
    );

    const auditAuth = await resolvePrivacyAuth(
      parsePrivacyArgs(['--dry-run', '--audit-public-only'], adminEnv),
      adminEnv
    );
    expect(auditAuth.authMode).toBe('firebase_admin_id_token');

    // Accepts both GOOGLE_OAUTH_ACCESS_TOKEN and GOOGLE_ACCESS_TOKEN
    const oauth1 = await resolvePrivacyAuth(parsePrivacyArgs(['--dry-run'], {}), {
      GOOGLE_OAUTH_ACCESS_TOKEN: 'ya29.oauth'
    });
    expect(oauth1.authMode).toBe('google_oauth');

    const oauth2 = await resolvePrivacyAuth(parsePrivacyArgs(['--dry-run'], {}), {
      GOOGLE_ACCESS_TOKEN: 'ya29.legacy'
    });
    expect(oauth2.authMode).toBe('google_oauth');
  });

  it('encodes Date timestamps properly in moderation backfill and enforces Firestore rules field bounds', () => {
    const step = planSingleUserPrivacyMigration(
      {
        uid: 'u-bounds',
        publicDoc: {
          email: `${'a'.repeat(170)}@example.com`,
          phone: '+965' + '1'.repeat(40),
          bio: 'B'.repeat(350),
          favoriteSports: Array.from({ length: 12 }, (_, i) => `Sport${i}`),
          isBanned: true,
          banExpiresAt: '2026-12-20T12:00:00.000Z',
          hostingRestrictionExpiresAt: '2026-12-22T12:00:00.000Z',
          privacy: { showAge: true, showPhone: false, allowDirectInvites: true, isPrivateProfile: false }
        }
      },
      NOW,
      'ops-admin'
    );

    expect(step.privateAccountMerge?.email.length).toBe(160);
    expect(step.privateAccountMerge?.phone.length).toBe(30);
    expect(step.profileDetailsMerge?.bio.length).toBe(300);
    expect(step.profileDetailsMerge?.favoriteSports).toHaveLength(10);
    expect(step.anomalies.length).toBeGreaterThanOrEqual(4);
    expect(step.moderationBackfill?.banExpiresAtTs).toBeInstanceOf(Date);
    expect(step.moderationBackfill?.hostingRestrictionExpiresAtTs).toBeInstanceOf(Date);
    expect(step.moderationBackfill?.updatedBy).toBe('ops-admin');

    const encoded = encodePrivacyFirestoreFields(step.moderationBackfill!);
    expect(encoded.banExpiresAtTs).toEqual({ timestampValue: '2026-12-20T12:00:00.000Z' });
    expect(encoded.hostingRestrictionExpiresAtTs).toEqual({ timestampValue: '2026-12-22T12:00:00.000Z' });
  });

  it('paginates across multiple nextPageToken pages, runs Phase 1 & Phase 2 safely, verifies destinations, and is idempotent', async () => {
    const mock = createMockFirestoreRest({
      pageSizeOverride: 2, // Force 3 pages for 5 users!
      initialDocs: {
        'users/u1': {
          fields: {
            email: { stringValue: 'u1@example.com' },
            phone: { stringValue: '+96550000001' },
            age: { integerValue: '25' },
            isBanned: { booleanValue: true },
            banExpiresAt: { stringValue: '2026-12-30T00:00:00.000Z' },
            privacy: {
              mapValue: {
                fields: {
                  showAge: { booleanValue: false },
                  showPhone: { booleanValue: true },
                  allowDirectInvites: { booleanValue: true },
                  isPrivateProfile: { booleanValue: true }
                }
              }
            },
            bio: { stringValue: 'Private athlete bio' }
          },
          updateTime: '2026-11-25T00:00:00.000Z'
        },
        'users/u2': {
          fields: { email: { stringValue: 'u2@example.com' } },
          updateTime: '2026-11-25T00:00:00.000Z'
        },
        'users/u3': {
          fields: { email: { stringValue: 'u3@example.com' } },
          updateTime: '2026-11-25T00:00:00.000Z'
        },
        'users/u4': {
          fields: { email: { stringValue: 'u4@example.com' } },
          updateTime: '2026-11-25T00:00:00.000Z'
        },
        'users/u5': {
          fields: {
            name: { stringValue: 'Already Clean' },
            privacy: {
              mapValue: {
                fields: {
                  showAge: { booleanValue: true },
                  allowDirectInvites: { booleanValue: true },
                  isPrivateProfile: { booleanValue: false }
                }
              }
            }
          },
          updateTime: '2026-11-25T00:00:00.000Z'
        },
        'users/u5/private/account': {
          fields: {
            uid: { stringValue: 'u5' },
            email: { stringValue: 'u5@example.com' },
            privacy: {
              mapValue: {
                fields: {
                  showAge: { booleanValue: true },
                  showPhone: { booleanValue: false },
                  allowDirectInvites: { booleanValue: true },
                  isPrivateProfile: { booleanValue: false }
                }
              }
            },
            createdAt: { stringValue: '2026-10-01T00:00:00.000Z' },
            updatedAt: { stringValue: '2026-10-01T00:00:00.000Z' }
          },
          updateTime: '2026-11-25T00:00:00.000Z'
        }
      }
    });

    const oauthEnv = { GOOGLE_OAUTH_ACCESS_TOKEN: 'ya29.test-oauth' };
    const noop = () => {};

    // 1. Dry-run scans ALL 5 users across 3 pages with ZERO writes
    const dryRes = await runPrivacyMigration(parsePrivacyArgs(['--dry-run'], oauthEnv), {
      env: oauthEnv,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });
    expect(dryRes.pagesFetched).toBe(3);
    expect(dryRes.truncatedByLimit).toBe(false);
    expect(dryRes.plan.totalUsersScanned).toBe(5);
    expect(dryRes.plan.usersAlreadyClean).toBe(1);
    expect(dryRes.plan.usersNeedingMigration).toBe(4);
    expect(mock.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);

    // 2. --limit 3 explicitly marks truncatedByLimit = true
    const limitedRes = await runPrivacyMigration(parsePrivacyArgs(['--dry-run', '--limit', '3'], oauthEnv), {
      env: oauthEnv,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });
    expect(limitedRes.plan.totalUsersScanned).toBe(3);
    expect(limitedRes.truncatedByLimit).toBe(true);

    // 3. Phase 1 (--execute without --scrub-public) writes protected docs and leaves /users untouched
    const phase1Res = await runPrivacyMigration(parsePrivacyArgs(['--execute'], oauthEnv), {
      env: oauthEnv,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });
    expect(phase1Res.mode).toBe('execute-phase1');
    expect(phase1Res.privateAccountWritten).toBe(4);
    expect(phase1Res.profileDetailsWritten).toBe(1);
    expect(phase1Res.moderationBackfilled).toBe(1);
    expect(phase1Res.publicScrubbed).toBe(0);
    expect(phase1Res.usersModified).toBe(4);
    expect(phase1Res.failedCount).toBe(0);
    // Verify u1 moderation backfill encoded banExpiresAtTs as real Firestore Timestamp
    expect(mock.docs.get('userModeration/u1')?.fields.banExpiresAtTs).toEqual({
      timestampValue: '2026-12-30T00:00:00.000Z'
    });
    // Public /users/u1 still untouched after Phase 1
    expect(mock.docs.get('users/u1')?.fields.email).toEqual({ stringValue: 'u1@example.com' });

    // Re-running Phase 1 again performs ZERO writes and reports usersModified = 0 (not falsely 4!)
    mock.requests.length = 0;
    const phase1Repeat = await runPrivacyMigration(parsePrivacyArgs(['--execute'], oauthEnv), {
      env: oauthEnv,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });
    expect(phase1Repeat.usersModified).toBe(0);
    expect(phase1Repeat.usersNoOpInPhase1).toBe(4);
    expect(mock.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);

    // 4. Phase 2 (--execute --scrub-public) scrubs public PII after verifying destination docs
    const phase2Res = await runPrivacyMigration(parsePrivacyArgs(['--execute', '--scrub-public'], oauthEnv), {
      env: oauthEnv,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });
    expect(phase2Res.mode).toBe('execute-phase2');
    expect(phase2Res.publicScrubbed).toBe(4);
    expect(phase2Res.failedCount).toBe(0);
    const scrubbedU1 = mock.docs.get('users/u1')!.fields;
    expect(scrubbedU1.email).toBeUndefined();
    expect(scrubbedU1.phone).toBeUndefined();
    expect(scrubbedU1.age).toBeUndefined();
    expect(scrubbedU1.bio).toBeUndefined();
    expect(scrubbedU1.isBanned).toBeUndefined();
    expect(scrubbedU1.privacy.mapValue.fields.showPhone).toBeUndefined();

    // 5. Repeat execution after Phase 2 is a 0-write no-op across all 5 users
    mock.requests.length = 0;
    const phase2Repeat = await runPrivacyMigration(parsePrivacyArgs(['--execute', '--scrub-public'], oauthEnv), {
      env: oauthEnv,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });
    expect(phase2Repeat.plan.usersAlreadyClean).toBe(5);
    expect(phase2Repeat.usersModified).toBe(0);
    expect(mock.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
  });

  it('refuses Phase 2 public scrub when Phase 1 protected write fails, and supports Starter Tier --audit-public-only', async () => {
    const mock = createMockFirestoreRest({
      initialDocs: {
        'users/u-fail': {
          fields: { email: { stringValue: 'fail@example.com' } },
          updateTime: '2026-11-25T00:00:00.000Z'
        }
      },
      onPatchHook: (docPath) => {
        if (docPath === 'users/u-fail/private/account') {
          return new Response('Simulated 500 error', { status: 500 });
        }
        return null;
      }
    });

    const oauthEnv = { GOOGLE_OAUTH_ACCESS_TOKEN: 'ya29.test' };
    const noop = () => {};

    // Phase 1 failure MUST abort Phase 2 scrub so email is NEVER deleted without backup
    const failRes = await runPrivacyMigration(parsePrivacyArgs(['--execute', '--scrub-public'], oauthEnv), {
      env: oauthEnv,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });
    expect(failRes.publicScrubbed).toBe(0);
    expect(failRes.failedCount).toBe(2); // private_account failure + verify_destinations abort
    expect(mock.docs.get('users/u-fail')?.fields.email).toEqual({ stringValue: 'fail@example.com' });

    // Starter Tier --audit-public-only with FIREBASE_ADMIN_ID_TOKEN never fetches /private/account and does 0 writes
    mock.requests.length = 0;
    const adminEnv = { FIREBASE_ADMIN_ID_TOKEN: makeUnsignedJwt({ user_id: 'admin-1' }) };
    const auditRes = await runPrivacyMigration(parsePrivacyArgs(['--dry-run', '--audit-public-only'], adminEnv), {
      env: adminEnv,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });
    expect(auditRes.mode).toBe('dry-run-public-audit');
    expect(auditRes.plan.publicScrubs).toBe(1);
    expect(mock.requests.some((r) => r.url.includes('/private/account'))).toBe(false);
    expect(mock.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
  });
});

describe('Task 8E: Regression Tests for Migration Readiness Issues #1–#4', () => {
  const NOW = '2026-12-01T12:00:00.000Z';
  const noop = () => {};

  it('Issue #1: enforces currentDocument.exists=false on absent Phase 1 docs and currentDocument.updateTime on existing Phase 1 docs, deferring Phase 2 scrub on concurrent edits', async () => {
    // Case A: Existing /private/account and /profileDetails/details are modified concurrently between scan and Phase 1 PATCH
    let privatePatchSeen = false;
    let detailsPatchSeen = false;
    const mock = createMockFirestoreRest({
      initialDocs: {
        // u-existing-race: has existing /private/account (missing phone) and existing /profileDetails/details (missing bio)
        'users/u-existing-race': {
          fields: {
            phone: { stringValue: '+96550009999' },
            bio: { stringValue: 'Legacy public bio' },
            privacy: {
              mapValue: {
                fields: {
                  showAge: { booleanValue: false },
                  showPhone: { booleanValue: false },
                  allowDirectInvites: { booleanValue: true },
                  isPrivateProfile: { booleanValue: true }
                }
              }
            }
          },
          updateTime: '2026-11-25T00:00:00.000Z'
        },
        'users/u-existing-race/private/account': {
          fields: {
            uid: { stringValue: 'u-existing-race' },
            email: { stringValue: 'existing@example.com' },
            privacy: {
              mapValue: {
                fields: {
                  showAge: { booleanValue: false },
                  showPhone: { booleanValue: false },
                  allowDirectInvites: { booleanValue: true },
                  isPrivateProfile: { booleanValue: true }
                }
              }
            },
            createdAt: { stringValue: '2026-10-01T00:00:00.000Z' },
            updatedAt: { stringValue: '2026-10-01T00:00:00.000Z' }
          },
          updateTime: '2026-11-25T01:00:00.000Z'
        },
        'users/u-existing-race/profileDetails/details': {
          fields: {
            uid: { stringValue: 'u-existing-race' },
            bio: { stringValue: '' },
            favoriteSports: { arrayValue: { values: [{ stringValue: 'Padel' }] } },
            skills: { mapValue: { fields: {} } },
            updatedAt: { stringValue: '2026-10-01T00:00:00.000Z' }
          },
          updateTime: '2026-11-25T02:00:00.000Z'
        },
        // u-absent-race: /private/account did NOT exist at scan, but user creates it concurrently before Phase 1 PATCH
        'users/u-absent-race': {
          fields: {
            email: { stringValue: 'absent@example.com' }
          },
          updateTime: '2026-11-25T00:00:00.000Z'
        }
      },
      onPatchHook: (docPath, url) => {
        if (docPath === 'users/u-existing-race/private/account') {
          privatePatchSeen = true;
          // MUST send optimistic concurrency updateTime precondition!
          expect(url.searchParams.get('currentDocument.updateTime')).toBe('2026-11-25T01:00:00.000Z');
          // Simulate user concurrently editing /private/account right before migration PATCH
          return new Response(JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } }), { status: 412 });
        }
        if (docPath === 'users/u-existing-race/profileDetails/details') {
          detailsPatchSeen = true;
          expect(url.searchParams.get('currentDocument.updateTime')).toBe('2026-11-25T02:00:00.000Z');
          return new Response(JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } }), { status: 412 });
        }
        if (docPath === 'users/u-absent-race/private/account') {
          // MUST send currentDocument.exists=false when absent at scan!
          expect(url.searchParams.get('currentDocument.exists')).toBe('false');
          return new Response(JSON.stringify({ error: { status: 'ALREADY_EXISTS' } }), { status: 409 });
        }
        return null;
      }
    });

    const oauthEnv = { GOOGLE_OAUTH_ACCESS_TOKEN: 'ya29.test' };
    const res = await runPrivacyMigration(parsePrivacyArgs(['--execute', '--scrub-public'], oauthEnv), {
      env: oauthEnv,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });

    expect(privatePatchSeen).toBe(true);
    expect(detailsPatchSeen).toBe(true);
    expect(res.privateAccountWritten).toBe(0);
    expect(res.privateAccountSkippedConcurrent).toBe(2);
    expect(res.profileDetailsWritten).toBe(0);
    expect(res.profileDetailsSkippedConcurrent).toBe(1);
    // Phase 2 scrub MUST be safely deferred on Phase 1 conflicts without hard failure or data loss
    expect(res.publicScrubbed).toBe(0);
    expect(res.publicScrubSkippedConcurrent).toBe(2);
    expect(res.failedCount).toBe(0);
    // Source fields MUST remain untouched on /users/{uid}
    expect(mock.docs.get('users/u-existing-race')?.fields.phone).toEqual({ stringValue: '+96550009999' });
    expect(mock.docs.get('users/u-existing-race')?.fields.bio).toEqual({ stringValue: 'Legacy public bio' });
    expect(mock.docs.get('users/u-absent-race')?.fields.email).toEqual({ stringValue: 'absent@example.com' });
  });

  it('Issue #2: Phase 2 always performs live GET + key-level verification before scrubbing and aborts if destination doc or migrated field is missing', async () => {
    // u-deleted-midrun: /private/account existed at scan with email, but disappears before Phase 2 live verification
    // u-missing-field: /private/account exists live, but is missing the migrated email field (e.g., cleared/incomplete)
    let uDeletedPrivateGetCount = 0;
    const mock = createMockFirestoreRest({
      initialDocs: {
        'users/u-deleted-midrun': {
          fields: {
            email: { stringValue: 'midrun@example.com' }
          },
          updateTime: '2026-11-25T00:00:00.000Z'
        },
        'users/u-deleted-midrun/private/account': {
          fields: {
            uid: { stringValue: 'u-deleted-midrun' },
            email: { stringValue: 'midrun@example.com' },
            privacy: {
              mapValue: {
                fields: {
                  showAge: { booleanValue: true },
                  showPhone: { booleanValue: false },
                  allowDirectInvites: { booleanValue: true },
                  isPrivateProfile: { booleanValue: false }
                }
              }
            },
            createdAt: { stringValue: '2026-10-01T00:00:00.000Z' },
            updatedAt: { stringValue: '2026-10-01T00:00:00.000Z' }
          },
          updateTime: '2026-11-25T00:00:00.000Z'
        },
        'users/u-missing-field': {
          fields: {
            email: { stringValue: 'missing-in-dest@example.com' }
          },
          updateTime: '2026-11-25T00:00:00.000Z'
        },
        'users/u-missing-field/private/account': {
          fields: {
            uid: { stringValue: 'u-missing-field' },
            email: { stringValue: 'missing-in-dest@example.com' },
            privacy: {
              mapValue: {
                fields: {
                  showAge: { booleanValue: true },
                  showPhone: { booleanValue: false },
                  allowDirectInvites: { booleanValue: true },
                  isPrivateProfile: { booleanValue: false }
                }
              }
            },
            createdAt: { stringValue: '2026-10-01T00:00:00.000Z' },
            updatedAt: { stringValue: '2026-10-01T00:00:00.000Z' }
          },
          updateTime: '2026-11-25T00:00:00.000Z'
        }
      },
      onGetHook: (docPath) => {
        if (docPath === 'users/u-deleted-midrun/private/account') {
          uDeletedPrivateGetCount += 1;
          // 1st GET = scan (succeeds from store); 2nd GET = live Phase 2 verification (404 deleted!)
          if (uDeletedPrivateGetCount >= 2) {
            return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
          }
        }
        if (docPath === 'users/u-missing-field/private/account') {
          // Simulate live doc returning without `email` on the 2nd GET (Phase 2 verification)
          const priorGets = mock.requests.filter(
            (r) => r.method === 'GET' && r.url.includes('u-missing-field/private/account')
          ).length;
          if (priorGets >= 2) {
            return new Response(
              JSON.stringify({
                name: `projects/${EXPECTED_PROJECT}/databases/${EXPECTED_DATABASE}/documents/${docPath}`,
                fields: {
                  uid: { stringValue: 'u-missing-field' },
                  privacy: {
                    mapValue: {
                      fields: {
                        showAge: { booleanValue: true },
                        showPhone: { booleanValue: false },
                        allowDirectInvites: { booleanValue: true },
                        isPrivateProfile: { booleanValue: false }
                      }
                    }
                  }
                },
                updateTime: '2026-11-25T05:00:00.000Z'
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
        }
        return null;
      }
    });

    const oauthEnv = { GOOGLE_OAUTH_ACCESS_TOKEN: 'ya29.test' };
    const res = await runPrivacyMigration(parsePrivacyArgs(['--execute', '--scrub-public'], oauthEnv), {
      env: oauthEnv,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });

    // Both scrubs MUST be aborted before deleting public email
    expect(uDeletedPrivateGetCount).toBe(2);
    expect(res.publicScrubbed).toBe(0);
    expect(res.failedCount).toBe(2);
    expect(res.failures.every((f) => f.step === 'verify_destinations')).toBe(true);
    expect(res.failures.find((f) => f.uid === 'u-deleted-midrun')?.error).toContain('/private/account (document missing)');
    expect(res.failures.find((f) => f.uid === 'u-missing-field')?.error).toContain('/private/account.email');
    expect(mock.docs.get('users/u-deleted-midrun')?.fields.email).toEqual({ stringValue: 'midrun@example.com' });
    expect(mock.docs.get('users/u-missing-field')?.fields.email).toEqual({ stringValue: 'missing-in-dest@example.com' });

    // Unit-check verifyLiveDestinationsBeforeScrub for malformed age (must NOT require malformed age in /private/account)
    const malformedStep = planSingleUserPrivacyMigration(
      {
        uid: 'u-bad-age',
        publicDoc: { age: 999 },
        privateAccountDoc: { uid: 'u-bad-age', privacy: { showAge: true, showPhone: false, allowDirectInvites: true, isPrivateProfile: false } }
      },
      NOW
    );
    expect(
      verifyLiveDestinationsBeforeScrub(
        malformedStep,
        { age: 999 },
        { requiresPrivateAccount: true, requiresProfileDetails: false, requiresModeration: false },
        {
          privateAccountDoc: { uid: 'u-bad-age', privacy: { showAge: true, showPhone: false, allowDirectInvites: true, isPrivateProfile: false } },
          profileDetailsDoc: null,
          moderationDoc: null
        }
      )
    ).toEqual([]);
  });

  it('Issue #3: aligns all 13 moderation restriction fields across planners, backfills hostingRestrictionExpiresAtTs via updateMask, and cleanly scrubs historical unbannedAt/unbannedBy', async () => {
    // 1. Parity check: hasLegacyModerationFlags === hasAnyLegacyModerationFields across all 13 restriction fields + historical unban fields
    const restrictionSamples: Array<Record<string, any>> = [
      { isBanned: true },
      { isSuspended: true },
      { canOrganize: false },
      { banReason: 'Abuse' },
      { bannedAt: '2026-10-01T00:00:00.000Z' },
      { banExpiresAt: '2026-12-31T00:00:00.000Z' },
      { banExpiresAtTs: '2026-12-31T00:00:00.000Z' },
      { bannedBy: 'admin-1' },
      { hostingRestrictionReason: 'No-show host' },
      { hostingRestrictedAt: '2026-10-01T00:00:00.000Z' },
      { hostingRestrictionExpiresAt: '2026-12-31T00:00:00.000Z' },
      { hostingRestrictionExpiresAtTs: '2026-12-31T00:00:00.000Z' },
      { hostingRestrictedBy: 'admin-1' }
    ];
    for (const sample of restrictionSamples) {
      expect(hasLegacyModerationFlags(sample)).toBe(true);
      expect(hasAnyLegacyModerationFields(sample)).toBe(true);
    }
    // Pure historical unban metadata without any active restriction returns false in both planners
    const historicalUnban = { isBanned: false, canOrganize: true, unbannedAt: '2026-10-01T00:00:00.000Z', unbannedBy: 'admin-1' };
    expect(hasLegacyModerationFlags(historicalUnban)).toBe(false);
    expect(hasAnyLegacyModerationFields(historicalUnban)).toBe(false);
    expect(LEGACY_MODERATION_PROHIBITED_FIELDS).toHaveLength(12);

    // 2. End-to-end moderation migration covering:
    // - u-unbanned-only: pure historical unbannedAt/unbannedBy, no /userModeration doc -> scrubbed cleanly without failing or creating dummy doc
    // - u-host-meta: legacy hostingRestrictionReason/At/ExpiresAt/By (without isBanned) -> creates /userModeration preserving all fields + Timestamp, then scrubs public fields
    // - u-host-ts-backfill: existing /userModeration missing hostingRestrictionExpiresAtTs while preserving existing banExpiresAtTs Timestamp
    const mock = createMockFirestoreRest({
      initialDocs: {
        'users/u-unbanned-only': {
          fields: {
            isBanned: { booleanValue: false },
            canOrganize: { booleanValue: true },
            unbannedAt: { stringValue: '2026-10-05T00:00:00.000Z' },
            unbannedBy: { stringValue: 'old-admin' }
          },
          updateTime: '2026-11-20T00:00:00.000Z'
        },
        'users/u-host-meta': {
          fields: {
            canOrganize: { booleanValue: false },
            hostingRestrictionReason: { stringValue: 'Repeated late cancellations' },
            hostingRestrictedAt: { stringValue: '2026-11-01T00:00:00.000Z' },
            hostingRestrictionExpiresAt: { stringValue: '2026-12-28T00:00:00.000Z' },
            hostingRestrictedBy: { stringValue: 'admin-prior' }
          },
          updateTime: '2026-11-20T00:00:00.000Z'
        },
        'users/u-host-ts-backfill': {
          fields: {
            canOrganize: { booleanValue: false },
            hostingRestrictionExpiresAt: { stringValue: '2026-12-29T00:00:00.000Z' }
          },
          updateTime: '2026-11-20T00:00:00.000Z'
        },
        'userModeration/u-host-ts-backfill': {
          fields: {
            userId: { stringValue: 'u-host-ts-backfill' },
            isBanned: { booleanValue: false },
            canOrganize: { booleanValue: false },
            banExpiresAtTs: { timestampValue: '2026-09-01T00:00:00.000Z' },
            hostingRestrictionExpiresAt: { stringValue: '2026-12-29T00:00:00.000Z' },
            updatedAt: { stringValue: '2026-11-10T00:00:00.000Z' },
            updatedBy: { stringValue: 'admin-prior' }
          },
          updateTime: '2026-11-10T00:00:00.000Z'
        }
      }
    });

    const env = { FIREBASE_ADMIN_ID_TOKEN: makeUnsignedJwt({ user_id: 'admin-khalid' }) };
    const execRes = await runModerationMigration(
      parseModerationArgs(['--execute', '--clean-public-reasons'], env),
      { env, fetchImpl: mock.fetchImpl, nowIso: NOW, log: noop, warn: noop, error: noop }
    );

    expect(execRes.failedCount).toBe(0);
    expect(execRes.createdCount).toBe(1); // u-host-meta
    expect(execRes.backfilledCount).toBe(1); // u-host-ts-backfill
    expect(execRes.scrubbedCount).toBe(3); // u-unbanned-only, u-host-meta, u-host-ts-backfill

    // u-unbanned-only: NO dummy /userModeration doc created; historical fields scrubbed from /users
    expect(mock.docs.has('userModeration/u-unbanned-only')).toBe(false);
    expect(mock.docs.get('users/u-unbanned-only')?.fields.unbannedAt).toBeUndefined();
    expect(mock.docs.get('users/u-unbanned-only')?.fields.unbannedBy).toBeUndefined();

    // u-host-meta: hosting restriction fields + Timestamp preserved in /userModeration and scrubbed from /users
    const hostMod = mock.docs.get('userModeration/u-host-meta')!.fields;
    expect(hostMod.canOrganize).toEqual({ booleanValue: false });
    expect(hostMod.hostingRestrictionReason).toEqual({ stringValue: 'Repeated late cancellations' });
    expect(hostMod.hostingRestrictedAt).toEqual({ stringValue: '2026-11-01T00:00:00.000Z' });
    expect(hostMod.hostingRestrictionExpiresAtTs).toEqual({ timestampValue: '2026-12-28T00:00:00.000Z' });
    expect(hostMod.hostingRestrictedBy).toEqual({ stringValue: 'admin-prior' });
    const hostPublic = mock.docs.get('users/u-host-meta')!.fields;
    expect(hostPublic.hostingRestrictionReason).toBeUndefined();
    expect(hostPublic.hostingRestrictedAt).toBeUndefined();
    expect(hostPublic.hostingRestrictionExpiresAt).toBeUndefined();
    expect(hostPublic.hostingRestrictedBy).toBeUndefined();

    // u-host-ts-backfill: ONLY hostingRestrictionExpiresAtTs/updatedAt/updatedBy patched; existing banExpiresAtTs preserved!
    const tsBackfillMod = mock.docs.get('userModeration/u-host-ts-backfill')!.fields;
    expect(tsBackfillMod.hostingRestrictionExpiresAtTs).toEqual({ timestampValue: '2026-12-29T00:00:00.000Z' });
    expect(tsBackfillMod.banExpiresAtTs).toEqual({ timestampValue: '2026-09-01T00:00:00.000Z' });

    // Confirm live /userModeration verification refuses scrub if doc disappeared between scan and scrub
    const deletedModMock = createMockFirestoreRest({
      initialDocs: {
        'users/u-vanished': {
          fields: {
            isBanned: { booleanValue: true },
            banReason: { stringValue: 'Serious violation' }
          },
          updateTime: '2026-11-20T00:00:00.000Z'
        },
        'userModeration/u-vanished': {
          fields: {
            userId: { stringValue: 'u-vanished' },
            isBanned: { booleanValue: true },
            canOrganize: { booleanValue: false },
            updatedAt: { stringValue: '2026-11-10T00:00:00.000Z' },
            updatedBy: { stringValue: 'admin-prior' }
          },
          updateTime: '2026-11-10T00:00:00.000Z'
        }
      },
      onGetHook: (docPath) => {
        if (docPath === 'userModeration/u-vanished') {
          return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
        }
        return null;
      }
    });
    const vanishedRes = await runModerationMigration(
      parseModerationArgs(['--execute', '--clean-public-reasons'], env),
      { env, fetchImpl: deletedModMock.fetchImpl, nowIso: NOW, log: noop, warn: noop, error: noop }
    );
    expect(vanishedRes.scrubbedCount).toBe(0);
    expect(vanishedRes.failedCount).toBe(1);
    expect(vanishedRes.failures[0].step).toBe('scrub_public_user');
    expect(deletedModMock.docs.get('users/u-vanished')?.fields.banReason).toEqual({ stringValue: 'Serious violation' });

    // Confirm planner also supports hosting-metadata-only docs without canOrganize=false (does not fabricate restriction, still creates doc so scrub is safe)
    const metaOnlyPlan = buildModerationMigrationPlan(
      [{ userId: 'u-meta-only', data: { hostingRestrictionReason: 'Old note', canOrganize: true } }],
      {},
      { actorUid: 'admin-khalid', nowIso: NOW }
    );
    expect(metaOnlyPlan.createsPlanned).toBe(1);
    expect(metaOnlyPlan.actions[0].moderationPayload?.canOrganize).toBe(true);
    expect(metaOnlyPlan.actions[0].moderationPayload?.hostingRestrictionReason).toBe('Old note');
  });

  it('Issue #4: --audit-public-only reports accurate zero-migration counts on clean DBs and clean docs omitting optional privacy do not trigger false-positive publicScrubs', async () => {
    const mock = createMockFirestoreRest({
      initialDocs: {
        // Clean user WITH explicit valid public privacy map
        'users/u-clean-with-privacy': {
          fields: {
            name: { stringValue: 'Clean With Privacy' },
            privacy: {
              mapValue: {
                fields: {
                  showAge: { booleanValue: true },
                  allowDirectInvites: { booleanValue: true },
                  isPrivateProfile: { booleanValue: false }
                }
              }
            }
          },
          updateTime: '2026-11-25T00:00:00.000Z'
        },
        // Clean user OMITTING optional privacy map (valid per firestore.rules:623)
        'users/u-clean-no-privacy': {
          fields: {
            name: { stringValue: 'Clean Without Privacy' }
          },
          updateTime: '2026-11-25T00:00:00.000Z'
        }
      }
    });

    const adminEnv = { FIREBASE_ADMIN_ID_TOKEN: makeUnsignedJwt({ user_id: 'admin-1' }) };
    const auditRes = await runPrivacyMigration(parsePrivacyArgs(['--dry-run', '--audit-public-only'], adminEnv), {
      env: adminEnv,
      fetchImpl: mock.fetchImpl,
      nowIso: NOW,
      log: noop,
      warn: noop,
      error: noop
    });

    expect(auditRes.mode).toBe('dry-run-public-audit');
    expect(auditRes.plan.totalUsersScanned).toBe(2);
    expect(auditRes.plan.usersNeedingMigration).toBe(0);
    expect(auditRes.plan.usersAlreadyClean).toBe(2);
    expect(auditRes.plan.publicScrubs).toBe(0);
    expect(auditRes.plan.profileDetailsWrites).toBe(0);
    expect(auditRes.plan.moderationBackfills).toBe(0);
    expect(auditRes.plan.privateAccountWrites).toBe(0);
    expect(mock.requests.some((r) => r.url.includes('/private/account'))).toBe(false);
    expect(mock.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);

    // Full planner check:
    // 1. Clean user omitting public privacy with default /private/account privacy => noOp: true (NO false-positive scrub!)
    const defaultPrivPlan = planUserPrivacyMigration(
      [
        {
          uid: 'u-default-priv',
          publicDoc: { name: 'Default Privacy Player' },
          privateAccountDoc: {
            uid: 'u-default-priv',
            email: 'default@example.com',
            privacy: { showAge: true, showPhone: false, allowDirectInvites: true, isPrivateProfile: false },
            createdAt: NOW,
            updatedAt: NOW
          }
        }
      ],
      NOW
    );
    expect(defaultPrivPlan.usersAlreadyClean).toBe(1);
    expect(defaultPrivPlan.publicScrubs).toBe(0);
    expect(defaultPrivPlan.steps[0].noOp).toBe(true);

    // 2. Clean user omitting public privacy WHILE /private/account has non-default isPrivateProfile=true => MUST sync public privacy!
    const nonDefaultPrivPlan = planUserPrivacyMigration(
      [
        {
          uid: 'u-private-sync',
          publicDoc: { name: 'Private Profile Player' },
          privateAccountDoc: {
            uid: 'u-private-sync',
            email: 'priv@example.com',
            privacy: { showAge: false, showPhone: false, allowDirectInvites: true, isPrivateProfile: true },
            createdAt: NOW,
            updatedAt: NOW
          },
          profileDetailsDoc: {
            uid: 'u-private-sync',
            bio: '',
            favoriteSports: [],
            skills: {},
            updatedAt: NOW
          }
        }
      ],
      NOW
    );
    expect(nonDefaultPrivPlan.publicScrubs).toBe(1);
    expect(nonDefaultPrivPlan.steps[0].publicPrivacyNormalized).toEqual({
      showAge: false,
      allowDirectInvites: true,
      isPrivateProfile: true
    });
  });
});
