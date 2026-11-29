/**
 * Task 3 (SEC-06, SEC-11, SEC-17, SEC-19) — Account Lifecycle, Admin Registry,
 * Authentication Hardening & Atomic Username Security Test Suite
 */

import { describe, it, expect } from 'vitest';
import {
  isAdminRegistryRecordActive,
  evaluateAccountLifecycle,
  validateNewPasswordPolicy,
  getTrustedActionCodeBaseUrl
} from '../src/lib/accountLifecycle';
import {
  normalizeUsername,
  validateUsernameFormat,
  buildUsernameCandidates,
  isUsernameReservationOwnedBy
} from '../src/lib/usernameService';
import { planUsernameMigration } from '../src/lib/usernameMigration';
import { AccountDeletedError, isAccountDeletedError, mapFirebaseAuthError } from '../src/lib/firebase';

describe('SEC-06: Authoritative /admins/{uid} Record Evaluation', () => {
  it('accepts strictly valid active admin records with verified email', () => {
    const rec = {
      uid: 'admin-uid-1',
      role: 'admin' as const,
      active: true,
      revokedAt: null
    };
    expect(isAdminRegistryRecordActive(rec, 'admin-uid-1', true)).toBe(true);
  });

  it('rejects unverified email, missing record, active=false, revokedAt!=null, wrong role, or uid mismatch', () => {
    const validRec = { uid: 'admin-uid-1', role: 'admin' as const, active: true, revokedAt: null };
    expect(isAdminRegistryRecordActive(validRec, 'admin-uid-1', false)).toBe(false);
    expect(isAdminRegistryRecordActive(null, 'admin-uid-1', true)).toBe(false);
    expect(isAdminRegistryRecordActive({ ...validRec, active: false }, 'admin-uid-1', true)).toBe(false);
    expect(
      isAdminRegistryRecordActive({ ...validRec, revokedAt: '2026-01-01T00:00:00Z' }, 'admin-uid-1', true)
    ).toBe(false);
    expect(isAdminRegistryRecordActive({ ...validRec, role: 'moderator' as any }, 'admin-uid-1', true)).toBe(false);
    expect(isAdminRegistryRecordActive({ ...validRec, uid: 'different-uid' }, 'admin-uid-1', true)).toBe(false);
  });
});

describe('SEC-11 & SEC-19: Account Lifecycle Evaluation & Resurrection Prevention', () => {
  it('permits active accounts and accounts with no lifecycle tombstone', () => {
    expect(evaluateAccountLifecycle(null).blocked).toBe(false);
    expect(evaluateAccountLifecycle({ uid: 'u1', state: 'active' }).blocked).toBe(false);
  });

  it('blocks deleted_by_admin, deleted_by_user, and deletion_pending accounts', () => {
    const byAdmin = evaluateAccountLifecycle({ uid: 'u1', state: 'deleted_by_admin' });
    expect(byAdmin.blocked).toBe(true);
    expect(byAdmin.state).toBe('deleted_by_admin');

    const byUser = evaluateAccountLifecycle({ uid: 'u1', state: 'deleted_by_user' });
    expect(byUser.blocked).toBe(true);
    expect(byUser.state).toBe('deleted_by_user');

    const pending = evaluateAccountLifecycle({
      uid: 'u1',
      state: 'deletion_pending',
      deletionType: 'voluntary'
    });
    expect(pending.blocked).toBe(true);
    expect(pending.state).toBe('deletion_pending');
    expect(pending.canRetryVoluntaryDeletion).toBe(true);
  });

  it('fails closed on corrupted or unknown lifecycle states', () => {
    const corrupted = evaluateAccountLifecycle({ uid: 'u1', state: 'corrupted_state' as any });
    expect(corrupted.blocked).toBe(true);
  });

  it('maps AccountDeletedError to clear bilingual messages', () => {
    const errAdmin = new AccountDeletedError('deleted_by_admin');
    const errUser = new AccountDeletedError('deleted_by_user');
    const errPending = new AccountDeletedError('deletion_pending');
    expect(isAccountDeletedError(errAdmin)).toBe(true);
    expect(mapFirebaseAuthError(errAdmin, 'en')).toMatch(/removed by an administrator/i);
    expect(mapFirebaseAuthError(errAdmin, 'ar')).toMatch(/الإدارة/);
    expect(mapFirebaseAuthError(errUser, 'en')).toMatch(/deleted/i);
    expect(mapFirebaseAuthError(errPending, 'en')).toMatch(/deletion did not finish/i);
  });
});

