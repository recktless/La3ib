/**
 * Pure User Privacy & Private Field Migration Planner (SEC-14)
 *
 * Computes deterministic, idempotent migration operations to move sensitive
 * profile fields (`email`, `phone`, `age`, `privacy`, moderation metadata,
 * admin metadata, and private-profile extended details) off public `/users/{uid}`
 * documents into protected destinations:
 *   - `/users/{uid}/private/account` (owner-only personal fields & full privacy prefs)
 *   - `/users/{uid}/profileDetails/details` (owner/friends/admin extended details)
 *   - `/userModeration/{uid}` (preserved when already present; seeded only if legacy
 *     moderation data exists without an authoritative moderation record)
 *
 * Strictly pure & side-effect-free for unit testing and dry-run planning.
 */

import { parseModerationExpiryMs } from './userModeration';
import { hasLegacyModerationFlags } from './moderationMigration';

export const SENSITIVE_PUBLIC_USER_FIELDS = [
  'email',
  'phone',
  'isAdmin',
  'role',
  'isBanned',
  'isSuspended',
  'banReason',
  'bannedAt',
  'banExpiresAt',
  'banExpiresAtTs',
  'bannedBy',
  'unbannedAt',
  'unbannedBy',
  'canOrganize',
  'hostingRestrictionReason',
  'hostingRestrictedAt',
  'hostingRestrictionExpiresAt',
  'hostingRestrictionExpiresAtTs',
  'hostingRestrictedBy'
] as const;

export const PRIVATE_PROFILE_EXTENDED_FIELDS = ['bio', 'favoriteSports', 'skills'] as const;

export interface LegacyUserPrivacySnapshot {
  uid: string;
  publicDoc: Record<string, any>;
  privateAccountDoc?: Record<string, any> | null;
  profileDetailsDoc?: Record<string, any> | null;
  moderationDoc?: Record<string, any> | null;
}

export interface UserPrivacyMigrationStep {
  uid: string;
  privateAccountMerge: Record<string, any> | null;
  profileDetailsMerge: Record<string, any> | null;
  moderationBackfill: Record<string, any> | null;
  publicFieldsToDelete: string[];
  publicPrivacyNormalized?: {
    showAge: boolean;
    allowDirectInvites: boolean;
    isPrivateProfile: boolean;
  };
  anomalies: string[];
  noOp: boolean;
}

export interface UserPrivacyMigrationPlan {
  totalUsersScanned: number;
  usersNeedingMigration: number;
  usersAlreadyClean: number;
  privateAccountWrites: number;
  profileDetailsWrites: number;
  moderationBackfills: number;
  publicScrubs: number;
  anomalies: Array<{ uid: string; message: string }>;
  steps: UserPrivacyMigrationStep[];
}

export interface PrivacyMigrationPlanOptions {
  /**
   * When true (`--audit-public-only`), `/users/{uid}/private/account` was intentionally
   * not fetched (Starter Tier admin ID token cannot read owner-only `/private/account`).
   * Avoids synthesizing `privateAccountMerge` writes so `usersNeedingMigration`,
   * `usersAlreadyClean`, and `publicScrubs` accurately reflect public-surface leaks only.
   */
  auditPublicOnly?: boolean;
}

export function isValidAge(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val >= 10 && val <= 99;
}

export function hasAnyLegacyModerationFields(doc: Record<string, any>): boolean {
  return hasLegacyModerationFlags(doc);
}

/**
 * Computes a deterministic, idempotent migration plan for a single user snapshot.
 * Never destroys existing authoritative `/userModeration/{uid}` records or valid
 * `/users/{uid}/private/account` fields.
 */
