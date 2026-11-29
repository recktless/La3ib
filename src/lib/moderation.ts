/**
 * Content Moderation & Anti-Spam Rate Limiting Helpers (English, Arabic, Arabizi)
 */

import { moderateText } from './contentModeration';

export interface ContentModerationCheckResult {
  isValid: boolean;
  violationReason?: string;
}

const EXTRA_PROHIBITED_PATTERNS: RegExp[] = [
  /f[\*._\-\s]*u?[\*._\-\s]*c[\*._\-\s]*k/i,
  /\bk[\*._\-\s]*s[\*._\-\s]*o[\*._\-\s]*m[\*._\-\s]*k\b/i,
  /\bsharmout[ae]?\b/i
];

export function checkContentModeration(text: string): ContentModerationCheckResult {
  if (!text || !text.trim()) {
    return { isValid: true };
  }

  const base = moderateText(text);
  if (!base.allowed) {
    return {
      isValid: false,
      violationReason: base.explanationEn || base.reason || 'Content violates community guidelines.'
    };
  }

  for (const pattern of EXTRA_PROHIBITED_PATTERNS) {
    if (pattern.test(text)) {
      return {
        isValid: false,
        violationReason: "Your message contains language that violates La3ib's community safety guidelines."
      };
    }
  }

  return { isValid: true };
}

interface AntiSpamState {
  timestamps: number[];
  lastMessage?: string;
  lastTimestamp?: number;
}

const antiSpamStore = new Map<string, AntiSpamState>();

export function resetAntiSpamRateLimiter(): void {
  antiSpamStore.clear();
}

export function checkAntiSpamRateLimit(
  userId: string,
  messageText: string,
  now: number = Date.now()
): ContentModerationCheckResult {
  if (!userId) return { isValid: true };

  const state = antiSpamStore.get(userId) || { timestamps: [] };
  const windowStart = now - 10_000;
  state.timestamps = state.timestamps.filter((t) => t > windowStart);

  if (state.timestamps.length >= 5) {
    antiSpamStore.set(userId, state);
    return {
      isValid: false,
      violationReason: 'You are sending messages too quickly. Please wait a few seconds before trying again.'
    };
  }

  const normalized = messageText.trim().toLowerCase();
  if (state.lastMessage === normalized && state.lastTimestamp && now - state.lastTimestamp < 5_000) {
    antiSpamStore.set(userId, state);
    return {
      isValid: false,
      violationReason: 'Please avoid sending duplicate messages.'
    };
  }

  state.timestamps.push(now);
  state.lastMessage = normalized;
  state.lastTimestamp = now;
  antiSpamStore.set(userId, state);

  return { isValid: true };
}
