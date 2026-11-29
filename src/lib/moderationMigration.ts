/**
 * Idempotent Migration Planner for SEC-01 (`/users/{uid}` -> `/userModeration/{uid}`)
 *
 * Pure, deterministic planning helpers so migration behavior is 100% unit-tested
 * and verifiable in dry-run mode before any production execution.
 *
 * Guarantees:
 * - Never defaults an existing banned, suspended, or hosting-restricted user to unrestricted.
 * - Preserves permanent bans, temporary ban expirations (both ISO and Firestore Timestamp),
 *   ban reasons, actors, and `canOrganize == false` hosting restrictions.
 * - Idempotent: running multiple times never overwrites newer authoritative moderation records
 *   and never drops an active restriction.
 */

import { parseModerationExpiryMs } from './userModeration';

export interface LegacyUserDocSnapshot {
  userId: string;
  data: Record<string, any>;
}

export interface ExistingModerationDocSnapshot {
  userId: string;
  data: Record<string, any> | null;
}

export interface ModerationMigrationAction {
  userId: string;
  action: 'create_moderation_doc' | 'backfill_moderation_doc' | 'skip_already_migrated' | 'skip_unrestricted';
  reason: string;
  moderationPayload?: Record<string, any>;
  publicProfileFieldsToScrub?: string[];
}

export interface ModerationMigrationPlan {
  totalUsersScanned: number;
  restrictedUsersFound: number;
  createsPlanned: number;
  backfillsPlanned: number;
  alreadyMigratedSkipped: number;
  unrestrictedSkipped: number;
  publicDocsWithPrivateReasonsToScrub: number;
  actions: ModerationMigrationAction[];
}

export function hasLegacyModerationFlags(userData: Record<string, any> | null | undefined): boolean {
  if (!userData || typeof userData !== 'object') return false;
  return (
    userData.isBanned === true ||
    userData.isSuspended === true ||
    userData.canOrganize === false ||
    Boolean(userData.banReason) ||
    Boolean(userData.bannedAt) ||
    Boolean(userData.banExpiresAt) ||
    Boolean(userData.bannedBy)
  );
}

