import type { IncomingMessage } from 'node:http';
import { systemClock, type Clock } from '../common/ids.js';

export interface BucketRule {
  /** Maximum burst of requests permitted before throttling kicks in (integer >= 1). */
  readonly burst: number;
  /** Tokens restored per second (> 0), e.g. burst / windowSecs. */
  readonly refillPerSec: number;
}

export const DEFAULT_RATE_LIMIT_BURST = 20;
export const DEFAULT_RATE_LIMIT_WINDOW_SECS = 60;
export const DEFAULT_BUCKET_RULE: BucketRule = {
  burst: DEFAULT_RATE_LIMIT_BURST,
  refillPerSec: DEFAULT_RATE_LIMIT_BURST / DEFAULT_RATE_LIMIT_WINDOW_SECS,
};

export interface RateLimitPolicy {
  /** Default rule applied to every unauthenticated route unless overridden in `routes`. */
  readonly defaultRule?: BucketRule;
  /** Per-route overrides keyed by `"METHOD /path"` (e.g. `"POST /v1/auth/password-reset"`). `false` disables limiting for that route. */
  readonly routes?: Readonly<Record<string, BucketRule | false>>;
  /** Trust the client IP in `X-Forwarded-For` only when an upstream reverse proxy strips/sets it. Default: false. */
  readonly trustProxy?: boolean;
  /** Upper bound on tracked `(route, ip)` buckets in memory (LRU-evicted). Default: 10_000. */
  readonly maxBuckets?: number;
  /** Optional clock override; defaults to `app.clock` when wired into `createHttpServer`. */
  readonly clock?: Clock;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSecs: number;
}

interface BucketState {
  tokens: number;
  updatedAtMs: number;
}

function validateRule(rule: BucketRule, label: string): void {
  if (!Number.isInteger(rule.burst) || rule.burst < 1) {
    throw new Error(`${label}: burst must be an integer >= 1`);
  }
  if (!Number.isFinite(rule.refillPerSec) || rule.refillPerSec <= 0) {
    throw new Error(`${label}: refillPerSec must be a finite number > 0`);
  }
}

function normalizeIp(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

/** Extracts the client IP, consulting `X-Forwarded-For` ONLY when `trustProxy` is explicitly enabled. */
export function resolveClientIp(req: IncomingMessage, trustProxy = false): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff[0] : xff;
    if (typeof raw === 'string') {
      const first = raw.split(',')[0]?.trim();
      if (first) return normalizeIp(first);
    }
  }
  const remote = req.socket?.remoteAddress;
  return remote ? normalizeIp(remote) : 'unknown';
}

export class TokenBucketLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private readonly clock: Clock;
  private readonly defaultRule: BucketRule;
  private readonly routes: Readonly<Record<string, BucketRule | false>>;
  private readonly maxBuckets: number;
  readonly trustProxy: boolean;

  constructor(policy: RateLimitPolicy = {}, fallbackClock: Clock = systemClock) {
    this.clock = policy.clock ?? fallbackClock;
    this.defaultRule = policy.defaultRule ?? DEFAULT_BUCKET_RULE;
    validateRule(this.defaultRule, 'defaultRule');
    this.routes = policy.routes ?? {};
    for (const [routeKey, rule] of Object.entries(this.routes)) {
      if (rule !== false) validateRule(rule, `routes["${routeKey}"]`);
    }
    this.trustProxy = policy.trustProxy ?? false;
    this.maxBuckets = policy.maxBuckets ?? 10_000;
    if (!Number.isInteger(this.maxBuckets) || this.maxBuckets < 1) {
      throw new Error('maxBuckets must be an integer >= 1');
    }
  }

  ruleFor(routeKey: string, unauthenticated: boolean): BucketRule | undefined {
    if (Object.hasOwn(this.routes, routeKey)) {
      const override = this.routes[routeKey];
      return override === false ? undefined : override;
    }
    return unauthenticated ? this.defaultRule : undefined;
  }

  consume(routeKey: string, unauthenticated: boolean, ip: string): RateLimitDecision {
    const rule = this.ruleFor(routeKey, unauthenticated);
    if (!rule) return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSecs: 0 };

    const nowMs = this.clock.now().getTime();
    const key = `${routeKey}\0${ip}`;
    const existing = this.buckets.get(key);
    let available: number;
    if (!existing) {
      available = rule.burst;
      if (this.buckets.size >= this.maxBuckets) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
    } else {
      const elapsedSecs = Math.max(0, (nowMs - existing.updatedAtMs) / 1000);
      available = Math.min(rule.burst, existing.tokens + elapsedSecs * rule.refillPerSec);
      this.buckets.delete(key);
    }

    if (available < 1) {
      this.buckets.set(key, { tokens: available, updatedAtMs: nowMs });
      const retryAfterSecs = Math.max(1, Math.ceil((1 - available) / rule.refillPerSec));
      return { allowed: false, remaining: 0, retryAfterSecs };
    }

    const nextTokens = available - 1;
    this.buckets.set(key, { tokens: nextTokens, updatedAtMs: nowMs });
    return { allowed: true, remaining: Math.floor(nextTokens), retryAfterSecs: 0 };
  }
}