describe('Authentication Hardening: Password Policy, Action-Code URLs & Enumeration Suppression', () => {
  it('enforces 8+ chars with at least one letter and one number on new passwords', () => {
    expect(validateNewPasswordPolicy('123456').valid).toBe(false);
    expect(validateNewPasswordPolicy('abcdefgh').valid).toBe(false);
    expect(validateNewPasswordPolicy('12345678').valid).toBe(false);
    expect(validateNewPasswordPolicy('La3ib2026').valid).toBe(true);
    expect(validateNewPasswordPolicy('Strong!Pass9').valid).toBe(true);
  });

  it('restricts password reset action-code continue URLs to trusted La3ib domains', () => {
    expect(getTrustedActionCodeBaseUrl('https://la3ibkw.com', { allowDevLocalhost: false })).toBe('https://la3ibkw.com');
    expect(getTrustedActionCodeBaseUrl('https://www.la3ibkw.com/reset', { allowDevLocalhost: false })).toBe(
      'https://www.la3ibkw.com'
    );
    expect(getTrustedActionCodeBaseUrl('https://phishing.example.com', { allowDevLocalhost: false })).toBe(
      'https://la3ibkw.com'
    );
    expect(getTrustedActionCodeBaseUrl('http://localhost:3000', { allowDevLocalhost: false })).toBe(
      'https://la3ibkw.com'
    );
    expect(getTrustedActionCodeBaseUrl('http://localhost:3000', { allowDevLocalhost: true })).toBe(
      'http://localhost:3000'
    );
  });

  it('returns identical error copy for auth/user-not-found, auth/wrong-password, and auth/invalid-credential (prevents email enumeration)', () => {
    const enNotFound = mapFirebaseAuthError({ code: 'auth/user-not-found' }, 'en');
    const enWrongPass = mapFirebaseAuthError({ code: 'auth/wrong-password' }, 'en');
    const enInvalidCred = mapFirebaseAuthError({ code: 'auth/invalid-credential' }, 'en');
    expect(enNotFound).toBe(enWrongPass);
    expect(enWrongPass).toBe(enInvalidCred);

    const arNotFound = mapFirebaseAuthError({ code: 'auth/user-not-found' }, 'ar');
    const arWrongPass = mapFirebaseAuthError({ code: 'auth/wrong-password' }, 'ar');
    const arInvalidCred = mapFirebaseAuthError({ code: 'auth/invalid-credential' }, 'ar');
    expect(arNotFound).toBe(arWrongPass);
    expect(arWrongPass).toBe(arInvalidCred);
  });
});

describe('SEC-17: Atomic Username Normalization, Validation & Migration Planner', () => {
  it('normalizes casing, leading @, and whitespace consistently', () => {
    expect(normalizeUsername('  @Ali_KW  ')).toBe('ali_kw');
    expect(normalizeUsername('FAISAL_99')).toBe('faisal_99');
  });

  it('validates canonical ^[a-z0-9_]{3,25}$ username constraints', () => {
    expect(validateUsernameFormat('ab').valid).toBe(false);
    expect(validateUsernameFormat('a'.repeat(26)).valid).toBe(false);
    expect(validateUsernameFormat('ali-kw').valid).toBe(false);
    expect(validateUsernameFormat('ali.kw').valid).toBe(false);
    expect(validateUsernameFormat('ali_kw_99').valid).toBe(true);
  });

  it('generates valid candidate usernames and verifies ownership helper', () => {
    const candidates = buildUsernameCandidates('Faisal Al-Sabah', 'uid-123456');
    expect(candidates.length).toBeGreaterThanOrEqual(4);
    for (const c of candidates) {
      expect(validateUsernameFormat(c).valid).toBe(true);
    }

    expect(isUsernameReservationOwnedBy({ uid: 'uid-123', username: 'faisal_kw' }, 'uid-123')).toBe(true);
    expect(isUsernameReservationOwnedBy({ uid: 'uid-other', username: 'faisal_kw' }, 'uid-123')).toBe(false);
  });

  it('plans migration safely: backfills uncontested, skips consistent, flags duplicates/mismatches/invalid/orphans without overwriting or auto-renaming', () => {
    const plan = planUsernameMigration(
      [
        { uid: 'u-consistent', username: 'Consistent_1' },
        { uid: 'u-backfill', username: '@New_Player' },
        { uid: 'u-dup-1', username: 'SameHandle' },
        { uid: 'u-dup-2', username: 'samehandle' },
        { uid: 'u-mismatch', username: 'TakenHandle' },
        { uid: 'u-invalid', username: 'bad-handle!' }
      ],
      [
        { normalized: 'consistent_1', uid: 'u-consistent', username: 'consistent_1' },
        { normalized: 'takenhandle', uid: 'u-real-owner', username: 'takenhandle' },
        { normalized: 'ghost_handle', uid: 'u-deleted-ghost', username: 'ghost_handle' }
      ]
    );

    expect(plan.alreadyConsistentCount).toBe(1);
    expect(plan.actions).toHaveLength(1);
    expect(plan.actions[0].normalized).toBe('new_player');
    expect(plan.actions[0].uid).toBe('u-backfill');

    expect(plan.conflicts.some(c => c.type === 'duplicate_across_users' && c.normalized === 'samehandle')).toBe(true);
    expect(plan.conflicts.some(c => c.type === 'ownership_mismatch' && c.normalized === 'takenhandle')).toBe(true);
    expect(plan.conflicts.some(c => c.type === 'invalid_username' && c.uids.includes('u-invalid'))).toBe(true);
    expect(plan.conflicts.some(c => c.type === 'orphaned_reservation' && c.normalized === 'ghost_handle')).toBe(true);
  });
});