export function planSingleUserPrivacyMigration(
  snapshot: LegacyUserPrivacySnapshot,
  nowIso = new Date().toISOString(),
  actorUid = 'migration-sec14',
  options: PrivacyMigrationPlanOptions = {}
): UserPrivacyMigrationStep {
  const { uid, publicDoc, privateAccountDoc, profileDetailsDoc, moderationDoc } = snapshot;
  const auditPublicOnly = Boolean(options.auditPublicOnly);
  const anomalies: string[] = [];

  if (!uid || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
    return {
      uid: uid || '(invalid)',
      privateAccountMerge: null,
      profileDetailsMerge: null,
      moderationBackfill: null,
      publicFieldsToDelete: [],
      anomalies: [`Invalid user document ID: "${uid}"`],
      noOp: true
    };
  }

  const existingPrivate = privateAccountDoc && typeof privateAccountDoc === 'object' ? privateAccountDoc : {};
  const existingDetails = profileDetailsDoc && typeof profileDetailsDoc === 'object' ? profileDetailsDoc : {};

  const rawPubPrivacy =
    publicDoc.privacy && typeof publicDoc.privacy === 'object' ? publicDoc.privacy : {};
  const rawPrivPrivacy =
    existingPrivate.privacy && typeof existingPrivate.privacy === 'object' ? existingPrivate.privacy : {};

  const showAge =
    typeof rawPrivPrivacy.showAge === 'boolean'
      ? rawPrivPrivacy.showAge
      : typeof rawPubPrivacy.showAge === 'boolean'
        ? rawPubPrivacy.showAge
        : true;
  const showPhone =
    typeof rawPrivPrivacy.showPhone === 'boolean'
      ? rawPrivPrivacy.showPhone
      : typeof rawPubPrivacy.showPhone === 'boolean'
        ? rawPubPrivacy.showPhone
        : false;
  const allowDirectInvites =
    typeof rawPrivPrivacy.allowDirectInvites === 'boolean'
      ? rawPrivPrivacy.allowDirectInvites
      : typeof rawPubPrivacy.allowDirectInvites === 'boolean'
        ? rawPubPrivacy.allowDirectInvites
        : true;
  const isPrivateProfile =
    typeof rawPrivPrivacy.isPrivateProfile === 'boolean'
      ? rawPrivPrivacy.isPrivateProfile
      : typeof rawPubPrivacy.isPrivateProfile === 'boolean'
        ? rawPubPrivacy.isPrivateProfile
        : false;

  // 1. Build `/users/{uid}/private/account` merge payload (strictly matching firestore.rules isValidPrivateAccountDoc)
  const privateMerge: Record<string, any> = {};
  if (typeof publicDoc.email === 'string' && publicDoc.email.trim() && !existingPrivate.email) {
    const trimmedEmail = publicDoc.email.trim();
    if (trimmedEmail.length > 160) {
      anomalies.push(`Legacy email exceeded 160 chars (${trimmedEmail.length}); truncated to match Firestore rules.`);
      privateMerge.email = trimmedEmail.slice(0, 160);
    } else {
      privateMerge.email = trimmedEmail;
    }
  }
  if (typeof publicDoc.phone === 'string' && publicDoc.phone.trim() && !existingPrivate.phone) {
    const trimmedPhone = publicDoc.phone.trim();
    if (trimmedPhone.length > 30) {
      anomalies.push(`Legacy phone exceeded 30 chars (${trimmedPhone.length}); truncated to match Firestore rules.`);
      privateMerge.phone = trimmedPhone.slice(0, 30);
    } else {
      privateMerge.phone = trimmedPhone;
    }
  }
  if (isValidAge(publicDoc.age) && !isValidAge(existingPrivate.age)) {
    privateMerge.age = publicDoc.age;
  } else if (publicDoc.age !== undefined && publicDoc.age !== null && !isValidAge(publicDoc.age)) {
    anomalies.push(`Malformed age value on public profile (${String(publicDoc.age)}); skipped copying to private account.`);
  }

  const needsPrivacySyncInPrivate =
    !existingPrivate.privacy ||
    existingPrivate.privacy.showAge !== showAge ||
    existingPrivate.privacy.showPhone !== showPhone ||
    existingPrivate.privacy.allowDirectInvites !== allowDirectInvites ||
    existingPrivate.privacy.isPrivateProfile !== isPrivateProfile;

  if (needsPrivacySyncInPrivate) {
    privateMerge.privacy = {
      showAge,
      showPhone,
      allowDirectInvites,
      isPrivateProfile
    };
  }

  let privateAccountMerge: Record<string, any> | null = null;
  if (!auditPublicOnly && Object.keys(privateMerge).length > 0) {
    const safeCreatedAt =
      typeof publicDoc.createdAt === 'string' && publicDoc.createdAt.trim()
        ? publicDoc.createdAt.trim().slice(0, 64)
        : nowIso;
    privateAccountMerge = {
      uid,
      ...privateMerge,
      ...(existingPrivate.createdAt ? {} : { createdAt: safeCreatedAt }),
      updatedAt: nowIso
    };
  }

  // 2. Build `/users/{uid}/profileDetails/details` merge payload when extended fields exist
  const detailsMerge: Record<string, any> = {};
  if (typeof publicDoc.bio === 'string' && publicDoc.bio.trim() && !existingDetails.bio) {
    const trimmedBio = publicDoc.bio.trim();
    if (trimmedBio.length > 300) {
      anomalies.push(`Legacy bio exceeded 300 chars (${trimmedBio.length}); truncated to match Firestore rules.`);
    }
    detailsMerge.bio = trimmedBio.slice(0, 300);
  }
  if (
    Array.isArray(publicDoc.favoriteSports) &&
    publicDoc.favoriteSports.length > 0 &&
    (!Array.isArray(existingDetails.favoriteSports) || existingDetails.favoriteSports.length === 0)
  ) {
    if (publicDoc.favoriteSports.length > 10) {
      anomalies.push(
        `Legacy favoriteSports had ${publicDoc.favoriteSports.length} entries (>10); truncated to match Firestore rules.`
      );
      detailsMerge.favoriteSports = publicDoc.favoriteSports.slice(0, 10);
    } else {
      detailsMerge.favoriteSports = publicDoc.favoriteSports;
    }
  }
  if (
    publicDoc.skills &&
    typeof publicDoc.skills === 'object' &&
    !Array.isArray(publicDoc.skills) &&
    Object.keys(publicDoc.skills).length > 0 &&
    (!existingDetails.skills || Object.keys(existingDetails.skills).length === 0)
  ) {
    detailsMerge.skills = publicDoc.skills;
  }

  let profileDetailsMerge: Record<string, any> | null = null;
  if (Object.keys(detailsMerge).length > 0 || (isPrivateProfile && !profileDetailsDoc)) {
    const existingSports = Array.isArray(existingDetails.favoriteSports)
      ? existingDetails.favoriteSports.slice(0, 10)
      : [];
    profileDetailsMerge = {
      uid,
      bio: (detailsMerge.bio ?? (typeof existingDetails.bio === 'string' ? existingDetails.bio : '')).slice(0, 300),
      favoriteSports: detailsMerge.favoriteSports ?? existingSports,
      skills:
        detailsMerge.skills ??
        (existingDetails.skills && typeof existingDetails.skills === 'object' && !Array.isArray(existingDetails.skills)
          ? existingDetails.skills
          : {}),
      updatedAt: nowIso
    };
  }

  // 3. Preserve existing `/userModeration/{uid}`; only backfill if legacy public moderation data exists without it.
  // Computes Firestore Timestamp Date fields (`banExpiresAtTs`, `hostingRestrictionExpiresAtTs`) so temporary
  // restrictions remain strictly enforceable by Firestore Security Rules and backend checks.
  let moderationBackfill: Record<string, any> | null = null;
  if (!moderationDoc && hasAnyLegacyModerationFields(publicDoc)) {
    const legacyIsBanned = publicDoc.isBanned === true || publicDoc.isSuspended === true;
    const parsedBanExpMs = legacyIsBanned
      ? parseModerationExpiryMs(publicDoc.banExpiresAtTs, publicDoc.banExpiresAt)
      : null;
    const validBanExpDate =
      parsedBanExpMs !== null && Number.isFinite(parsedBanExpMs) ? new Date(parsedBanExpMs) : null;
    const normalizedBanExpIso = validBanExpDate
      ? validBanExpDate.toISOString()
      : typeof publicDoc.banExpiresAt === 'string' && publicDoc.banExpiresAt.trim()
        ? publicDoc.banExpiresAt.trim()
        : null;

    const parsedHostExpMs = parseModerationExpiryMs(
      publicDoc.hostingRestrictionExpiresAtTs,
      publicDoc.hostingRestrictionExpiresAt
    );
    const validHostExpDate =
      parsedHostExpMs !== null && Number.isFinite(parsedHostExpMs) ? new Date(parsedHostExpMs) : null;
    const normalizedHostExpIso = validHostExpDate
      ? validHostExpDate.toISOString()
      : typeof publicDoc.hostingRestrictionExpiresAt === 'string' && publicDoc.hostingRestrictionExpiresAt.trim()
        ? publicDoc.hostingRestrictionExpiresAt.trim()
        : null;

    const rawBanReason =
      typeof publicDoc.banReason === 'string' && publicDoc.banReason.trim() ? publicDoc.banReason.trim() : null;
    const rawHostReason =
      typeof publicDoc.hostingRestrictionReason === 'string' && publicDoc.hostingRestrictionReason.trim()
        ? publicDoc.hostingRestrictionReason.trim()
        : null;

    moderationBackfill = {
      userId: uid,
      isBanned: legacyIsBanned,
      isSuspended: publicDoc.isSuspended === true || legacyIsBanned,
      banReason: rawBanReason ? rawBanReason.slice(0, 1000) : null,
      bannedAt: typeof publicDoc.bannedAt === 'string' ? publicDoc.bannedAt : legacyIsBanned ? nowIso : null,
      banExpiresAt: normalizedBanExpIso,
      banExpiresAtTs: validBanExpDate,
      bannedBy: typeof publicDoc.bannedBy === 'string' ? publicDoc.bannedBy : null,
      unbannedAt: typeof publicDoc.unbannedAt === 'string' ? publicDoc.unbannedAt : null,
      unbannedBy: typeof publicDoc.unbannedBy === 'string' ? publicDoc.unbannedBy : null,
      canOrganize: publicDoc.canOrganize !== false && !legacyIsBanned,
      hostingRestrictionReason: rawHostReason ? rawHostReason.slice(0, 1000) : null,
      hostingRestrictedAt:
        typeof publicDoc.hostingRestrictedAt === 'string' ? publicDoc.hostingRestrictedAt : null,
      hostingRestrictionExpiresAt: normalizedHostExpIso,
      hostingRestrictionExpiresAtTs: validHostExpDate,
      hostingRestrictedBy:
        typeof publicDoc.hostingRestrictedBy === 'string' ? publicDoc.hostingRestrictedBy : null,
      updatedAt: nowIso,
      updatedBy: actorUid,
      migratedFromLegacyUserDoc: true
    };
  }

  // 4. Identify public fields to scrub from `/users/{uid}`
  const fieldsToDelete: string[] = [];
  for (const sensitiveKey of SENSITIVE_PUBLIC_USER_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(publicDoc, sensitiveKey)) {
      fieldsToDelete.push(sensitiveKey);
    }
  }

  // Strip `age` from `/users/{uid}` if `showAge` is disabled OR if `isPrivateProfile` is enabled
  if (
    Object.prototype.hasOwnProperty.call(publicDoc, 'age') &&
    (!showAge || isPrivateProfile || !isValidAge(publicDoc.age))
  ) {
    fieldsToDelete.push('age');
  }

  // Strip extended profile fields (`bio`, `favoriteSports`, `skills`) from `/users/{uid}` when profile is private
  if (isPrivateProfile) {
    for (const extField of PRIVATE_PROFILE_EXTENDED_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(publicDoc, extField)) {
        fieldsToDelete.push(extField);
      }
    }
  }

  // Normalize public privacy object ONLY when:
  // 1. `publicDoc.privacy` is present and malformed, contains `showPhone`, has unexpected keys,
  //    or disagrees with canonical `(showAge, allowDirectInvites, isPrivateProfile)`; OR
  // 2. `publicDoc.privacy` is omitted while an existing `/private/account` specifies non-default
  //    privacy (e.g. `isPrivateProfile: true`, `showAge: false`, or `allowDirectInvites: false`)
  //    so `firestore.rules` (`isTargetProfilePublic`) enforces those flags on public `/users/{uid}`.
  // A clean `/users/{uid}` doc that omits optional `privacy` with default settings is valid per
  // `firestore.rules:623` and must NOT trigger a false-positive public scrub.
  const hasPublicPrivacy =
    Object.prototype.hasOwnProperty.call(publicDoc, 'privacy') && publicDoc.privacy !== undefined;
  const isPublicPrivacyPlainObject =
    hasPublicPrivacy && publicDoc.privacy !== null && typeof publicDoc.privacy === 'object' && !Array.isArray(publicDoc.privacy);
  const allowedPublicPrivacyKeys = new Set(['showAge', 'allowDirectInvites', 'isPrivateProfile']);
  const hasUnexpectedPublicPrivacyKey =
    isPublicPrivacyPlainObject &&
    Object.keys(rawPubPrivacy).some((k) => !allowedPublicPrivacyKeys.has(k));

  const hasPrivatePrivacy =
    !auditPublicOnly &&
    Boolean(privateAccountDoc && typeof privateAccountDoc === 'object' && privateAccountDoc.privacy && typeof privateAccountDoc.privacy === 'object');
  const hasNonDefaultPrivatePrivacy =
    hasPrivatePrivacy && (showAge !== true || allowDirectInvites !== true || isPrivateProfile !== false);

  const needsPublicPrivacyNormalize = hasPublicPrivacy
    ? !isPublicPrivacyPlainObject ||
      Object.prototype.hasOwnProperty.call(rawPubPrivacy, 'showPhone') ||
      hasUnexpectedPublicPrivacyKey ||
      rawPubPrivacy.showAge !== showAge ||
      rawPubPrivacy.allowDirectInvites !== allowDirectInvites ||
      rawPubPrivacy.isPrivateProfile !== isPrivateProfile
    : hasNonDefaultPrivatePrivacy;

  const publicPrivacyNormalized = needsPublicPrivacyNormalize
    ? { showAge, allowDirectInvites, isPrivateProfile }
    : undefined;

  const noOp =
    !privateAccountMerge &&
    !profileDetailsMerge &&
    !moderationBackfill &&
    fieldsToDelete.length === 0 &&
    !publicPrivacyNormalized;

  return {
    uid,
    privateAccountMerge,
    profileDetailsMerge,
    moderationBackfill,
    publicFieldsToDelete: fieldsToDelete,
    publicPrivacyNormalized,
    anomalies,
    noOp
  };
}

