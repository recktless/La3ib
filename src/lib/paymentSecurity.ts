/**
 * Payment Integrity & Game Lifecycle Consistency Helpers (SEC-12, SEC-16)
 *
 * Shared across frontend payment functions, backend admin payment updates, and tests.
 * Clearly distinguishes non-gateway manual/admin adjustments from verified payment gateway settlement
 * (La3ib does not currently connect to a live payment gateway).
 */

import { isGameActionableNow, isGameExpiredKuwait } from './gameLifecycle';
import type { Game, PaymentStatus } from '../types';

export type CanonicalPaymentStatus =
  | 'unpaid'
  | 'pending'
  | 'paid'
  | 'refunded'
  | 'failed'
  | 'cancelled';

export type PaymentVerificationSource =
  | 'none'
  | 'free_game'
  | 'admin_manual_adjustment';

export const CANONICAL_PAYMENT_STATUSES: readonly CanonicalPaymentStatus[] = [
  'unpaid',
  'pending',
  'paid',
  'refunded',
  'failed',
  'cancelled'
] as const;

export const ADMIN_ALLOWED_PAYMENT_TARGETS: readonly CanonicalPaymentStatus[] = [
  'unpaid',
  'pending',
  'paid',
  'refunded',
  'failed',
  'cancelled'
] as const;

export function normalizePaymentStatus(status: unknown): CanonicalPaymentStatus | null {
  if (typeof status !== 'string') return null;
  const lowered = status.trim().toLowerCase();
  if ((CANONICAL_PAYMENT_STATUSES as readonly string[]).includes(lowered)) {
    return lowered as CanonicalPaymentStatus;
  }
  return null;
}

/**
 * Evaluates whether a game is locked for regular player/host payment mutations (SEC-16).
 * Matches SEC-02 `isGameActionable` fail-closed semantics:
 * Cancelled, Completed, moderated, malformed/missing schedule, or Kuwait-time expired games are locked.
 */
export function isGameLockedForPaymentMutations(
  game: (Partial<Game> & { endAt?: unknown; moderated?: boolean }) | null | undefined,
  now: Date = new Date()
): boolean {
  if (!game) return true;
  if (game.status === 'Cancelled' || game.status === 'Completed') return true;
  if (game.moderated === true) return true;
  if (game.status && !['Open', 'Almost Full', 'Full'].includes(game.status)) return true;
  const nowMs = now.getTime();
  if (!isGameActionableNow(game, nowMs)) return true;
  return isGameExpiredKuwait(game, nowMs);
}

/**
 * Validates whether a regular player (non-admin) may transition their own payment record.
 * Players can NEVER self-mark `'paid'` or `'refunded'`.
 * Free-game leave transition (`amountKWD === 0 && paid -> cancelled`) is allowed ONLY when leaving.
 */
export function canPlayerTransitionPayment(params: {
  fromStatus: PaymentStatus | string;
  toStatus: PaymentStatus | string;
  amountKWD: number;
  isLeavingGame?: boolean;
}): { allowed: boolean; reason?: string } {
  const from = normalizePaymentStatus(params.fromStatus);
  const to = normalizePaymentStatus(params.toStatus);

  if (!from || !to) {
    return { allowed: false, reason: 'Invalid payment status value.' };
  }

  if (to === 'paid' || to === 'refunded') {
    return {
      allowed: false,
      reason: 'Players cannot directly mark payments as paid or refunded. Authorized verification is required.'
    };
  }

  if (from === 'unpaid' && (to === 'pending' || to === 'cancelled')) {
    return { allowed: true };
  }
  if (from === 'pending' && (to === 'failed' || to === 'cancelled')) {
    return { allowed: true };
  }
  if ((from === 'failed' || from === 'cancelled') && to === 'pending') {
    return { allowed: true };
  }
  if (from === 'paid' && to === 'cancelled' && params.amountKWD === 0 && params.isLeavingGame) {
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: `Payment status transition from "${from}" to "${to}" is not permitted for players.`
  };
}

/**
 * Validates an administrator manual payment adjustment / refund transition (SEC-12, SEC-16).
 * Prevents marking a payment as `'paid'` on a Cancelled or moderated game, while permitting
 * refunds and cancellations on terminal/cancelled/expired games for post-game resolution.
 */
export function canAdminTransitionPayment(params: {
  fromStatus: PaymentStatus | string;
  toStatus: PaymentStatus | string;
  gameStatus: string;
  gameModerated?: boolean;
}): { allowed: boolean; reason?: string } {
  const from = normalizePaymentStatus(params.fromStatus);
  const to = normalizePaymentStatus(params.toStatus);

  if (!from || !to) {
    return { allowed: false, reason: 'Invalid payment status value.' };
  }

  if (from === to) {
    return { allowed: false, reason: `Payment is already in "${to}" state.` };
  }

  if (to === 'paid' && (params.gameStatus === 'Cancelled' || params.gameModerated === true)) {
    return {
      allowed: false,
      reason: 'Cannot mark a payment as paid for a cancelled or moderated game.'
    };
  }

  if (to === 'refunded' && from !== 'paid') {
    return {
      allowed: false,
      reason: 'Only a paid record can be transitioned to refunded.'
    };
  }

  return { allowed: true };
}

/**
 * Validates optional host-supplied payment link URL (HTTPS only, bounded length, no JS/data URIs).
 */
export function isValidPaymentLinkUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 500 || /[\s\u0000-\u001f]/.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname) && parsed.hostname.includes('.');
  } catch {
    return false;
  }
}
