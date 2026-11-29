/**
 * Structured Redacting Logger & Safe Error Sanitizer (SEC-20)
 *
 * Runtime-agnostic (Express/Node.js, Cloudflare Pages Functions, and Browser).
 * Guarantees:
 * - Emits structured JSON log records with severity level, timestamp, component, and request correlation ID.
 * - Recursively redacts passwords, API keys, Bearer/JWT tokens, OAuth secrets, cookies, private keys,
 *   raw base64 booking documents, support message bodies, and unnecessary PII (emails/phones).
 * - Suppresses stack traces and internal implementation details in production HTTP error responses.
 */

export type LogSeverity = 'debug' | 'info' | 'warn' | 'error';

export interface StructuredLogEntry {
  timestamp: string;
  severity: LogSeverity;
  component: string;
  event: string;
  requestId?: string;
  meta?: Record<string, unknown>;
}

export type LogSink = (severity: LogSeverity, serialized: string, entry: StructuredLogEntry) => void;

const SEVERITY_ORDER: Record<LogSeverity, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

const SECRET_KEY_RE =
  /(pass(word|wd)?|pwd|secret|token|authorization|cookie|set-cookie|api[_-]?key|private[_-]?key|client[_-]?secret|credential|session|bypasstoken|x-api-key|signing[_-]?key|service[_-]?account)/i;

const PAYLOAD_KEY_RE =
  /^(filebase64|imagebase64|base64|inlinedata|dataurl|attachmentdata|rawpayload|documentbase64|buffer)$/i;

const CONTENT_KEY_RE =
  /^(messagecontent|html|emailhtml|bodyhtml|rawtext|providerresponse|attachments|ticketdescription)$/i;

const EMAIL_KEY_RE =
  /(^email$|useremail|recipient|recipientuser|toaddress|fromaddress|replyto|replytoaddress|supportinbox)/i;

const PHONE_KEY_RE = /(phone|phonenumber|wamdphone|mobile|civilid)/i;

const EMAIL_INLINE_RE = /\b([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24})\b/g;

export function maskEmailAddress(email: string): string {
  const trimmed = email.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0 || atIdx === trimmed.length - 1) return '[REDACTED_EMAIL]';
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const dotIdx = domain.lastIndexOf('.');
  const maskedLocal = local.length <= 2 ? `${local[0]}***` : `${local.slice(0, 2)}***`;
  if (dotIdx <= 0) return `${maskedLocal}@***`;
  const domainName = domain.slice(0, dotIdx);
  const tld = domain.slice(dotIdx);
  const maskedDomain = domainName.length <= 2 ? `${domainName[0]}***` : `${domainName[0]}***${domainName.slice(-1)}`;
  return `${maskedLocal}@${maskedDomain}${tld}`;
}

export function maskPhoneNumber(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) return '[REDACTED_PHONE]';
  return `***${digits.slice(-4)}`;
}

/**
 * Redacts credentials, tokens, API keys, private keys, raw base64/data URLs, and emails from free-form text.
 */
export function redactSensitiveString(input: string): string {
  if (typeof input !== 'string' || !input) return '';

  let out = input;

  // PEM private key blocks
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]'
  );

  // Authorization header values (Bearer, Basic, Zoho-oauthtoken)
  out = out.replace(/\b(Bearer|Basic|Zoho-oauthtoken)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED_TOKEN]');

  // JWT tokens (3 base64url segments starting with eyJ)
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');

  // Google API keys (AIza...)
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_API_KEY]');

  // Common provider secret prefixes (sk-, ghp_, gho_, xoxb-, etc.)
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[po]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g, '[REDACTED_SECRET]');

  // Query string credentials (?key=..., &access_token=..., &refresh_token=..., &client_secret=...)
  out = out.replace(
    /([?&](?:key|api_key|apikey|token|id_token|access_token|refresh_token|client_secret|secret|password)=)[^&\s"'<>]+/gi,
    '$1[REDACTED]'
  );

  // Embedded base64 data URLs
  out = out.replace(/data:[a-z0-9/+.-]+;base64,[A-Za-z0-9+/=\s]{16,}/gi, '[REDACTED_DATA_URL]');

  // Very long raw base64 blobs (> 200 uninterrupted base64 characters)
  out = out.replace(/[A-Za-z0-9+/=]{200,}/g, '[REDACTED_BASE64]');

  // Inline email addresses
  out = out.replace(EMAIL_INLINE_RE, (match) => maskEmailAddress(match));

  return out;
}

export interface RedactOptions {
  maxDepth?: number;
  includeErrorStack?: boolean;
}

