/**
 * Authoritative Admin Registry, Account Lifecycle & Authentication Hardening Helpers
 * (SEC-06, SEC-11, SEC-19, Auth Hardening)
 */

export type AccountLifecycleState =
  | 'active'
  | 'deletion_pending'
  | 'deleted_by_user'
  | 'deleted_by_admin';

export type AuthCleanupStatus =
  | 'pending'
  | 'deleted'
  | 'disabled'
  | 'manual_required'
  | 'failed';

export interface AccountLifecycleCleanupSteps {
  profileDeleted: boolean;
  privateDeleted: boolean;
  usernameReleased: boolean;
  authHandled: boolean;
  subcollectionsDeleted?: boolean;
  gamesHandled?: boolean;
  storageCleaned?: boolean;
}

export interface AccountLifecycleRecord {
  uid: string;
  state: AccountLifecycleState;
  deletionType: 'voluntary' | 'admin';
  authCleanupStatus?: AuthCleanupStatus;
  authCleanupMessage?: string;
  initiatedBy: string;
  initiatedAt: string;
  completedAt?: string;
  reason?: string;
  cleanupSteps?: AccountLifecycleCleanupSteps;
  updatedAt: string;
  version?: number;
}

export interface AdminRegistryRecord {
  uid: string;
  role: 'admin';
  active: boolean;
  email?: string;
  grantedAt: string;
  grantedBy: string;
  revokedAt?: string | null;
  revokedBy?: string | null;
}

export const NEW_PASSWORD_MIN_LENGTH = 8;

export const TRUSTED_PRODUCTION_ACTION_HOSTS: readonly string[] = [
  'la3ibkw.com',
  'www.la3ibkw.com',
  'influential-odyssey-hggh3.firebaseapp.com',
  'influential-odyssey-hggh3.web.app'
];

export const TRUSTED_DEV_ACTION_HOSTS: readonly string[] = [
  'localhost',
  '127.0.0.1'
];

/**
 * Validates an authoritative `/admins/{uid}` document.
 * Requires verified email on the Auth session AND active, non-revoked admin record matching UID.
 */
export function isAdminRegistryRecordActive(
  record: Partial<AdminRegistryRecord> | null | undefined,
  expectedUid: string,
  emailVerified: boolean
): boolean {
  if (!emailVerified || !expectedUid || !record) return false;
  if (record.uid !== undefined && record.uid !== expectedUid) return false;
  if (record.role !== 'admin') return false;
  if (record.active !== true) return false;
  if (record.revokedAt !== undefined && record.revokedAt !== null && record.revokedAt !== '') {
    return false;
  }
  return true;
}

/**
 * Evaluates whether an `/accountLifecycle/{uid}` document blocks account resurrection/access.
 */
export function evaluateAccountLifecycle(
  record: Partial<AccountLifecycleRecord> | null | undefined
): {
  blocked: boolean;
  state: AccountLifecycleState;
  canRetryVoluntaryDeletion: boolean;
  code?: 'ACCOUNT_DELETED_BY_ADMIN' | 'ACCOUNT_DELETED_BY_USER' | 'ACCOUNT_DELETION_PENDING';
} {
  if (!record || !record.state || record.state === 'active') {
    return { blocked: false, state: 'active', canRetryVoluntaryDeletion: false };
  }

  if (record.state === 'deleted_by_admin') {
    return {
      blocked: true,
      state: 'deleted_by_admin',
      canRetryVoluntaryDeletion: false,
      code: 'ACCOUNT_DELETED_BY_ADMIN'
    };
  }

  if (record.state === 'deleted_by_user') {
    return {
      blocked: true,
      state: 'deleted_by_user',
      canRetryVoluntaryDeletion: false,
      code: 'ACCOUNT_DELETED_BY_USER'
    };
  }

  if (record.state === 'deletion_pending') {
    return {
      blocked: true,
      state: 'deletion_pending',
      canRetryVoluntaryDeletion: record.deletionType === 'voluntary',
      code: 'ACCOUNT_DELETION_PENDING'
    };
  }

  // Fail closed on any unrecognized/corrupted lifecycle state
  return {
    blocked: true,
    state: 'deleted_by_admin',
    canRetryVoluntaryDeletion: false,
    code: 'ACCOUNT_DELETED_BY_ADMIN'
  };
}

/**
 * Stronger password policy for NEW registrations and password resets ONLY.
 * NEVER apply this to existing user sign-in so legacy users with 6-character passwords
 * continue logging in without disruption.
 */
export function validateNewPasswordPolicy(password: string): {
  valid: boolean;
  code?: 'TOO_SHORT' | 'NEEDS_LETTER_AND_NUMBER' | 'TOO_LONG';
  errorEn?: string;
  errorAr?: string;
} {
  if (typeof password !== 'string' || password.length < NEW_PASSWORD_MIN_LENGTH) {
    return {
      valid: false,
      code: 'TOO_SHORT',
      errorEn: `Password must be at least ${NEW_PASSWORD_MIN_LENGTH} characters long.`,
      errorAr: `يجب أن تتكون كلمة المرور من ${NEW_PASSWORD_MIN_LENGTH} أحرف على الأقل.`
    };
  }

  if (password.length > 128) {
    return {
      valid: false,
      code: 'TOO_LONG',
      errorEn: 'Password cannot exceed 128 characters.',
      errorAr: 'لا يمكن أن تتجاوز كلمة المرور 128 حرفاً.'
    };
  }

  const hasLetter = /[A-Za-z]/.test(password);
  const hasNumber = /\d/.test(password);
  if (!hasLetter || !hasNumber) {
    return {
      valid: false,
      code: 'NEEDS_LETTER_AND_NUMBER',
      errorEn: 'Password must include at least one letter and one number.',
      errorAr: 'يجب أن تحتوي كلمة المرور على حرف واحد ورقم واحد على الأقل.'
    };
  }

  return { valid: true };
}

/**
 * Validates and builds a trusted password-reset / action-code continue URL.
 * Prevents untrusted redirect origins from being passed into Firebase `ActionCodeSettings`.
 */
export function getTrustedActionCodeBaseUrl(
  candidateOrigin?: string,
  options: { allowDevLocalhost?: boolean } = {}
): string {
  const allowDev =
    options.allowDevLocalhost ??
    (typeof window !== 'undefined'
      ? window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
      : false);

  const fallback = 'https://la3ibkw.com';

  if (!candidateOrigin || typeof candidateOrigin !== 'string') {
    return fallback;
  }

  try {
    const parsed = new URL(candidateOrigin);
    const host = parsed.hostname.toLowerCase();

    if (parsed.protocol === 'https:' && TRUSTED_PRODUCTION_ACTION_HOSTS.includes(host)) {
      return `${parsed.protocol}//${parsed.host}`;
    }

    if (
      allowDev &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      TRUSTED_DEV_ACTION_HOSTS.includes(host)
    ) {
      return `${parsed.protocol}//${parsed.host}`;
    }

    return fallback;
  } catch {
    return fallback;
  }
}
