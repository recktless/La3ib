/**
 * Server-Side Rate Limiting & Concurrency Guard (SEC-09)
 *
 * Designed for Denial-of-Wallet protection on expensive APIs (e.g., `/api/extract-booking`)
 * and abuse prevention on notification routes (`/api/support/notify`).
 *
 * Security Guarantees:
 * - Primary quota keyed strictly on cryptographically verified Firebase UID (cannot be spoofed by another user).
 * - Secondary quota keyed on trusted client IP (defends against multi-account abuse from a single source).
 * - Atomic in-flight concurrency guard prevents parallel request bursts from bypassing counters.
 * - Pluggable storage adapter supports:
 *   1. `InMemoryRateLimitStore` (atomic within a Node.js process / edge isolate)
 *   2. `CloudflareKvRateLimitStore` (shared persistence when Cloudflare Pages KV binding `RATE_LIMIT_KV` is bound)
 *   3. `FirestoreRestRateLimitStore` (shared persistence when `FIREBASE_SERVICE_ACCOUNT_JSON` is configured)
 * - Returns HTTP 429 metadata + accurate `Retry-After` seconds when exceeded.
 */

import {
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_FIRESTORE_DATABASE_ID,
  getFirestoreRestBaseUrl,
  getGoogleServiceAccountAccessToken,
  parseServiceAccountJson
} from './serverAuth';

export interface RateLimitCounterState {
  count: number;
  resetAtMs: number;
}

export interface RateLimitStore {
  readonly kind: 'memory' | 'cloudflare_kv' | 'firestore_rest';
  increment(key: string, windowMs: number, nowMs: number): Promise<RateLimitCounterState>;
  resetForTests?(): void;
}

export interface CloudflareKvNamespaceLike {
  get(key: string, type?: 'text' | 'json'): Promise<any>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

/**
 * In-memory atomic sliding/fixed-window store.
 * Safe against concurrent bursts within a single Node process or Cloudflare Worker isolate.
 */
export class InMemoryRateLimitStore implements RateLimitStore {
  readonly kind = 'memory' as const;
  private readonly buckets = new Map<string, RateLimitCounterState>();
  private readonly maxEntries: number;

  constructor(maxEntries = 10_000) {
    this.maxEntries = maxEntries;
  }

  async increment(key: string, windowMs: number, nowMs: number): Promise<RateLimitCounterState> {
    const existing = this.buckets.get(key);
    let next: RateLimitCounterState;

    if (!existing || existing.resetAtMs <= nowMs) {
      next = { count: 1, resetAtMs: nowMs + windowMs };
    } else {
      next = { count: existing.count + 1, resetAtMs: existing.resetAtMs };
    }

    this.buckets.set(key, next);
    if (this.buckets.size > this.maxEntries) {
      this.prune(nowMs);
    }
    return next;
  }

  private prune(nowMs: number): void {
    for (const [k, v] of this.buckets.entries()) {
      if (v.resetAtMs <= nowMs) {
        this.buckets.delete(k);
      }
    }
    // If still oversized, evict oldest insertion entries
    while (this.buckets.size > this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (!oldestKey) break;
      this.buckets.delete(oldestKey);
    }
  }

  resetForTests(): void {
    this.buckets.clear();
  }
}

/**
 * Cloudflare Pages KV-backed persistent rate-limit store.
 * Note: Cloudflare KV is eventually consistent across edge PoPs; combine with the local
 * in-flight concurrency guard and per-isolate memory tracking for best protection.
 */
export class CloudflareKvRateLimitStore implements RateLimitStore {
  readonly kind = 'cloudflare_kv' as const;
  private readonly kv: CloudflareKvNamespaceLike;
  private readonly fallback = new InMemoryRateLimitStore(2000);

  constructor(kv: CloudflareKvNamespaceLike) {
    this.kv = kv;
  }

