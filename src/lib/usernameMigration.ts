/**
 * Username Reservation Migration Planner & Conflict Auditor (SEC-17)
 *
 * Audits `/users/{uid}` against `/usernames/{normalized}`:
 * - Backfills missing, uncontested, valid username reservations idempotently.
 * - Detects duplicate normalized usernames across multiple users and reports conflicts
 *   WITHOUT automatically renaming any existing user.
 * - Detects ownership mismatches between `/users/{uid}` and `/usernames/{norm}` without overwriting.
 * - Detects invalid legacy usernames and orphaned reservation records.
 */

import { validateUsernameFormat } from './usernameService';

export interface LegacyUserUsernameInput {
  uid: string;
  username?: string | null;
  createdAt?: string;
}

export interface ExistingReservationInput {
  normalized: string;
  uid: string;
  username?: string;
  updateTime?: string;
}

export interface UsernameBackfillAction {
  normalized: string;
  username: string;
  uid: string;
  createdAt: string;
}

export interface UsernameMigrationConflict {
  type: 'duplicate_across_users' | 'ownership_mismatch' | 'invalid_username' | 'orphaned_reservation';
  normalized?: string;
  uids: string[];
  details: string;
}

export interface UsernameMigrationPlan {
  totalUsersScanned: number;
  totalReservationsScanned: number;
  alreadyConsistentCount: number;
  actions: UsernameBackfillAction[];
  conflicts: UsernameMigrationConflict[];
}

export function planUsernameMigration(
  users: LegacyUserUsernameInput[],
  existingReservations: ExistingReservationInput[],
  nowIso: string = new Date().toISOString()
): UsernameMigrationPlan {
  const reservationByNorm = new Map<string, ExistingReservationInput>();
  for (const r of existingReservations) {
    reservationByNorm.set(r.normalized.toLowerCase(), r);
  }

  const userIdsSet = new Set(users.map((u) => u.uid));
  const usersByNorm = new Map<string, LegacyUserUsernameInput[]>();
  const conflicts: UsernameMigrationConflict[] = [];

  for (const user of users) {
    if (!user.username || !user.username.trim()) {
      conflicts.push({
        type: 'invalid_username',
        uids: [user.uid],
        details: `User ${user.uid} has no username configured.`
      });
      continue;
    }

    const validation = validateUsernameFormat(user.username);
    if (!validation.valid) {
      conflicts.push({
        type: 'invalid_username',
        normalized: validation.normalized,
        uids: [user.uid],
        details: `User ${user.uid} has invalid legacy username "${user.username}": ${validation.errorEn}`
      });
      continue;
    }

    const list = usersByNorm.get(validation.normalized) || [];
    list.push(user);
    usersByNorm.set(validation.normalized, list);
  }

  let alreadyConsistentCount = 0;
  const actions: UsernameBackfillAction[] = [];

  for (const [norm, owners] of usersByNorm.entries()) {
    if (owners.length > 1) {
      conflicts.push({
        type: 'duplicate_across_users',
        normalized: norm,
        uids: owners.map((o) => o.uid),
        details: `Normalized username "${norm}" is claimed by ${owners.length} users (${owners.map((o) => o.uid).join(', ')}). Manual resolution required; no user will be auto-renamed.`
      });
      continue;
    }

    const owner = owners[0];
    const existing = reservationByNorm.get(norm);

    if (existing) {
      if (existing.uid === owner.uid) {
        alreadyConsistentCount += 1;
      } else {
        conflicts.push({
          type: 'ownership_mismatch',
          normalized: norm,
          uids: [owner.uid, existing.uid],
          details: `User ${owner.uid} has profile username "${owner.username}", but /usernames/${norm} is owned by ${existing.uid}. Will not overwrite.`
        });
      }
      continue;
    }

    const validation = validateUsernameFormat(owner.username || '');
    actions.push({
      normalized: norm,
      username: validation.displayUsername,
      uid: owner.uid,
      createdAt: owner.createdAt || nowIso
    });
  }

  // Audit orphaned reservations (reservation UID no longer exists in /users)
  for (const res of existingReservations) {
    if (!userIdsSet.has(res.uid)) {
      conflicts.push({
        type: 'orphaned_reservation',
        normalized: res.normalized,
        uids: [res.uid],
        details: `Reservation /usernames/${res.normalized} references UID ${res.uid} which has no /users document.`
      });
    }
  }

  return {
    totalUsersScanned: users.length,
    totalReservationsScanned: existingReservations.length,
    alreadyConsistentCount,
    actions,
    conflicts
  };
}
