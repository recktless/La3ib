/**
 * Central configuration and pure evaluation helpers for La3ib Daily Hosting Limits
 * and Posting Cooldowns.
 *
 * Authoritative enforcement is performed in Firestore Security Rules using `request.time`
 * (trusted server timestamp) and atomic transactions on `/hostingLimits/{userId}` + `/games/{gameId}`.
 * These constants must stay aligned with `firestore.rules`.
 */

export const HOSTING_LIMIT_CONFIG = {
  /** Maximum number of successfully published games per user per Kuwait calendar day (UTC+3). */
  MAX_DAILY_HOSTED_GAMES: 3,
  /** Minimum cooldown between consecutive game publications in seconds (5 minutes). */
  POSTING_COOLDOWN_SECONDS: 300,
  /** Minimum cooldown between consecutive game publications in milliseconds. */
  POSTING_COOLDOWN_MS: 5 * 60 * 1000,
  /** Kuwait Standard Time fixed UTC offset (+3 hours, no DST). */
  KUWAIT_UTC_OFFSET_HOURS: 3,
  /** Kuwait Standard Time fixed UTC offset in milliseconds. */
  KUWAIT_UTC_OFFSET_MS: 3 * 60 * 60 * 1000,
  /**
   * By default, administrators follow the same hosting limits as regular users.
   * Only set to true if an explicit, securely authorized backend exemption is also configured in Firestore rules.
   */
  ADMIN_EXEMPT_FROM_HOSTING_LIMITS: false,
} as const;

export const MAX_DAILY_HOSTED_GAMES = HOSTING_LIMIT_CONFIG.MAX_DAILY_HOSTED_GAMES;
export const POSTING_COOLDOWN_SECONDS = HOSTING_LIMIT_CONFIG.POSTING_COOLDOWN_SECONDS;
export const POSTING_COOLDOWN_MS = HOSTING_LIMIT_CONFIG.POSTING_COOLDOWN_MS;
export const KUWAIT_UTC_OFFSET_MS = HOSTING_LIMIT_CONFIG.KUWAIT_UTC_OFFSET_MS;
export const ADMIN_EXEMPT_FROM_HOSTING_LIMITS = HOSTING_LIMIT_CONFIG.ADMIN_EXEMPT_FROM_HOSTING_LIMITS;

export type HostingLimitErrorCode = 'HOSTING_DAILY_LIMIT_REACHED' | 'HOSTING_COOLDOWN_ACTIVE';

export interface HostingLimitRecord {
  userId: string;
  dailyCount: number;
  lastPublishedAtMs: number;
  lastGameId: string;
  updatedAtMs?: number;
}

export interface HostingLimitStatus {
  maxDailyPosts: number;
  usedToday: number;
  remainingToday: number;
  isDailyLimitReached: boolean;
  isCooldownActive: boolean;
  cooldownRemainingMs: number;
  cooldownEndsAtMs: number | null;
  nextResetAtMs: number;
  canPublishNow: boolean;
  isExempt: boolean;
}

export class HostingLimitError extends Error {
  public readonly code: HostingLimitErrorCode;
  public readonly cooldownRemainingMs: number;
  public readonly nextResetAtMs: number;
  public readonly remainingToday: number;

  constructor(
    code: HostingLimitErrorCode,
    message: string,
    details?: {
      cooldownRemainingMs?: number;
      nextResetAtMs?: number;
      remainingToday?: number;
    }
  ) {
    super(message);
    this.name = 'HostingLimitError';
    this.code = code;
    this.cooldownRemainingMs = details?.cooldownRemainingMs ?? 0;
    this.nextResetAtMs = details?.nextResetAtMs ?? 0;
    this.remainingToday = details?.remainingToday ?? 0;
  }
}

export function isHostingLimitError(err: unknown): err is HostingLimitError {
  return (
    err instanceof HostingLimitError ||
    (typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      ((err as any).code === 'HOSTING_DAILY_LIMIT_REACHED' ||
        (err as any).code === 'HOSTING_COOLDOWN_ACTIVE'))
  );
}

