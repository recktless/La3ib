/**
 * Google Maps Client API Key Configuration Helper (SEC-18)
 *
 * Security Guarantees:
 * - Zero hardcoded production Google Maps API keys in source code or client bundles.
 * - Reads strictly from `VITE_GOOGLE_MAPS_API_KEY` (intended to be an HTTP-referrer & API-restricted browser key).
 * - Rejects empty strings and placeholder tokens so missing keys fail safely with a clean fallback UI.
 * - Never logs the API key value.
 */

const PLACEHOLDER_KEY_PATTERNS: readonly RegExp[] = [
  /^your[_-]/i,
  /^replace[_-]/i,
  /^placeholder/i,
  /^changeme/i,
  /^undefined$/i,
  /^null$/i,
  /^<.*>$/
];

/**
 * Validates and normalizes a raw Google Maps browser API key string.
 * Returns empty string if unset or a placeholder.
 */
export function resolveGoogleMapsApiKey(rawKey?: string | null): string {
  if (typeof rawKey !== 'string') return '';
  const trimmed = rawKey.trim();
  if (!trimmed || trimmed.length < 10) return '';
  if (PLACEHOLDER_KEY_PATTERNS.some((re) => re.test(trimmed))) return '';
  return trimmed;
}

/**
 * Dynamically resolves the configured browser Google Maps API key from Vite env (or Node test env).
 * Never falls back to any hardcoded key.
 */
export function getGoogleMapsApiKey(overrideKey?: string): string {
  if (overrideKey !== undefined) {
    return resolveGoogleMapsApiKey(overrideKey);
  }

  let viteKey: string | undefined;
  try {
    viteKey = (import.meta as any)?.env?.VITE_GOOGLE_MAPS_API_KEY;
  } catch {
    viteKey = undefined;
  }

  const processKey =
    typeof process !== 'undefined' && process.env
      ? process.env.VITE_GOOGLE_MAPS_API_KEY
      : undefined;

  return resolveGoogleMapsApiKey(viteKey ?? processKey);
}

export function isGoogleMapsKeyConfigured(overrideKey?: string): boolean {
  return getGoogleMapsApiKey(overrideKey).length > 0;
}
