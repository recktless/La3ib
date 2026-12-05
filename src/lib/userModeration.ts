/**
 * Authoritative Account Moderation Evaluation & Helpers (SEC-01)
 *
 * Centralizes ban, suspension, and hosting-restriction evaluation using trusted
 * authoritative timestamps (never raw device clocks for expiry bypasses).
 *
 * Dual-source design ensures zero enforcement gap before legacy user documents
 * are migrated into the dedicated protected `/userModeration/{userId}` collection:
 * - If `/userModeration/{userId}` exists, it is strictly authoritative.
 * - Otherwise, falls back to legacy fields on `/users/{userId}`.
 */

import type { UserModerationRecord, UserProfile } from '../types';
export type { UserModerationRecord };

export interface EffectiveModerationStatus {
  isBanned: boolean;
  isSuspended: boolean;
  isHostingRestricted: boolean;
  canOrganize: boolean;
  banReason: string | null;
  banExpiresAt: string | null;
  banExpiresAtMs: number | null;
  hostingRestrictionReason: string | null;
  hostingRestrictionExpiresAt: string | null;
  hostingRestrictionExpiresAtMs: number | null;
  source: 'userModeration' | 'legacyUserDoc' | 'none';
}

export interface ModerationSourceLike {
  isBanned?: boolean;
  isSuspended?: boolean;
  banReason?: string | null;
  bannedAt?: string | null;
  banExpiresAt?: string | null;
  banExpiresAtTs?: unknown;
  bannedBy?: string | null;
  canOrganize?: boolean;
  hostingRestrictionReason?: string | null;
  hostingRestrictedAt?: string | null;
  hostingRestrictionExpiresAt?: string | null;
  hostingRestrictionExpiresAtTs?: unknown;
}

/**
 * Parses a Firestore Timestamp, Date, numeric epoch ms, or ISO string into epoch milliseconds.
 * Returns:
 * - `null` when explicitly unset (null / undefined / empty string) -> permanent restriction
 * - `number` (finite epoch ms) when valid
 * - `NaN` when malformed/unparseable (callers fail closed to prevent bypass!)
 */
export function parseModerationExpiryMs(tsField: unknown, isoField?: unknown): number | null {
  const candidates = [tsField, isoField];

  let sawNonEmptyCandidate = false;
  for (const val of candidates) {
    if (val === null || val === undefined || val === '') {
      continue;
    }
    sawNonEmptyCandidate = true;

    if (typeof val === 'number') {
      return Number.isFinite(val) ? val : Number.NaN;
    }
    if (val instanceof Date) {
      const ms = val.getTime();
      return Number.isFinite(ms) ? ms : Number.NaN;
    }
    if (typeof val === 'object' && val !== null) {
      const anyVal = val as Record<string, any>;
      if (typeof anyVal.toMillis === 'function') {
        const ms = anyVal.toMillis();
        return Number.isFinite(ms) ? ms : Number.NaN;
      }
      if (typeof anyVal.toDate === 'function') {
        const ms = anyVal.toDate()?.getTime?.();
        return Number.isFinite(ms) ? ms : Number.NaN;
      }
      if (typeof anyVal.seconds === 'number') {
        const nanos = typeof anyVal.nanoseconds === 'number' ? anyVal.nanoseconds : 0;
        return anyVal.seconds * 1000 + Math.floor(nanos / 1_000_000);
      }
      if (typeof anyVal._seconds === 'number') {
        const nanos = typeof anyVal._nanoseconds === 'number' ? anyVal._nanoseconds : 0;
        return anyVal._seconds * 1000 + Math.floor(nanos / 1_000_000);
      }
      return Number.NaN;
    }
    if (typeof val === 'string') {
      const parsed = Date.parse(val);
      return Number.isFinite(parsed) ? parsed : Number.NaN;
    }
    return Number.NaN;
  }

  return sawNonEmptyCandidate ? Number.NaN : null;
}

