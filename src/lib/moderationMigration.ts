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

/**
 * Legacy moderation fields prohibited on public `/users/{uid}` by `firestore.rules`
 * (`hasProhibitedPublicUserFields`, excluding `email` & `phone` PII which belong to SEC-14).
 */
export const LEGACY_MODERATION_PROHIBITED_FIELDS = [
  'banReason',
  'bannedAt',
  'banExpiresAt',
  'banExpiresAtTs',
  'bannedBy',
  'unbannedAt',
  'unbannedBy',
  'hostingRestrictionReason',
  'hostingRestrictedAt',
  'hostingRestrictionExpiresAt',
  'hostingRestrictionExpiresAtTs',
  'hostingRestrictedBy'
] as const;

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
  /**
   * Exact subset of fields to PATCH via `updateMask.fieldPaths` during `backfill_moderation_doc`
   * so existing Firestore Timestamp fields are never re-encoded or overwritten.
   */
  backfillPatchFields?: {
    banExpiresAtTs?: Date;
    hostingRestrictionExpiresAtTs?: Date;
    updatedAt: string;
    updatedBy: string;
  };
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

/**
 * Canonical detector for all 13 legacy moderation restriction flags/metadata fields on `/users/{uid}`.
 * Intentionally excludes pure historical `unbannedAt`/`unbannedBy` so unrestricted previously-unbanned
 * users are not misclassified as currently restricted.
 */