  async increment(key: string, windowMs: number, nowMs: number): Promise<RateLimitCounterState> {
    const bucketId = Math.floor(nowMs / windowMs);
    const kvKey = `rl:${key}:${bucketId}`;
    const resetAtMs = (bucketId + 1) * windowMs;
    const ttlSeconds = Math.max(60, Math.ceil((resetAtMs - nowMs) / 1000) + 15);

    // Always increment local atomic counter too so concurrent bursts in the same isolate are caught immediately
    const localState = await this.fallback.increment(kvKey, Math.max(1000, resetAtMs - nowMs), nowMs);

    try {
      const raw = await this.kv.get(kvKey, 'text');
      const remoteCount = raw ? Number.parseInt(String(raw), 10) : 0;
      const mergedCount = Math.max(Number.isFinite(remoteCount) ? remoteCount + 1 : 1, localState.count);
      await this.kv.put(kvKey, String(mergedCount), { expirationTtl: ttlSeconds });
      return { count: mergedCount, resetAtMs };
    } catch {
      return localState;
    }
  }

  resetForTests(): void {
    this.fallback.resetForTests();
  }
}

/**
 * Persistent Firestore REST rate-limit store using service-account credentials against
 * the named La3ib Firestore database (`ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d`).
 * Uses Firestore `:commit` fieldTransform `increment` for atomic server-side increments.
 */
export class FirestoreRestRateLimitStore implements RateLimitStore {
  readonly kind = 'firestore_rest' as const;
  private readonly serviceAccountJson: string;
  private readonly projectId: string;
  private readonly databaseId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly localShadow = new InMemoryRateLimitStore(2000);