export function planUserPrivacyMigration(
  snapshots: LegacyUserPrivacySnapshot[],
  nowIso = new Date().toISOString(),
  actorUid = 'migration-sec14',
  options: PrivacyMigrationPlanOptions = {}
): UserPrivacyMigrationPlan {
  const steps = snapshots.map((s) => planSingleUserPrivacyMigration(s, nowIso, actorUid, options));
  const anomalies: Array<{ uid: string; message: string }> = [];

  let usersNeedingMigration = 0;
  let usersAlreadyClean = 0;
  let privateAccountWrites = 0;
  let profileDetailsWrites = 0;
  let moderationBackfills = 0;
  let publicScrubs = 0;

  for (const step of steps) {
    for (const msg of step.anomalies) {
      anomalies.push({ uid: step.uid, message: msg });
    }
    if (step.noOp) {
      usersAlreadyClean += 1;
      continue;
    }
    usersNeedingMigration += 1;
    if (step.privateAccountMerge) privateAccountWrites += 1;
    if (step.profileDetailsMerge) profileDetailsWrites += 1;
    if (step.moderationBackfill) moderationBackfills += 1;
    if (step.publicFieldsToDelete.length > 0 || step.publicPrivacyNormalized) publicScrubs += 1;
  }

  return {
    totalUsersScanned: snapshots.length,
    usersNeedingMigration,
    usersAlreadyClean,
    privateAccountWrites,
    profileDetailsWrites,
    moderationBackfills,
    publicScrubs,
    anomalies,
    steps
  };
}