/**
 * Returns the Kuwait calendar day number (YYYYMMDD integer in UTC+3) for a given epoch timestamp.
 * Matches Firestore Security Rules `kuwaitDayNumber(ts)` exactly.
 */
export function getKuwaitDayNumber(timestampMs: number): number {
  const shifted = new Date(timestampMs + KUWAIT_UTC_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  return year * 10000 + month * 100 + day;
}

/**
 * Returns the UTC epoch milliseconds of the next midnight in Kuwait time (UTC+3).
 */
export function getNextKuwaitMidnightMs(nowMs: number): number {
  const shifted = new Date(nowMs + KUWAIT_UTC_OFFSET_MS);
  const nextMidnightUtcMs = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate() + 1,
    0,
    0,
    0,
    0
  );
  return nextMidnightUtcMs - KUWAIT_UTC_OFFSET_MS;
}

/**
 * Evaluates a user's hosting allowance and cooldown status at a given authoritative timestamp.
 * Works seamlessly for existing or new users with `record === null`.
 */
export function evaluateHostingLimitStatus(
  record: HostingLimitRecord | null | undefined,
  nowMs: number,
  options?: {
    isAdmin?: boolean;
    maxDailyPosts?: number;
    cooldownMs?: number;
    adminExempt?: boolean;
  }
): HostingLimitStatus {
  const maxDailyPosts = options?.maxDailyPosts ?? MAX_DAILY_HOSTED_GAMES;
  const cooldownMs = options?.cooldownMs ?? POSTING_COOLDOWN_MS;
  const adminExempt = options?.adminExempt ?? ADMIN_EXEMPT_FROM_HOSTING_LIMITS;
  const isExempt = Boolean(options?.isAdmin && adminExempt);
  const nextResetAtMs = getNextKuwaitMidnightMs(nowMs);

  if (isExempt) {
    return {
      maxDailyPosts,
      usedToday: 0,
      remainingToday: maxDailyPosts,
      isDailyLimitReached: false,
      isCooldownActive: false,
      cooldownRemainingMs: 0,
      cooldownEndsAtMs: null,
      nextResetAtMs,
      canPublishNow: true,
      isExempt: true,
    };
  }

  if (!record || !Number.isFinite(record.lastPublishedAtMs) || record.lastPublishedAtMs <= 0) {
    return {
      maxDailyPosts,
      usedToday: 0,
      remainingToday: maxDailyPosts,
      isDailyLimitReached: false,
      isCooldownActive: false,
      cooldownRemainingMs: 0,
      cooldownEndsAtMs: null,
      nextResetAtMs,
      canPublishNow: true,
      isExempt: false,
    };
  }

  const recordDay = getKuwaitDayNumber(record.lastPublishedAtMs);
  const currentDay = getKuwaitDayNumber(nowMs);
  const isSameKuwaitDay = recordDay === currentDay;

  const usedToday = isSameKuwaitDay
    ? Math.max(0, Math.min(maxDailyPosts, Math.floor(Number(record.dailyCount) || 0)))
    : 0;
  const remainingToday = Math.max(0, maxDailyPosts - usedToday);
  const isDailyLimitReached = remainingToday <= 0;

  const cooldownEndsAtMs = record.lastPublishedAtMs + cooldownMs;
  const rawCooldownRemaining = cooldownEndsAtMs - nowMs;
  const cooldownRemainingMs =
    rawCooldownRemaining > 0 ? Math.min(cooldownMs, rawCooldownRemaining) : 0;
  const isCooldownActive = !isDailyLimitReached && cooldownRemainingMs > 0;

  return {
    maxDailyPosts,
    usedToday,
    remainingToday,
    isDailyLimitReached,
    isCooldownActive,
    cooldownRemainingMs,
    cooldownEndsAtMs: cooldownRemainingMs > 0 ? cooldownEndsAtMs : null,
    nextResetAtMs,
    canPublishNow: !isDailyLimitReached && !isCooldownActive,
    isExempt: false,
  };
}

