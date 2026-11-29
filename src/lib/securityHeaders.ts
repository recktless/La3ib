/**
 * HTTP Security Headers & Tailored Content-Security-Policy (SEC-13)
 *
 * Shared across Node.js Express (`server.ts`) and verified against Cloudflare Pages
 * (`public/_headers`) so both production and local/preview runtimes enforce strict,
 * non-wildcard browser defenses without breaking Firebase Auth, Firestore, Firebase
 * Storage, Google Maps JS/Places, Google Fonts, or AI Studio preview framing.
 */

export interface SecurityHeaderOptions {
  /** Production mode enforces HSTS, `X-Frame-Options: DENY`, `frame-ancestors 'none'`, and `upgrade-insecure-requests`. */
  isProduction: boolean;
  /** Allows AI Studio preview iframe framing only in non-production preview/dev environments. */
  allowPreviewFraming?: boolean;
  /** Whether the current HTTP request arrived over HTTPS (controls HSTS emission in Express). */
  isHttps?: boolean;
  /** True for JSON/API routes (uses stricter API CSP `default-src 'none'; frame-ancestors 'none'`). */
  isApiRoute?: boolean;
}

export const PERMISSIONS_POLICY_VALUE =
  'camera=(), microphone=(), geolocation=(self), payment=(), usb=(), interest-cohort=()';

export const HSTS_HEADER_VALUE = 'max-age=31536000; includeSubDomains; preload';

export const REFERRER_POLICY_VALUE = 'strict-origin-when-cross-origin';

/**
 * Builds a tailored, non-wildcard Content-Security-Policy for La3ib web pages.
 * Explicitly enumerates every required third-party origin:
 * - Firebase Auth / Identity Toolkit / Secure Token / Auth handler iframe
 * - Cloud Firestore & Firebase Storage
 * - Google Maps JavaScript API & Places API
 * - Google Fonts (Cairo & Inter)
 * - Trusted avatar & venue image origins
 */
export function buildPageContentSecurityPolicy(options: {
  isProduction: boolean;
  allowPreviewFraming?: boolean;
}): string {
  const { isProduction, allowPreviewFraming = !isProduction } = options;

  const scriptSrc = [
    "'self'",
    "'unsafe-inline'",
    'https://apis.google.com',
    'https://accounts.google.com',
    'https://maps.googleapis.com',
    'https://www.gstatic.com',
    'https://www.google.com'
  ];

  const styleSrc = ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'];

  const fontSrc = ["'self'", 'https://fonts.gstatic.com', 'data:'];

  const imgSrc = [
    "'self'",
    'data:',
    'blob:',
    'https://firebasestorage.googleapis.com',
    'https://storage.googleapis.com',
    'https://lh3.googleusercontent.com',
    'https://*.googleusercontent.com',
    'https://maps.googleapis.com',
    'https://maps.gstatic.com',
    'https://*.ggpht.com',
    'https://images.unsplash.com'
  ];

  const connectSrc = [
    "'self'",
    'https://la3ibkw.com',
    'https://www.la3ibkw.com',
    'https://identitytoolkit.googleapis.com',
    'https://securetoken.googleapis.com',
    'https://firestore.googleapis.com',
    'https://firebasestorage.googleapis.com',
    'https://www.googleapis.com',
    'https://apis.google.com',
    'https://maps.googleapis.com',
    'https://places.googleapis.com',
    'https://*.firebaseio.com',
    'wss://*.firebaseio.com'
  ];

  if (!isProduction) {
    connectSrc.push('http://localhost:3000', 'http://127.0.0.1:3000', 'ws://localhost:3000', 'ws://127.0.0.1:3000');
  }

  const frameSrc = [
    "'self'",
    'https://influential-odyssey-hggh3.firebaseapp.com',
    'https://influential-odyssey-hggh3.web.app',
    'https://accounts.google.com',
    'https://apis.google.com'
  ];

  const frameAncestors =
    isProduction && !allowPreviewFraming
      ? ["'none'"]
      : ["'self'", 'https://aistudio.google.com', 'https://*.googleusercontent.com'];

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    `frame-ancestors ${frameAncestors.join(' ')}`,
    `script-src ${scriptSrc.join(' ')}`,
    `style-src ${styleSrc.join(' ')}`,
    `font-src ${fontSrc.join(' ')}`,
    `img-src ${imgSrc.join(' ')}`,
    `connect-src ${connectSrc.join(' ')}`,
    `frame-src ${frameSrc.join(' ')}`,
    "worker-src 'self' blob:"
  ];

  if (isProduction) {
    directives.push('upgrade-insecure-requests');
  }

  return directives.join('; ');
}

export const API_CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/**
 * Returns the complete map of HTTP security headers for a response.
 */
export function buildSecurityHeaders(options: SecurityHeaderOptions): Record<string, string> {
  const { isProduction, allowPreviewFraming = !isProduction, isHttps = isProduction, isApiRoute = false } = options;

  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': REFERRER_POLICY_VALUE,
    'Permissions-Policy': PERMISSIONS_POLICY_VALUE,
    'Content-Security-Policy': isApiRoute
      ? API_CONTENT_SECURITY_POLICY
      : buildPageContentSecurityPolicy({ isProduction, allowPreviewFraming })
  };

  if (isApiRoute || (isProduction && !allowPreviewFraming)) {
    headers['X-Frame-Options'] = 'DENY';
  }

  if (isProduction || isHttps) {
    headers['Strict-Transport-Security'] = HSTS_HEADER_VALUE;
  }

  return headers;
}