/**
 * Evaluates effective moderation state against an authoritative timestamp (`authoritativeNowMs`).
 * Fail-closed semantics:
 * - Permanent restriction (`expiresAt == null`) -> active.
 * - Valid timestamp with `authoritativeNowMs < expiresAtMs` -> active.
 * - Valid timestamp with `authoritativeNowMs >= expiresAtMs` -> expired.
 * - Malformed expiry (`Number.isNaN`) -> active (fail-closed, prevents bypass via bad data).
 */
export function evaluateModerationStatus(
  modRecord: ModerationSourceLike | null | undefined,
  legacyUserDoc: ModerationSourceLike | null | undefined,
  authoritativeNowMs: number
): EffectiveModerationStatus {
  const activeSource: ModerationSourceLike | null = modRecord ?? legacyUserDoc ?? null;
  const source: EffectiveModerationStatus['source'] = modRecord
    ? 'userModeration'
    : legacyUserDoc
    ? 'legacyUserDoc'
    : 'none';

  if (!activeSource) {
    return {
      isBanned: false,
      isSuspended: false,
      isHostingRestricted: false,
      canOrganize: true,
      banReason: null,
      banExpiresAt: null,
      banExpiresAtMs: null,
      hostingRestrictionReason: null,
      hostingRestrictionExpiresAt: null,
      hostingRestrictionExpiresAtMs: null,
      source
    };
  }

  const rawBanFlag = activeSource.isBanned === true || activeSource.isSuspended === true;
  const banExpiresAtMs = rawBanFlag
    ? parseModerationExpiryMs(activeSource.banExpiresAtTs, activeSource.banExpiresAt)
    : null;

  const isBannedActive =
    rawBanFlag &&
    (banExpiresAtMs === null || Number.isNaN(banExpiresAtMs) || authoritativeNowMs < banExpiresAtMs);

  const rawHostingRestrictedFlag = activeSource.canOrganize === false;
  const hostingExpiresAtMs = rawHostingRestrictedFlag
    ? parseModerationExpiryMs(
        activeSource.hostingRestrictionExpiresAtTs,
        activeSource.hostingRestrictionExpiresAt
      )
    : null;

  const isHostingRestrictionActive =
    rawHostingRestrictedFlag &&
    (hostingExpiresAtMs === null ||
      Number.isNaN(hostingExpiresAtMs) ||
      authoritativeNowMs < hostingExpiresAtMs);

  const effectiveCanOrganize = !isBannedActive && !isHostingRestrictionActive;

  const normalizedBanExpiresAt =
    isBannedActive && banExpiresAtMs !== null && !Number.isNaN(banExpiresAtMs)
      ? typeof activeSource.banExpiresAt === 'string' && activeSource.banExpiresAt
        ? activeSource.banExpiresAt
        : new Date(banExpiresAtMs).toISOString()
      : null;

  const normalizedHostingExpiresAt =
    isHostingRestrictionActive && hostingExpiresAtMs !== null && !Number.isNaN(hostingExpiresAtMs)
      ? typeof activeSource.hostingRestrictionExpiresAt === 'string' &&
        activeSource.hostingRestrictionExpiresAt
        ? activeSource.hostingRestrictionExpiresAt
        : new Date(hostingExpiresAtMs).toISOString()
      : null;

  return {
    isBanned: isBannedActive,
    isSuspended: isBannedActive && activeSource.isSuspended === true,
    isHostingRestricted: isHostingRestrictionActive,
    canOrganize: effectiveCanOrganize,
    banReason: isBannedActive ? activeSource.banReason || null : null,
    banExpiresAt: normalizedBanExpiresAt,
    banExpiresAtMs:
      isBannedActive && banExpiresAtMs !== null && !Number.isNaN(banExpiresAtMs)
        ? banExpiresAtMs
        : null,
    hostingRestrictionReason: isHostingRestrictionActive
      ? activeSource.hostingRestrictionReason || null
      : null,
    hostingRestrictionExpiresAt: normalizedHostingExpiresAt,
    hostingRestrictionExpiresAtMs:
      isHostingRestrictionActive && hostingExpiresAtMs !== null && !Number.isNaN(hostingExpiresAtMs)
        ? hostingExpiresAtMs
        : null,
    source
  };
}