function redactInternal(
  value: unknown,
  depth: number,
  maxDepth: number,
  seen: WeakSet<object>,
  includeErrorStack: boolean
): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    const truncated = value.length > 2000 ? `${value.slice(0, 500)}...[TRUNCATED:${value.length}]` : value;
    return redactSensitiveString(truncated);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (typeof value === 'function' || typeof value === 'symbol') {
    return '[UNSERIALIZABLE]';
  }

  if (depth >= maxDepth) {
    return '[MAX_DEPTH_REACHED]';
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value instanceof Error) {
    const sanitizedError: Record<string, unknown> = {
      name: value.name || 'Error',
      message: redactSensitiveString(value.message || 'Unknown error')
    };
    const anyErr = value as unknown as Record<string, unknown>;
    if (typeof anyErr.code === 'string' || typeof anyErr.code === 'number') {
      sanitizedError.code = anyErr.code;
    }
    if (typeof anyErr.status === 'number') {
      sanitizedError.status = anyErr.status;
    }
    if (includeErrorStack && typeof value.stack === 'string') {
      sanitizedError.stack = redactSensitiveString(value.stack);
    }
    return sanitizedError;
  }

  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '[CIRCULAR]';
    }
    seen.add(value);

    if (Array.isArray(value)) {
      const limit = Math.min(value.length, 50);
      const out: unknown[] = [];
      for (let i = 0; i < limit; i++) {
        out.push(redactInternal(value[i], depth + 1, maxDepth, seen, includeErrorStack));
      }
      if (value.length > limit) {
        out.push(`[TRUNCATED_ITEMS:${value.length - limit}]`);
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    for (const [key, rawVal] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
        continue;
      }
      if (PAYLOAD_KEY_RE.test(key)) {
        out[key] = '[REDACTED_PAYLOAD]';
        continue;
      }
      if (CONTENT_KEY_RE.test(key)) {
        out[key] = '[REDACTED_CONTENT]';
        continue;
      }
      if (EMAIL_KEY_RE.test(key) && typeof rawVal === 'string') {
        out[key] = maskEmailAddress(rawVal);
        continue;
      }
      if (PHONE_KEY_RE.test(key) && typeof rawVal === 'string') {
        out[key] = maskPhoneNumber(rawVal);
        continue;
      }
      out[key] = redactInternal(rawVal, depth + 1, maxDepth, seen, includeErrorStack);
    }
    return out;
  }

  return String(value);
}

/**
 * Recursively redacts sensitive fields and credential/PII patterns from arbitrary objects,
 * request bodies, or error payloads.
 */
export function redactSensitiveData(value: unknown, options: RedactOptions = {}): unknown {
  const maxDepth = options.maxDepth ?? 8;
  const includeErrorStack = options.includeErrorStack ?? false;
  return redactInternal(value, 0, maxDepth, new WeakSet<object>(), includeErrorStack);
}

/**
 * Extracts a safe request correlation ID from an incoming header or generates a fresh one.
 */
export function getOrCreateRequestId(incomingHeader?: string | string[] | null): string {
  const candidate = Array.isArray(incomingHeader) ? incomingHeader[0] : incomingHeader;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (REQUEST_ID_RE.test(trimmed)) {
      return trimmed;
    }
  }
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  }
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Builds a safe, production-hardened HTTP error JSON payload.
 * Never leaks stack traces, internal paths, provider response bodies, or secret values.
 */
export function createSafeHttpErrorPayload(options: {
  code: string;
  message: string;
  requestId?: string;
  retryAfterSeconds?: number;
  errorAr?: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    success: false,
    code: options.code,
    error: redactSensitiveString(options.message)
  };
  if (options.errorAr) {
    payload.errorAr = options.errorAr;
  }
  if (options.requestId) {
    payload.requestId = options.requestId;
  }
  if (typeof options.retryAfterSeconds === 'number' && options.retryAfterSeconds > 0) {
    payload.retryAfterSeconds = options.retryAfterSeconds;
  }
  return payload;
}

function defaultSink(severity: LogSeverity, serialized: string): void {
  if (severity === 'error') {
    console.error(serialized);
  } else if (severity === 'warn') {
    console.warn(serialized);
  } else if (severity === 'debug') {
    console.debug(serialized);
  } else {
    console.info(serialized);
  }
}

export interface SecureLoggerOptions {
  component: string;
  minLevel?: LogSeverity;
  isProduction?: boolean;
  sink?: LogSink;
}

export class SecureLogger {
  private readonly component: string;
  private readonly minLevel: LogSeverity;
  private readonly isProduction: boolean;
  private readonly sink: LogSink;

  constructor(options: SecureLoggerOptions) {
    this.component = options.component;
    this.isProduction =
      options.isProduction ??
      (typeof process !== 'undefined' && process.env?.NODE_ENV === 'production');
    this.minLevel = options.minLevel ?? (this.isProduction ? 'info' : 'debug');
    this.sink = options.sink ?? defaultSink;
  }

  private emit(
    severity: LogSeverity,
    event: string,
    meta?: Record<string, unknown>,
    requestId?: string
  ): StructuredLogEntry | null {
    if (SEVERITY_ORDER[severity] < SEVERITY_ORDER[this.minLevel]) {
      return null;
    }

    const sanitizedMeta = meta
      ? (redactSensitiveData(meta, { includeErrorStack: !this.isProduction }) as Record<string, unknown>)
      : undefined;

    const entry: StructuredLogEntry = {
      timestamp: new Date().toISOString(),
      severity,
      component: this.component,
      event: redactSensitiveString(event),
      ...(requestId ? { requestId } : {}),
      ...(sanitizedMeta && Object.keys(sanitizedMeta).length > 0 ? { meta: sanitizedMeta } : {})
    };

    const serialized = JSON.stringify(entry);
    this.sink(severity, serialized, entry);
    return entry;
  }

  debug(event: string, meta?: Record<string, unknown>, requestId?: string): StructuredLogEntry | null {
    return this.emit('debug', event, meta, requestId);
  }

  info(event: string, meta?: Record<string, unknown>, requestId?: string): StructuredLogEntry | null {
    return this.emit('info', event, meta, requestId);
  }

  warn(event: string, meta?: Record<string, unknown>, requestId?: string): StructuredLogEntry | null {
    return this.emit('warn', event, meta, requestId);
  }

  error(event: string, meta?: Record<string, unknown>, requestId?: string): StructuredLogEntry | null {
    return this.emit('error', event, meta, requestId);
  }
}

export function createSecureLogger(
  component: string,
  options: Omit<SecureLoggerOptions, 'component'> = {}
): SecureLogger {
  return new SecureLogger({ component, ...options });
}