function parseRuleWindow(burstRaw: string, windowRaw: string, label: string): BucketRule {
  const burst = Number(burstRaw);
  const windowSecs = Number(windowRaw);
  if (!Number.isInteger(burst) || burst < 1) {
    throw new Error(`${label}: burst "${burstRaw}" must be a positive integer`);
  }
  if (!Number.isFinite(windowSecs) || windowSecs <= 0) {
    throw new Error(`${label}: window "${windowRaw}" must be a positive number of seconds`);
  }
  return { burst, refillPerSec: burst / windowSecs };
}

/**
 * Parses `RATE_LIMIT_ENABLED`, `RATE_LIMIT_BURST`, `RATE_LIMIT_WINDOW_SECS`, `RATE_LIMIT_ROUTES`, and
 * `TRUST_PROXY` from the environment. Throws at startup on malformed configuration.
 */
export function rateLimitFromEnv(env: NodeJS.ProcessEnv): RateLimitPolicy | false {
  if (env.RATE_LIMIT_ENABLED === 'false') return false;
  if (env.RATE_LIMIT_ENABLED !== undefined && env.RATE_LIMIT_ENABLED !== '' && env.RATE_LIMIT_ENABLED !== 'true') {
    throw new Error('RATE_LIMIT_ENABLED must be true or false');
  }
  const trustRaw = env.TRUST_PROXY?.trim();
  if (trustRaw !== undefined && trustRaw !== '' && trustRaw !== 'true' && trustRaw !== 'false') {
    throw new Error('TRUST_PROXY must be true or false');
  }
  const burstRaw = env.RATE_LIMIT_BURST?.trim() || String(DEFAULT_RATE_LIMIT_BURST);
  const windowRaw = env.RATE_LIMIT_WINDOW_SECS?.trim() || String(DEFAULT_RATE_LIMIT_WINDOW_SECS);
  const defaultRule = parseRuleWindow(burstRaw, windowRaw, 'RATE_LIMIT_BURST/RATE_LIMIT_WINDOW_SECS');

  const routes: Record<string, BucketRule | false> = {};
  const rawRoutes = env.RATE_LIMIT_ROUTES?.trim();
  if (rawRoutes) {
    for (const entry of rawRoutes.split(',').map((s) => s.trim()).filter(Boolean)) {
      const eq = entry.indexOf('=');
      if (eq <= 0) throw new Error(`RATE_LIMIT_ROUTES: "${entry}" must look like "POST /v1/auth/register=10/60" or "=off"`);
      const routeKey = entry.slice(0, eq).trim();
      const spec = entry.slice(eq + 1).trim();
      if (!/^(GET|POST|PUT|DELETE|PATCH) \/\S+$/u.test(routeKey)) {
        throw new Error(`RATE_LIMIT_ROUTES: "${routeKey}" must be "METHOD /path"`);
      }
      if (spec === 'off' || spec === 'false') {
        routes[routeKey] = false;
      } else {
        const parts = spec.split('/');
        if (parts.length !== 2 || !parts[0] || !parts[1]) {
          throw new Error(`RATE_LIMIT_ROUTES: "${entry}" rate must be "<burst>/<windowSecs>" or "off"`);
        }
        routes[routeKey] = parseRuleWindow(parts[0].trim(), parts[1].trim(), `RATE_LIMIT_ROUTES["${routeKey}"]`);
      }
    }
  }

  return {
    defaultRule,
    trustProxy: trustRaw === 'true',
    ...(Object.keys(routes).length > 0 ? { routes } : {}),
  };
}
