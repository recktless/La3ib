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

function isValidAge(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val >= 10 && val <= 99;
}

function hasAnyLegacyModerationFields(doc: Record<string, any>): boolean {
  return (
    doc.isBanned === true ||
    doc.isSuspended === true ||
    doc.canOrganize === false ||
    Boolean(doc.banReason) ||
    Boolean(doc.hostingRestrictionReason)
  );
}

/**
 * Computes a deterministic, idempotent migration plan for a single user snapshot.
 * Never destroys existing authoritative `/userModeration/{uid}` records or valid
 * `/users/{uid}/private/account` fields.
 */
export function planSingleUserPrivacyMigration(
  snapshot: LegacyUserPrivacySnapshot,
  nowIso = new Date().toISOString()
): UserPrivacyMigrationStep {
  const { uid, publicDoc, privateAccountDoc, profileDetailsDoc, moderationDoc } = snapshot;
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

  // 1. Build `/users/{uid}/private/account` merge payload
  const privateMerge: Record<string, any> = {};
  if (typeof publicDoc.email === 'string' && publicDoc.email.trim() && !existingPrivate.email) {
    privateMerge.email = publicDoc.email.trim();
  }
  if (typeof publicDoc.phone === 'string' && publicDoc.phone.trim() && !existingPrivate.phone) {
    privateMerge.phone = publicDoc.phone.trim();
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
  if (Object.keys(privateMerge).length > 0) {
    privateAccountMerge = {
      uid,
      ...privateMerge,
      ...(existingPrivate.createdAt ? {} : { createdAt: publicDoc.createdAt || nowIso }),
      updatedAt: nowIso
    };
  }

  // 2. Build `/users/{uid}/profileDetails/details` merge payload when extended fields exist
  const detailsMerge: Record<string, any> = {};
  if (typeof publicDoc.bio === 'string' && publicDoc.bio.trim() && !existingDetails.bio) {
    detailsMerge.bio = publicDoc.bio.trim().slice(0, 300);
  }
  if (
    Array.isArray(publicDoc.favoriteSports) &&
    publicDoc.favoriteSports.length > 0 &&
    (!Array.isArray(existingDetails.favoriteSports) || existingDetails.favoriteSports.length === 0)
  ) {
    detailsMerge.favoriteSports = publicDoc.favoriteSports;
  }
  if (
    publicDoc.skills &&
    typeof publicDoc.skills === 'object' &&
    Object.keys(publicDoc.skills).length > 0 &&
    (!existingDetails.skills || Object.keys(existingDetails.skills).length === 0)
  ) {
    detailsMerge.skills = publicDoc.skills;
  }

  let profileDetailsMerge: Record<string, any> | null = null;
  if (Object.keys(detailsMerge).length > 0 || (isPrivateProfile && !profileDetailsDoc)) {
    profileDetailsMerge = {
      uid,
      bio: detailsMerge.bio ?? (typeof existingDetails.bio === 'string' ? existingDetails.bio : ''),
      favoriteSports:
        detailsMerge.favoriteSports ??
        (Array.isArray(existingDetails.favoriteSports) ? existingDetails.favoriteSports : []),
      skills:
        detailsMerge.skills ??
        (existingDetails.skills && typeof existingDetails.skills === 'object' ? existingDetails.skills : {}),
      updatedAt: nowIso
    };
  }

  // 3. Preserve existing `/userModeration/{uid}`; only backfill if legacy public moderation data exists without it
  let moderationBackfill: Record<string, any> | null = null;
  if (!moderationDoc && hasAnyLegacyModerationFields(publicDoc)) {
    moderationBackfill = {
      userId: uid,
      isBanned: publicDoc.isBanned === true,
      isSuspended: publicDoc.isSuspended === true || publicDoc.isBanned === true,
      banReason: typeof publicDoc.banReason === 'string' ? publicDoc.banReason : null,
      bannedAt: typeof publicDoc.bannedAt === 'string' ? publicDoc.bannedAt : null,
      banExpiresAt: typeof publicDoc.banExpiresAt === 'string' ? publicDoc.banExpiresAt : null,
      bannedBy: typeof publicDoc.bannedBy === 'string' ? publicDoc.bannedBy : null,
      canOrganize: publicDoc.canOrganize !== false && publicDoc.isBanned !== true,
      hostingRestrictionReason:
        typeof publicDoc.hostingRestrictionReason === 'string' ? publicDoc.hostingRestrictionReason : null,
      hostingRestrictedAt:
        typeof publicDoc.hostingRestrictedAt === 'string' ? publicDoc.hostingRestrictedAt : null,
      hostingRestrictionExpiresAt:
        typeof publicDoc.hostingRestrictionExpiresAt === 'string' ? publicDoc.hostingRestrictionExpiresAt : null,
      hostingRestrictedBy:
        typeof publicDoc.hostingRestrictedBy === 'string' ? publicDoc.hostingRestrictedBy : null,
      updatedAt: nowIso,
      updatedBy: 'migration-sec14',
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

  // Normalize public privacy object (strip `showPhone` from public doc)
  const needsPublicPrivacyNormalize =
    Object.prototype.hasOwnProperty.call(rawPubPrivacy, 'showPhone') ||
    rawPubPrivacy.showAge !== showAge ||
    rawPubPrivacy.allowDirectInvites !== allowDirectInvites ||
    rawPubPrivacy.isPrivateProfile !== isPrivateProfile;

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
  nowIso = new Date().toISOString()
): UserPrivacyMigrationPlan {
  const steps = snapshots.map((s) => planSingleUserPrivacyMigration(s, nowIso));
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