/**
 * Merges authoritative `UserModerationRecord` into a `UserProfile` view model
 * for the profile owner or admin panel.
 */
export function mergeModerationIntoProfile(
  profile: UserProfile,
  modRecord: UserModerationRecord | null | undefined,
  authoritativeNowMs: number
): UserProfile {
  if (!modRecord) {
    const legacyStatus = evaluateModerationStatus(null, profile, authoritativeNowMs);
    return {
      ...profile,
      isBanned: legacyStatus.isBanned,
      isSuspended: legacyStatus.isSuspended,
      canOrganize: legacyStatus.canOrganize,
      banReason: legacyStatus.banReason ?? undefined,
      banExpiresAt: legacyStatus.banExpiresAt
    };
  }

  const status = evaluateModerationStatus(modRecord, profile, authoritativeNowMs);
  return {
    ...profile,
    isBanned: status.isBanned,
    isSuspended: status.isSuspended,
    canOrganize: status.canOrganize,
    banReason: status.banReason ?? undefined,
    bannedAt: modRecord.bannedAt ?? profile.bannedAt,
    banExpiresAt: status.banExpiresAt,
    bannedBy: modRecord.bannedBy ?? profile.bannedBy,
    hostingRestrictionReason: status.hostingRestrictionReason ?? undefined,
    hostingRestrictedAt: modRecord.hostingRestrictedAt ?? profile.hostingRestrictedAt,
    hostingRestrictionExpiresAt: status.hostingRestrictionExpiresAt
  };
}

/**
 * Converts a Firestore REST API document (`fields: { ... }`) into a plain
 * `ModerationSourceLike` object for backend/edge enforcement without requiring Admin SDK.
 */
export function decodeFirestoreRestModerationFields(
  fields: Record<string, any> | undefined | null
): ModerationSourceLike {
  if (!fields || typeof fields !== 'object') return {};

  const readBool = (key: string): boolean | undefined => {
    const v = fields[key];
    if (!v || typeof v !== 'object') return undefined;
    if ('booleanValue' in v) return Boolean(v.booleanValue);
    return undefined;
  };

  const readStringOrNull = (key: string): string | null | undefined => {
    const v = fields[key];
    if (!v || typeof v !== 'object') return undefined;
    if ('nullValue' in v) return null;
    if (typeof v.stringValue === 'string') return v.stringValue;
    if (typeof v.timestampValue === 'string') return v.timestampValue;
    return undefined;
  };

  const readTimestampOrNull = (key: string): string | null | undefined => {
    const v = fields[key];
    if (!v || typeof v !== 'object') return undefined;
    if ('nullValue' in v) return null;
    if (typeof v.timestampValue === 'string') return v.timestampValue;
    if (typeof v.stringValue === 'string') return v.stringValue;
    return undefined;
  };

  return {
    isBanned: readBool('isBanned'),
    isSuspended: readBool('isSuspended'),
    banReason: readStringOrNull('banReason'),
    bannedAt: readStringOrNull('bannedAt'),
    banExpiresAt: readStringOrNull('banExpiresAt'),
    banExpiresAtTs: readTimestampOrNull('banExpiresAtTs'),
    canOrganize: readBool('canOrganize'),
    hostingRestrictionReason: readStringOrNull('hostingRestrictionReason'),
    hostingRestrictedAt: readStringOrNull('hostingRestrictedAt'),
    hostingRestrictionExpiresAt: readStringOrNull('hostingRestrictionExpiresAt'),
    hostingRestrictionExpiresAtTs: readTimestampOrNull('hostingRestrictionExpiresAtTs')
  };
}