/**
 * Computes the next `dailyCount` value for a successful publication at `nowMs`.
 * Throws a typed `HostingLimitError` if the daily limit or cooldown prevents publishing.
 */
export function computeNextHostingLimitWrite(
  record: HostingLimitRecord | null | undefined,
  nowMs: number,
  options?: {
    isAdmin?: boolean;
    maxDailyPosts?: number;
    cooldownMs?: number;
    adminExempt?: boolean;
  }
): { nextDailyCount: number; status: HostingLimitStatus } {
  const status = evaluateHostingLimitStatus(record, nowMs, options);

  if (status.isDailyLimitReached) {
    throw new HostingLimitError(
      'HOSTING_DAILY_LIMIT_REACHED',
      'Daily posting limit reached. Resets at midnight.',
      {
        cooldownRemainingMs: 0,
        nextResetAtMs: status.nextResetAtMs,
        remainingToday: 0,
      }
    );
  }

  if (status.isCooldownActive) {
    throw new HostingLimitError(
      'HOSTING_COOLDOWN_ACTIVE',
      `Post again in ${formatCooldownCountdown(status.cooldownRemainingMs, 'en')}`,
      {
        cooldownRemainingMs: status.cooldownRemainingMs,
        nextResetAtMs: status.nextResetAtMs,
        remainingToday: status.remainingToday,
      }
    );
  }

  const nextDailyCount = status.usedToday + 1;
  return { nextDailyCount, status };
}

const ARABIC_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'] as const;

export function toArabicDigits(input: string | number): string {
  return String(input).replace(/\d/g, (digit) => ARABIC_DIGITS[Number(digit)] ?? digit);
}

/**
 * Formats cooldown remaining time as `m:ss` (e.g. `3:42` in English, `٣:٤٢` in Arabic).
 */
export function formatCooldownCountdown(remainingMs: number, language: 'en' | 'ar' = 'en'): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const formatted = `${minutes}:${seconds.toString().padStart(2, '0')}`;
  return language === 'ar' ? toArabicDigits(formatted) : formatted;
}

export function getRemainingAllowanceText(
  remainingToday: number,
  maxDailyPosts: number,
  language: 'en' | 'ar'
): string {
  if (language === 'ar') {
    return `متبقي ${toArabicDigits(remainingToday)} من ${toArabicDigits(maxDailyPosts)} منشورات اليوم`;
  }
  return `${remainingToday} of ${maxDailyPosts} posts remaining today`;
}

export function getCooldownCountdownText(remainingMs: number, language: 'en' | 'ar'): string {
  const countdown = formatCooldownCountdown(remainingMs, language);
  if (language === 'ar') {
    return `تقدر تنشر مرة ثانية بعد ${countdown}`;
  }
  return `Post again in ${countdown}`;
}

export function getDailyLimitReachedText(language: 'en' | 'ar'): string {
  if (language === 'ar') {
    return 'وصلت للحد اليومي للنشر. يتجدد الساعة ١٢ بالليل.';
  }
  return 'Daily posting limit reached. Resets at midnight.';
}

/**
 * Fetches trusted server time from `/api/time` and computes the local clock offset
 * (`serverTimeMs - clientTimeMs`) so UI countdowns and midnight resets resist local clock tampering.
 */
export async function fetchAuthoritativeServerTimeOffset(): Promise<number> {
  if (typeof fetch !== 'function') return 0;
  try {
    const startMs = Date.now();
    const res = await fetch('/api/time', {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    const endMs = Date.now();
    if (!res.ok) return 0;
    const data = (await res.json()) as { serverTimeMs?: number };
    if (typeof data?.serverTimeMs !== 'number' || !Number.isFinite(data.serverTimeMs)) {
      return 0;
    }
    const clientMidpointMs = Math.round((startMs + endMs) / 2);
    return data.serverTimeMs - clientMidpointMs;
  } catch {
    return 0;
  }
}