export function buildModerationMigrationPlan(
  legacyUsers: LegacyUserDocSnapshot[],
  existingModerationByUserId: Record<string, Record<string, any> | null>,
  options: {
    actorUid: string;
    nowIso?: string;
    scrubPublicPrivateReasons?: boolean;
  }
): ModerationMigrationPlan {
  const nowIso = options.nowIso || new Date().toISOString();
  const actorUid = options.actorUid;
  const actions: ModerationMigrationAction[] = [];

  let restrictedUsersFound = 0;
  let createsPlanned = 0;
  let backfillsPlanned = 0;
  let alreadyMigratedSkipped = 0;
  let unrestrictedSkipped = 0;
  let publicDocsWithPrivateReasonsToScrub = 0;

  for (const entry of legacyUsers) {
    const { userId, data } = entry;
    const existingMod = existingModerationByUserId[userId] || null;

    const legacyIsBanned = data?.isBanned === true || data?.isSuspended === true;
    const legacyCanOrganize = data?.canOrganize !== false;
    const hasLegacyRestriction = legacyIsBanned || !legacyCanOrganize;

    const publicPrivateFields: string[] = [];
    if (options.scrubPublicPrivateReasons) {
      if ('banReason' in (data || {}) && data.banReason !== undefined) {
        publicPrivateFields.push('banReason');
      }
      if ('bannedBy' in (data || {}) && data.bannedBy !== undefined) {
        publicPrivateFields.push('bannedBy');
      }
    }

    if (publicPrivateFields.length > 0) {
      publicDocsWithPrivateReasonsToScrub += 1;
    }

    if (!hasLegacyModerationFlags(data)) {
      unrestrictedSkipped += 1;
      actions.push({
        userId,
        action: 'skip_unrestricted',
        reason: 'No legacy ban, suspension, or hosting restriction flags present.'
      });
      continue;
    }

    if (hasLegacyRestriction) {
      restrictedUsersFound += 1;
    }

    // Parse legacy ban expiration into ISO + Date (serialized as Firestore Timestamp)
    const parsedBanExpMs = legacyIsBanned
      ? parseModerationExpiryMs(data.banExpiresAtTs, data.banExpiresAt)
      : null;
    const validBanExpDate =
      parsedBanExpMs !== null && Number.isFinite(parsedBanExpMs) ? new Date(parsedBanExpMs) : null;
    const normalizedBanExpIso = validBanExpDate
      ? validBanExpDate.toISOString()
      : typeof data.banExpiresAt === 'string' && data.banExpiresAt.trim()
      ? data.banExpiresAt.trim()
      : null;

    if (!existingMod) {
      createsPlanned += 1;
      actions.push({
        userId,
        action: 'create_moderation_doc',
        reason: legacyIsBanned
          ? `Migrate legacy ${normalizedBanExpIso ? 'temporary' : 'permanent'} ban and organizer status.`
          : 'Migrate legacy hosting restriction (canOrganize=false).',
        moderationPayload: {
          userId,
          isBanned: legacyIsBanned,
          isSuspended: data.isSuspended === true || legacyIsBanned,
          banReason: typeof data.banReason === 'string' && data.banReason.trim() ? data.banReason.trim() : null,
          bannedAt: typeof data.bannedAt === 'string' ? data.bannedAt : legacyIsBanned ? nowIso : null,
          banExpiresAt: normalizedBanExpIso,
          banExpiresAtTs: validBanExpDate,
          bannedBy: typeof data.bannedBy === 'string' ? data.bannedBy : null,
          unbannedAt: typeof data.unbannedAt === 'string' ? data.unbannedAt : null,
          unbannedBy: typeof data.unbannedBy === 'string' ? data.unbannedBy : null,
          canOrganize: legacyIsBanned ? false : legacyCanOrganize,
          hostingRestrictionReason:
            !legacyCanOrganize && !legacyIsBanned
              ? 'Migrated legacy organizer restriction (canOrganize=false)'
              : null,
          hostingRestrictedAt: !legacyCanOrganize && !legacyIsBanned ? nowIso : null,
          hostingRestrictionExpiresAt: null,
          hostingRestrictionExpiresAtTs: null,
          hostingRestrictedBy: !legacyCanOrganize && !legacyIsBanned ? actorUid : null,
          updatedAt: nowIso,
          updatedBy: actorUid,
          migratedFromLegacyUserDoc: true
        },
        ...(publicPrivateFields.length > 0 ? { publicProfileFieldsToScrub: publicPrivateFields } : {})
      });
      continue;
    }

    // Existing /userModeration/{uid} already present: NEVER downgrade or overwrite newer admin decisions.
    // Only backfill missing banExpiresAtTs timestamp if legacy/existing doc has ISO expiry without Timestamp.
    const needsTimestampBackfill =
      existingMod.isBanned === true &&
      typeof existingMod.banExpiresAt === 'string' &&
      existingMod.banExpiresAt.trim().length > 0 &&
      !existingMod.banExpiresAtTs;

    if (needsTimestampBackfill) {
      const existingExpMs = parseModerationExpiryMs(null, existingMod.banExpiresAt);
      if (existingExpMs !== null && Number.isFinite(existingExpMs)) {
        backfillsPlanned += 1;
        actions.push({
          userId,
          action: 'backfill_moderation_doc',
          reason: 'Backfill missing Firestore Timestamp banExpiresAtTs on existing userModeration record.',
          moderationPayload: {
            ...existingMod,
            userId,
            banExpiresAtTs: new Date(existingExpMs),
            updatedAt: nowIso,
            updatedBy: actorUid
          },
          ...(publicPrivateFields.length > 0 ? { publicProfileFieldsToScrub: publicPrivateFields } : {})
        });
        continue;
      }
    }

    alreadyMigratedSkipped += 1;
    actions.push({
      userId,
      action: 'skip_already_migrated',
      reason: 'Authoritative userModeration record already exists and is preserved untouched.',
      ...(publicPrivateFields.length > 0 ? { publicProfileFieldsToScrub: publicPrivateFields } : {})
    });
  }

  return {
    totalUsersScanned: legacyUsers.length,
    restrictedUsersFound,
    createsPlanned,
    backfillsPlanned,
    alreadyMigratedSkipped,
    unrestrictedSkipped,
    publicDocsWithPrivateReasonsToScrub,
    actions
  };
}
