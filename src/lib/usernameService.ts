/**
 * Atomic Username Normalization, Validation & Ownership Helpers (SEC-17)
 *
 * Ensures consistent normalization (`trim -> strip leading @ -> lowercase`),
 * strict character/length validation (`^[a-z0-9_]{3,25}$`), and safe ownership checks
 * across signup, profile recovery, user edits, admin moderation, and migration.
 */

export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 25;
export const NORMALIZED_USERNAME_REGEX = /^[a-z0-9_]{3,25}$/;

export interface UsernameValidationResult {
  valid: boolean;
  displayUsername: string;
  normalized: string;
  errorEn?: string;
  errorAr?: string;
}

export function stripLeadingAt(raw: string): string {
  return String(raw || '').trim().replace(/^@+/, '');
}

export function normalizeUsername(raw: string): string {
  return stripLeadingAt(raw).toLowerCase();
}

export function validateUsernameFormat(raw: string): UsernameValidationResult {
  const displayUsername = stripLeadingAt(raw);
  const normalized = displayUsername.toLowerCase();

  if (normalized.length < USERNAME_MIN_LENGTH) {
    return {
      valid: false,
      displayUsername,
      normalized,
      errorEn: 'Username must be at least 3 characters.',
      errorAr: 'يجب أن يكون اسم المستخدم 3 أحرف على الأقل.'
    };
  }

  if (normalized.length > USERNAME_MAX_LENGTH) {
    return {
      valid: false,
      displayUsername,
      normalized,
      errorEn: 'Username cannot exceed 25 characters.',
      errorAr: 'لا يمكن أن يتجاوز اسم المستخدم 25 حرفاً.'
    };
  }

  if (!NORMALIZED_USERNAME_REGEX.test(normalized)) {
    return {
      valid: false,
      displayUsername,
      normalized,
      errorEn: 'Username can only contain English letters, numbers, and underscores.',
      errorAr: 'يمكن أن يحتوي اسم المستخدم على أحرف إنجليزية وأرقام وشرطة سفلية فقط.'
    };
  }

  return {
    valid: true,
    displayUsername,
    normalized
  };
}

/**
 * Generates a deterministic, rules-compliant base username from a display name,
 * email prefix, or UID fallback. Always conforms to `^[a-z0-9_]{3,25}$`.
 */
export function buildSafeUsernameSeed(seed: string | null | undefined, uid: string): string {
  const cleaned = stripLeadingAt(seed || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

  const uidSuffix = (uid || 'usr')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 6) || '1001';

  let base = cleaned;
  if (base.length < USERNAME_MIN_LENGTH) {
    base = `player_${uidSuffix}`;
  }
  if (base.length > 18) {
    base = base.slice(0, 18).replace(/_+$/g, '');
    if (base.length < USERNAME_MIN_LENGTH) {
      base = `player_${uidSuffix}`;
    }
  }

  return base;
}

/**
 * Builds candidate usernames for collision-free transactional claiming during initial signup.
 */
export function buildUsernameCandidates(seed: string | null | undefined, uid: string, maxAttempts = 6): string[] {
  const base = buildSafeUsernameSeed(seed, uid);
  const uidTail = (uid || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'kw';
  const candidates: string[] = [base];

  const withUid = `${base.slice(0, USERNAME_MAX_LENGTH - uidTail.length - 1)}_${uidTail}`;
  if (NORMALIZED_USERNAME_REGEX.test(withUid) && !candidates.includes(withUid)) {
    candidates.push(withUid);
  }

  for (let i = 1; i <= maxAttempts; i++) {
    const suffix = `${uidTail.slice(0, 2)}${i}`;
    const trimmedBase = base.slice(0, USERNAME_MAX_LENGTH - suffix.length - 1);
    const candidate = `${trimmedBase}_${suffix}`;
    if (NORMALIZED_USERNAME_REGEX.test(candidate) && !candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  }

  return candidates;
}

export interface UsernameReservationDoc {
  uid: string;
  username: string;
  normalized: string;
  createdAt?: string;
  updatedAt?: string;
}

export function isUsernameReservationOwnedBy(
  record: Partial<UsernameReservationDoc> | null | undefined,
  uid: string
): boolean {
  return Boolean(record && typeof record.uid === 'string' && record.uid === uid);
}