  constructor(options: {
    serviceAccountJson: string;
    projectId?: string;
    databaseId?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.serviceAccountJson = options.serviceAccountJson;
    this.projectId = options.projectId || DEFAULT_FIREBASE_PROJECT_ID;
    this.databaseId = options.databaseId || DEFAULT_FIRESTORE_DATABASE_ID;
    this.fetchImpl = options.fetchImpl || fetch;
  }

  async increment(key: string, windowMs: number, nowMs: number): Promise<RateLimitCounterState> {
    const bucketId = Math.floor(nowMs / windowMs);
    const resetAtMs = (bucketId + 1) * windowMs;
    const safeDocId = `${key}_${bucketId}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120);
    const localState = await this.localShadow.increment(safeDocId, Math.max(1000, resetAtMs - nowMs), nowMs);

    try {
      const creds = parseServiceAccountJson(this.serviceAccountJson);
      if (!creds) return localState;
      const accessToken = await getGoogleServiceAccountAccessToken(
        creds,
        ['https://www.googleapis.com/auth/datastore'],
        this.fetchImpl
      );
      if (!accessToken) return localState;

      const baseDocsUrl = getFirestoreRestBaseUrl(this.projectId, this.databaseId);
      const docPath = `projects/${this.projectId}/databases/${this.databaseId}/documents/rateLimits/${safeDocId}`;
      const commitUrl = `${baseDocsUrl.replace(/\/documents$/, '/documents:commit')}`;

      const commitRes = await this.fetchImpl(commitUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          writes: [
            {
              transform: {
                document: docPath,
                fieldTransforms: [
                  {
                    fieldPath: 'count',
                    increment: { integerValue: '1' }
                  }
                ]
              }
            }
          ]
        })
      });

      if (!commitRes.ok) return localState;
      const commitJson = (await commitRes.json()) as {
        writeResults?: Array<{ transformResults?: Array<{ integerValue?: string }> }>;
      };
      const rawCount = commitJson.writeResults?.[0]?.transformResults?.[0]?.integerValue;
      const parsedCount = rawCount ? Number.parseInt(rawCount, 10) : NaN;
      if (Number.isFinite(parsedCount) && parsedCount > 0) {
        return { count: Math.max(parsedCount, localState.count), resetAtMs };
      }
      return localState;
    } catch {
      return localState;
    }
  }

  resetForTests(): void {
    this.localShadow.resetForTests();
  }
}

export interface RateLimitRuleConfig {
  /** Primary per-UID short-window limit (burst protection) */
  uidWindowMax: number;
  uidWindowMs: number;
  /** Primary per-UID daily limit (Denial-of-Wallet cap) */
  uidDailyMax: number;
  uidDailyMs: number;
  /** Secondary per-IP short-window limit */
  ipWindowMax: number;
  ipWindowMs: number;
  /** Secondary per-IP daily limit */
  ipDailyMax: number;
  ipDailyMs: number;
  /** Atomic in-flight concurrency caps */
  maxConcurrentPerUid: number;
  maxConcurrentPerIp: number;
}

export const DEFAULT_BOOKING_EXTRACTION_LIMITS: RateLimitRuleConfig = {
  uidWindowMax: 5,
  uidWindowMs: 5 * 60 * 1000, // 5 extractions per 5 minutes per user
  uidDailyMax: 15,
  uidDailyMs: 24 * 60 * 60 * 1000, // 15 extractions per 24 hours per user
  ipWindowMax: 12,
  ipWindowMs: 5 * 60 * 1000, // 12 extractions per 5 minutes per IP
  ipDailyMax: 40,
  ipDailyMs: 24 * 60 * 60 * 1000, // 40 extractions per 24 hours per IP
  maxConcurrentPerUid: 1,
  maxConcurrentPerIp: 3
};

export const DEFAULT_SUPPORT_NOTIFY_LIMITS: RateLimitRuleConfig = {
  uidWindowMax: 10,
  uidWindowMs: 5 * 60 * 1000,
  uidDailyMax: 50,
  uidDailyMs: 24 * 60 * 60 * 1000,
  ipWindowMax: 25,
  ipWindowMs: 5 * 60 * 1000,
  ipDailyMax: 120,
  ipDailyMs: 24 * 60 * 60 * 1000,
  maxConcurrentPerUid: 2,
  maxConcurrentPerIp: 5
};

export type RateLimitCheckResult =
  | {
      allowed: true;
      remainingUidWindow: number;
      remainingUidDaily: number;
      resetAtMs: number;
      storeKind: RateLimitStore['kind'];
      release: () => void;
    }
  | {
      allowed: false;
      statusCode: 429;
      code: 'RATE_LIMIT_UID_WINDOW' | 'RATE_LIMIT_UID_DAILY' | 'RATE_LIMIT_IP_WINDOW' | 'RATE_LIMIT_IP_DAILY' | 'CONCURRENT_REQUEST_LIMIT';
      scope: 'uid' | 'ip' | 'concurrency';
      retryAfterSeconds: number;
      error: string;
      errorAr: string;
    };

/**
 * Safely extracts a normalized client IP string from Node/Express or Web Fetch Request headers.
 * - Prefers Cloudflare's authoritative `CF-Connecting-IP`.
 * - Only trusts `X-Forwarded-For` when `trustProxy` is enabled (preventing trivial IP spoofing in direct Express).
 * - Sanitizes and caps length so attacker headers cannot pollute rate-limit keys.
 */
export function extractSafeClientIp(input: {
  cfConnectingIp?: string | null;
  xForwardedFor?: string | string[] | null;
  remoteAddress?: string | null;
  trustProxy?: boolean;
}): string {
  const clean = (raw: string | null | undefined): string | null => {
    if (!raw || typeof raw !== 'string') return null;
    const first = raw.split(',')[0].trim();
    if (!first || first.length > 64) return null;
    if (!/^[A-Fa-f0-9:.,]+$/.test(first)) return null;
    return first.toLowerCase();
  };

  const cfIp = clean(input.cfConnectingIp);
  if (cfIp) return cfIp;

  if (input.trustProxy) {
    const xffRaw = Array.isArray(input.xForwardedFor) ? input.xForwardedFor[0] : input.xForwardedFor;
    const xffIp = clean(xffRaw);
    if (xffIp) return xffIp;
  }

  return clean(input.remoteAddress) || 'unknown';
}

export function resolveRateLimitConfigFromEnv(
  base: RateLimitRuleConfig,
  env: Record<string, string | undefined> = {},
  prefix = 'BOOKING_EXTRACT'
): RateLimitRuleConfig {
  const parsePositiveInt = (raw: string | undefined, fallback: number, min: number, max: number): number => {
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
    return parsed;
  };

  return {
    ...base,
    uidWindowMax: parsePositiveInt(env[`${prefix}_UID_WINDOW_MAX`], base.uidWindowMax, 1, 100),
    uidDailyMax: parsePositiveInt(env[`${prefix}_UID_DAILY_MAX`], base.uidDailyMax, 1, 500),
    ipWindowMax: parsePositiveInt(env[`${prefix}_IP_WINDOW_MAX`], base.ipWindowMax, 1, 200),
    ipDailyMax: parsePositiveInt(env[`${prefix}_IP_DAILY_MAX`], base.ipDailyMax, 1, 1000),
    maxConcurrentPerUid: parsePositiveInt(env[`${prefix}_MAX_CONCURRENT_UID`], base.maxConcurrentPerUid, 1, 5),
    maxConcurrentPerIp: parsePositiveInt(env[`${prefix}_MAX_CONCURRENT_IP`], base.maxConcurrentPerIp, 1, 20)
  };
}

export class EndpointRateLimiter {
  private readonly namespace: string;
  private readonly rules: RateLimitRuleConfig;
  private readonly store: RateLimitStore;
  private readonly inFlightByUid = new Map<string, number>();
  private readonly inFlightByIp = new Map<string, number>();

  constructor(options: {
    namespace: string;
    rules: RateLimitRuleConfig;
    store?: RateLimitStore;
  }) {
    this.namespace = options.namespace;
    this.rules = options.rules;
    this.store = options.store ?? new InMemoryRateLimitStore();
  }

  getStoreKind(): RateLimitStore['kind'] {
    return this.store.kind;
  }

  getRules(): RateLimitRuleConfig {
    return { ...this.rules };
  }

  async acquire(params: {
    uid: string;
    clientIp: string;
    nowMs?: number;
  }): Promise<RateLimitCheckResult> {
    const nowMs = params.nowMs ?? Date.now();
    const safeUid = params.uid.trim();
    const safeIp = params.clientIp.trim() || 'unknown';

    // 1. Atomic synchronous in-flight concurrency reservation (blocks parallel burst bypass immediately)
    const currentUidInFlight = this.inFlightByUid.get(safeUid) || 0;
    if (currentUidInFlight >= this.rules.maxConcurrentPerUid) {
      return {
        allowed: false,
        statusCode: 429,
        code: 'CONCURRENT_REQUEST_LIMIT',
        scope: 'concurrency',
        retryAfterSeconds: 5,
        error: 'Another extraction request is already in progress for your account. Please wait a few seconds.',
        errorAr: 'يوجد طلب تحليل قيد التنفيذ حالياً لحسابك. يرجى الانتظار بضع ثوانٍ.'
      };
    }

    const currentIpInFlight = safeIp !== 'unknown' ? this.inFlightByIp.get(safeIp) || 0 : 0;
    if (safeIp !== 'unknown' && currentIpInFlight >= this.rules.maxConcurrentPerIp) {
      return {
        allowed: false,
        statusCode: 429,
        code: 'CONCURRENT_REQUEST_LIMIT',
        scope: 'concurrency',
        retryAfterSeconds: 5,
        error: 'Too many simultaneous requests from this network. Please wait a moment and try again.',
        errorAr: 'عدد كبير من الطلبات المتزامنة من هذه الشبكة. يرجى الانتظار قليلاً والمحاولة مرة أخرى.'
      };
    }

    // Reserve in-flight slot synchronously BEFORE any await!
    this.inFlightByUid.set(safeUid, currentUidInFlight + 1);
    if (safeIp !== 'unknown') {
      this.inFlightByIp.set(safeIp, currentIpInFlight + 1);
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const uCount = (this.inFlightByUid.get(safeUid) || 1) - 1;
      if (uCount <= 0) this.inFlightByUid.delete(safeUid);
      else this.inFlightByUid.set(safeUid, uCount);

      if (safeIp !== 'unknown') {
        const iCount = (this.inFlightByIp.get(safeIp) || 1) - 1;
        if (iCount <= 0) this.inFlightByIp.delete(safeIp);
        else this.inFlightByIp.set(safeIp, iCount);
      }
    };

    try {
      // 2. Primary per-UID short window & daily limits
      const uidWindow = await this.store.increment(
        `${this.namespace}:uid:w:${safeUid}`,
        this.rules.uidWindowMs,
        nowMs
      );
      if (uidWindow.count > this.rules.uidWindowMax) {
        release();
        const retryAfterSeconds = Math.max(1, Math.ceil((uidWindow.resetAtMs - nowMs) / 1000));
        return {
          allowed: false,
          statusCode: 429,
          code: 'RATE_LIMIT_UID_WINDOW',
          scope: 'uid',
          retryAfterSeconds,
          error: `Too many requests. Please wait ${retryAfterSeconds} seconds before trying again.`,
          errorAr: `طلبات كثيرة جداً. يرجى الانتظار ${retryAfterSeconds} ثانية قبل المحاولة مرة أخرى.`
        };
      }

      const uidDaily = await this.store.increment(
        `${this.namespace}:uid:d:${safeUid}`,
        this.rules.uidDailyMs,
        nowMs
      );
      if (uidDaily.count > this.rules.uidDailyMax) {
        release();
        const retryAfterSeconds = Math.max(1, Math.ceil((uidDaily.resetAtMs - nowMs) / 1000));
        return {
          allowed: false,
          statusCode: 429,
          code: 'RATE_LIMIT_UID_DAILY',
          scope: 'uid',
          retryAfterSeconds,
          error: 'Daily limit reached for automatic extraction. You can still enter booking details manually.',
          errorAr: 'تم الوصول إلى الحد اليومي للتحليل التلقائي. يمكنك إدخال تفاصيل الحجز يدوياً.'
        };
      }

      // 3. Secondary per-IP window & daily limits (never shares quota with another user's UID key)
      if (safeIp !== 'unknown') {
        const ipWindow = await this.store.increment(
          `${this.namespace}:ip:w:${safeIp}`,
          this.rules.ipWindowMs,
          nowMs
        );
        if (ipWindow.count > this.rules.ipWindowMax) {
          release();
          const retryAfterSeconds = Math.max(1, Math.ceil((ipWindow.resetAtMs - nowMs) / 1000));
          return {
            allowed: false,
            statusCode: 429,
            code: 'RATE_LIMIT_IP_WINDOW',
            scope: 'ip',
            retryAfterSeconds,
            error: `Too many requests from this network. Please wait ${retryAfterSeconds} seconds.`,
            errorAr: `طلبات كثيرة من هذه الشبكة. يرجى الانتظار ${retryAfterSeconds} ثانية.`
          };
        }

        const ipDaily = await this.store.increment(
          `${this.namespace}:ip:d:${safeIp}`,
          this.rules.ipDailyMs,
          nowMs
        );
        if (ipDaily.count > this.rules.ipDailyMax) {
          release();
          const retryAfterSeconds = Math.max(1, Math.ceil((ipDaily.resetAtMs - nowMs) / 1000));
          return {
            allowed: false,
            statusCode: 429,
            code: 'RATE_LIMIT_IP_DAILY',
            scope: 'ip',
            retryAfterSeconds,
            error: 'Daily network request limit reached. Please try again later or enter details manually.',
            errorAr: 'تم الوصول إلى الحد اليومي للطلبات من هذه الشبكة. يرجى المحاولة لاحقاً.'
          };
        }
      }

      return {
        allowed: true,
        remainingUidWindow: Math.max(0, this.rules.uidWindowMax - uidWindow.count),
        remainingUidDaily: Math.max(0, this.rules.uidDailyMax - uidDaily.count),
        resetAtMs: uidWindow.resetAtMs,
        storeKind: this.store.kind,
        release
      };
    } catch {
      release();
      // Fail-closed? For transient rate-limit store exceptions, reject safely with 429/retry
      return {
        allowed: false,
        statusCode: 429,
        code: 'CONCURRENT_REQUEST_LIMIT',
        scope: 'concurrency',
        retryAfterSeconds: 10,
        error: 'Service is currently busy. Please try again shortly.',
        errorAr: 'الخدمة مشغولة حالياً. يرجى المحاولة بعد قليل.'
      };
    }
  }

  resetForTests(): void {
    this.inFlightByUid.clear();
    this.inFlightByIp.clear();
    this.store.resetForTests?.();
  }
}

export interface RateLimitStoreEnv {
  RATE_LIMIT_KV?: CloudflareKvNamespaceLike;
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  FIREBASE_PROJECT_ID?: string;
  FIRESTORE_DATABASE_ID?: string;
}

export function selectRateLimitStore(env: RateLimitStoreEnv): RateLimitStore {
  if (env.RATE_LIMIT_KV && typeof env.RATE_LIMIT_KV.get === 'function' && typeof env.RATE_LIMIT_KV.put === 'function') {
    return new CloudflareKvRateLimitStore(env.RATE_LIMIT_KV);
  }
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON && parseServiceAccountJson(env.FIREBASE_SERVICE_ACCOUNT_JSON)) {
    return new FirestoreRestRateLimitStore({
      serviceAccountJson: env.FIREBASE_SERVICE_ACCOUNT_JSON,
      projectId: env.FIREBASE_PROJECT_ID,
      databaseId: env.FIRESTORE_DATABASE_ID
    });
  }
  return new InMemoryRateLimitStore();
}

/**
 * Module-scoped isolate cache for `EndpointRateLimiter` instances (Task 7A / SEC-09).
 *
 * Prevents Cloudflare Pages Functions from constructing a fresh `EndpointRateLimiter`
 * on every HTTP request when KV, Firestore service account, or env limit overrides are present.
 * Preserves:
 * - Atomic per-UID and per-IP in-flight concurrency guards (`inFlightByUid`, `inFlightByIp`) across concurrent requests.
 * - Persistent in-memory fallback / local-shadow counters within the edge isolate.
 * - Shared cross-isolate persistence via `CloudflareKvRateLimitStore` (`RATE_LIMIT_KV`)
 *   or `FirestoreRestRateLimitStore` (`FIREBASE_SERVICE_ACCOUNT_JSON`).
 */
export class IsolateRateLimiterRegistry {
  private readonly cache = new Map<string, EndpointRateLimiter>();
  private readonly kvIds = new WeakMap<CloudflareKvNamespaceLike, number>();
  private nextKvId = 1;
  private readonly maxCachedLimiters: number;

  constructor(maxCachedLimiters = 16) {
    this.maxCachedLimiters = maxCachedLimiters;
  }

  private resolveStoreSignature(env: RateLimitStoreEnv): string {
    if (env.RATE_LIMIT_KV && typeof env.RATE_LIMIT_KV.get === 'function' && typeof env.RATE_LIMIT_KV.put === 'function') {
      let kvId = this.kvIds.get(env.RATE_LIMIT_KV);
      if (!kvId) {
        kvId = this.nextKvId++;
        this.kvIds.set(env.RATE_LIMIT_KV, kvId);
      }
      return `kv:${kvId}`;
    }
    if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const parsed = parseServiceAccountJson(env.FIREBASE_SERVICE_ACCOUNT_JSON);
      if (parsed) {
        const projectId = (env.FIREBASE_PROJECT_ID || parsed.project_id || DEFAULT_FIREBASE_PROJECT_ID).trim();
        const databaseId = (env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim();
        return `firestore:${projectId}:${databaseId}:${parsed.client_email}`;
      }
    }
    return 'memory';
  }

  private resolveRulesSignature(rules: RateLimitRuleConfig): string {
    return [
      rules.uidWindowMax,
      rules.uidWindowMs,
      rules.uidDailyMax,
      rules.uidDailyMs,
      rules.ipWindowMax,
      rules.ipWindowMs,
      rules.ipDailyMax,
      rules.ipDailyMs,
      rules.maxConcurrentPerUid,
      rules.maxConcurrentPerIp
    ].join(':');
  }

  getOrCreate(options: {
    namespace: string;
    rules: RateLimitRuleConfig;
    env: RateLimitStoreEnv;
  }): EndpointRateLimiter {
    const storeSig = this.resolveStoreSignature(options.env);
    const rulesSig = this.resolveRulesSignature(options.rules);
    const cacheKey = `${options.namespace}|${storeSig}|${rulesSig}`;

    const existing = this.cache.get(cacheKey);
    if (existing) {
      return existing;
    }

    const limiter = new EndpointRateLimiter({
      namespace: options.namespace,
      rules: options.rules,
      store: selectRateLimitStore(options.env)
    });

    this.cache.set(cacheKey, limiter);
    while (this.cache.size > this.maxCachedLimiters) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      this.cache.delete(oldestKey);
    }
    return limiter;
  }

  resetForTests(): void {
    for (const limiter of this.cache.values()) {
      limiter.resetForTests();
    }
    this.cache.clear();
  }
}