export function hasLegacyModerationFlags(userData: Record<string, any> | null | undefined): boolean {
  if (!userData || typeof userData !== 'object') return false;
  return (
    userData.isBanned === true ||
    userData.isSuspended === true ||
    userData.canOrganize === false ||
    Boolean(userData.banReason) ||
    Boolean(userData.bannedAt) ||
    Boolean(userData.banExpiresAt) ||
    Boolean(userData.banExpiresAtTs) ||
    Boolean(userData.bannedBy) ||
    Boolean(userData.hostingRestrictionReason) ||
    Boolean(userData.hostingRestrictedAt) ||
    Boolean(userData.hostingRestrictionExpiresAt) ||
    Boolean(userData.hostingRestrictionExpiresAtTs) ||
    Boolean(userData.hostingRestrictedBy)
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
    const parsedBanExpMs =
      legacyIsBanned || data.banExpiresAt || data.banExpiresAtTs
        ? parseModerationExpiryMs(data.banExpiresAtTs, data.banExpiresAt)
        : null;
    const validBanExpDate =
      parsedBanExpMs !== null && Number.isFinite(parsedBanExpMs) ? new Date(parsedBanExpMs) : null;
    const normalizedBanExpIso = validBanExpDate
      ? validBanExpDate.toISOString()
      : typeof data.banExpiresAt === 'string' && data.banExpiresAt.trim()
        ? data.banExpiresAt.trim()
        : null;

    // Parse legacy hosting restriction expiration into ISO + Date (serialized as Firestore Timestamp)
    const parsedHostExpMs =
      !legacyCanOrganize || data.hostingRestrictionExpiresAt || data.hostingRestrictionExpiresAtTs
        ? parseModerationExpiryMs(data.hostingRestrictionExpiresAtTs, data.hostingRestrictionExpiresAt)
        : null;
    const validHostExpDate =
      parsedHostExpMs !== null && Number.isFinite(parsedHostExpMs) ? new Date(parsedHostExpMs) : null;
    const normalizedHostExpIso = validHostExpDate
      ? validHostExpDate.toISOString()
      : typeof data.hostingRestrictionExpiresAt === 'string' && data.hostingRestrictionExpiresAt.trim()
        ? data.hostingRestrictionExpiresAt.trim()
        : null;

    const rawBanReason =
      typeof data.banReason === 'string' && data.banReason.trim() ? data.banReason.trim().slice(0, 1000) : null;
    const rawHostReason =
      typeof data.hostingRestrictionReason === 'string' && data.hostingRestrictionReason.trim()
        ? data.hostingRestrictionReason.trim().slice(0, 1000)
        : null;
    const resolvedHostReason =
      rawHostReason ??
      (!legacyCanOrganize && !legacyIsBanned ? 'Migrated legacy organizer restriction (canOrganize=false)' : null);
    const resolvedHostRestrictedAt =
      typeof data.hostingRestrictedAt === 'string' && data.hostingRestrictedAt.trim()
        ? data.hostingRestrictedAt.trim()
        : !legacyCanOrganize && !legacyIsBanned
          ? nowIso
          : null;
    const resolvedHostRestrictedBy =
      typeof data.hostingRestrictedBy === 'string' && data.hostingRestrictedBy.trim()
        ? data.hostingRestrictedBy.trim()
        : !legacyCanOrganize && !legacyIsBanned
          ? actorUid
          : null;

    if (!existingMod) {
      createsPlanned += 1;
      actions.push({
        userId,
        action: 'create_moderation_doc',
        reason: legacyIsBanned
          ? `Migrate legacy ${normalizedBanExpIso ? 'temporary' : 'permanent'} ban and organizer status.`
          : !legacyCanOrganize
            ? 'Migrate legacy hosting restriction (canOrganize=false).'
            : 'Migrate legacy moderation metadata to authoritative userModeration record.',
        moderationPayload: {
          userId,
          isBanned: legacyIsBanned,
          isSuspended: data.isSuspended === true || legacyIsBanned,
          banReason: rawBanReason,
          bannedAt: typeof data.bannedAt === 'string' ? data.bannedAt : legacyIsBanned ? nowIso : null,
          banExpiresAt: normalizedBanExpIso,
          banExpiresAtTs: validBanExpDate,
          bannedBy: typeof data.bannedBy === 'string' ? data.bannedBy : null,
          unbannedAt: typeof data.unbannedAt === 'string' ? data.unbannedAt : null,
          unbannedBy: typeof data.unbannedBy === 'string' ? data.unbannedBy : null,
          canOrganize: legacyIsBanned ? false : legacyCanOrganize,
          hostingRestrictionReason: resolvedHostReason,
          hostingRestrictedAt: resolvedHostRestrictedAt,
          hostingRestrictionExpiresAt: normalizedHostExpIso,
          hostingRestrictionExpiresAtTs: validHostExpDate,
          hostingRestrictedBy: resolvedHostRestrictedBy,
          updatedAt: nowIso,
          updatedBy: actorUid,
          migratedFromLegacyUserDoc: true
        },
        ...(publicPrivateFields.length > 0 ? { publicProfileFieldsToScrub: publicPrivateFields } : {})
      });
      continue;
    }

    // Existing /userModeration/{uid} already present: NEVER downgrade or overwrite newer admin decisions.
    // Only backfill missing Firestore Timestamp fields (`banExpiresAtTs` and/or `hostingRestrictionExpiresAtTs`)
    // when an active restriction has an ISO expiry without the corresponding Timestamp field.
    const needsBanTsBackfill =
      existingMod.isBanned === true &&
      typeof existingMod.banExpiresAt === 'string' &&
      existingMod.banExpiresAt.trim().length > 0 &&
      !existingMod.banExpiresAtTs;

    const needsHostTsBackfill =
      existingMod.canOrganize === false &&
      typeof existingMod.hostingRestrictionExpiresAt === 'string' &&
      existingMod.hostingRestrictionExpiresAt.trim().length > 0 &&
      !existingMod.hostingRestrictionExpiresAtTs;

    const existingBanExpMs = needsBanTsBackfill ? parseModerationExpiryMs(null, existingMod.banExpiresAt) : null;
    const banBackfillDate =
      existingBanExpMs !== null && Number.isFinite(existingBanExpMs) ? new Date(existingBanExpMs) : null;

    const existingHostExpMs = needsHostTsBackfill
      ? parseModerationExpiryMs(null, existingMod.hostingRestrictionExpiresAt)
      : null;
    const hostBackfillDate =
      existingHostExpMs !== null && Number.isFinite(existingHostExpMs) ? new Date(existingHostExpMs) : null;

    if (banBackfillDate || hostBackfillDate) {
      const missingFields: string[] = [];
      const backfillPatchFields: NonNullable<ModerationMigrationAction['backfillPatchFields']> = {
        updatedAt: nowIso,
        updatedBy: actorUid
      };
      if (banBackfillDate) {
        missingFields.push('banExpiresAtTs');
        backfillPatchFields.banExpiresAtTs = banBackfillDate;
      }
      if (hostBackfillDate) {
        missingFields.push('hostingRestrictionExpiresAtTs');
        backfillPatchFields.hostingRestrictionExpiresAtTs = hostBackfillDate;
      }

      backfillsPlanned += 1;
      actions.push({
        userId,
        action: 'backfill_moderation_doc',
        reason: `Backfill missing Firestore Timestamp ${missingFields.join(' & ')} on existing userModeration record.`,
        moderationPayload: {
          ...existingMod,
          userId,
          ...(banBackfillDate ? { banExpiresAtTs: banBackfillDate } : {}),
          ...(hostBackfillDate ? { hostingRestrictionExpiresAtTs: hostBackfillDate } : {}),
          updatedAt: nowIso,
          updatedBy: actorUid
        },
        backfillPatchFields,
        ...(publicPrivateFields.length > 0 ? { publicProfileFieldsToScrub: publicPrivateFields } : {})
      });
      continue;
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
