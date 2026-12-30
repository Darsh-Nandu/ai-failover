import { sleep, toMs, type Duration } from '../duration.ts';
import { memoryStore } from '../stores/memory.ts';
import type { Ask, Store, Taken } from '../stores/store.ts';
import { rateLimitHeaders } from './headers.ts';
import type { Rule } from './rules.ts';

export interface LimiterOptions {
  /** All of them have to agree. When one refuses, the others are not charged. */
  rules: Rule[];
  /** Where the counters live. In this process, unless you pass Redis or PostgreSQL. */
  store?: Store;
  /** Keeps the counters of two limiters apart that share a store. */
  prefix?: string;
  /** What happens while the store cannot be reached. The default lets requests through. */
  ifStoreFails?: 'allow' | 'deny' | 'throw';
  /** Longest wait for the store. */
  storeTimeout?: Duration;
  /** Told about every failure of the store. Prints it by default. */
  onStoreError?: (error: unknown) => void;
}

/** How much a request takes, by unit. `requests` is 1 unless you say otherwise. */
export type Cost = Record<string, number>;

export interface RuleResult {
  name: string;
  type: Rule['type'];
  unit: string;
  limit: number;
  ok: boolean;
  /** What is left. Whole numbers, except for money. */
  remaining: number;
  retryAfterMs: number | null;
  resetMs: number | null;
  /** The period of the rule, or null for one without. */
  windowMs: number | null;
}

export interface LimitResult {
  ok: boolean;
  /** The rule that refused. With several, the one that takes longest to pass. */
  rule: RuleResult | null;
  rules: RuleResult[];
  /** When to try again. Null when this request can never pass, because it is larger than the limit. */
  retryAfterMs: number | null;
  /** How long to wait before starting. Only the leaky bucket asks for that. */
  delayMs: number;
  /** True when the store could not be reached and `ifStoreFails` decided. */
  storeFailed: boolean;
  /** `RateLimit`, `RateLimit-Policy`, `X-RateLimit-*` and `Retry-After`. */
  headers: Record<string, string>;
  /** Replaces the cost that was assumed by the real one, for example once the number of tokens is known. */
  settle(cost: Cost): Promise<void>;
  /** Gives the place of a `concurrency` rule back. Safe to call more than once. */
  release(): Promise<void>;
}

export interface Limiter {
  readonly rules: readonly Rule[];
  /** Counts a request, if every rule allows it. */
  check(key: string, cost?: Cost): Promise<LimitResult>;
  /** Says what `check` would answer, without counting anything. */
  peek(key: string, cost?: Cost): Promise<LimitResult>;
  /** Waits until the request may start. For staying within the limits of somebody else's API. */
  wait(key: string, cost?: Cost, options?: { signal?: AbortSignal; maxWait?: Duration }): Promise<LimitResult>;
  /** Runs a function within the limits and gives its place back afterwards. Throws `RateLimitError` when refused. */
  run<T>(key: string, fn: (result: LimitResult) => Promise<T> | T, cost?: Cost): Promise<T>;
  /** Forgets everything counted for a key. Rules that are shared by everybody stay. */
  reset(key: string): Promise<void>;
}

export class RateLimitError extends Error {
  readonly status = 429;
  readonly code = 'rate_limited';
  readonly result: LimitResult;
  readonly retryAfterMs: number | null;
  readonly headers: Record<string, string>;
  constructor(result: LimitResult) {
    super(describe(result));
    this.name = 'RateLimitError';
    this.result = result;
    this.retryAfterMs = result.retryAfterMs;
    this.headers = result.headers;
  }
}

/** One sentence for people. */
export function describe(result: LimitResult): string {
  const { rule } = result;
  if (!rule) return result.storeFailed ? 'The rate limit could not be checked.' : 'Too many requests.';
  if (rule.type === 'concurrency') return `Only ${rule.limit} may run at the same time.`;
  if (result.retryAfterMs === null) return `This request is larger than the whole limit "${rule.name}".`;
  return `The limit "${rule.name}" is used up. Try again in ${seconds(result.retryAfterMs)} s.`;
}

const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

const periodOf = (rule: Rule): number | null =>
  rule.type === 'concurrency' ? null
    : rule.type === 'quota' ? { hour: 3_600_000, day: 86_400_000, week: 604_800_000, month: 2_592_000_000 }[rule.period]
      // The time in which a full bucket, burst or queue comes back
      : rule.type === 'token-bucket' ? rule.limit / rule.perMs
        : rule.type === 'gcra' || rule.type === 'leaky-bucket' ? rule.limit * rule.intervalMs
          : rule.periodMs;

export function createLimiter(options: LimiterOptions): Limiter {
  const { rules, store = memoryStore(), prefix = 'limit', ifStoreFails = 'allow' } = options;
  const timeoutMs = toMs(options.storeTimeout ?? '1s', 'storeTimeout');
  const report = options.onStoreError ?? ((err: unknown) => console.error('The rate limit store failed:', err));
  if (rules.length === 0) throw new TypeError('A limiter needs at least one rule');
  const names = new Set(rules.map((r) => r.name.toLowerCase()));
  if (names.size < rules.length) throw new TypeError('Two rules of a limiter have the same name. Give one of them a name of its own.');

  /** Long keys are hashed, so a stranger's header cannot fill the store. The braces keep one key on one node of a Redis cluster. */
  async function keysFor(key: string): Promise<string[]> {
    if (typeof key !== 'string' || key === '') throw new TypeError('The key of a rate limit must be a text that is not empty');
    let part = encodeURIComponent(key.toWellFormed());
    if (part.length > 120) {
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
      part = `sha256-${[...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
    return rules.map((r) => `${prefix}:{${r.shared ? '*' : part}}:${r.type}:${r.name}`);
  }

  const costOf = (rule: Rule, cost: Cost): number => {
    const value = cost[rule.unit] ?? (rule.unit === 'requests' || rule.unit === 'concurrent' ? 1 : undefined);
    if (value === undefined) throw new TypeError(`The rule "${rule.name}" counts ${rule.unit}, so check() needs a cost such as { ${rule.unit}: 1 }`);
    if (!Number.isFinite(value) || value < 0) throw new TypeError(`The cost in ${rule.unit} must be 0 or more, not ${value}`);
    return value;
  };

  /** Runs one call to the store, but never longer than the timeout. */
  async function guarded<T>(call: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The store did not answer within ${timeoutMs} ms`)), timeoutMs);
    });
    return Promise.race([call, late]).finally(() => clearTimeout(timer));
  }

  async function ask(key: string, cost: Cost, dry: boolean): Promise<LimitResult> {
    const id = crypto.randomUUID();
    const keys = await keysFor(key);
    const asks: Ask[] = rules.map((rule, i) => ({ key: keys[i]!, rule, cost: costOf(rule, cost), id }));
    let taken: Taken | null = null;
    try {
      taken = await guarded(store.take(asks, dry));
    } catch (err) {
      report(err);
      if (ifStoreFails === 'throw') throw err;
    }

    const results = taken?.verdicts.map((v, i): RuleResult => {
      const rule = rules[i]!;
      return {
        name: rule.name, type: rule.type, unit: rule.unit, limit: rule.limit, ok: v.allowed,
        remaining: rule.unit === 'usd' ? v.remaining : Math.floor(v.remaining + 1e-6),
        retryAfterMs: v.retryAfterMs === null ? null : Math.ceil(v.retryAfterMs), resetMs: v.resetMs === null ? null : Math.ceil(v.resetMs),
        windowMs: periodOf(rule),
      };
    }) ?? [];
    const refused = results.filter((r) => !r.ok);
    const wait = (r: RuleResult) => r.retryAfterMs ?? Infinity;
    const worst = refused.reduce<RuleResult | null>((a, b) => (a && wait(a) >= wait(b) ? a : b), null);
    const ok = taken ? refused.length === 0 : ifStoreFails === 'allow';

    const at = taken?.at ?? 0;
    const counted = taken !== null && ok && !dry;
    const known = new Map(asks.map((a) => [a, a.cost]));
    let released = false;
    const amend = async (changes: { ask: Ask; delta: number }[]) => {
      if (!counted || changes.length === 0) return;
      await guarded(store.amend(changes.map(({ ask: a, delta }) => ({ key: a.key, rule: a.rule, id, at, delta })))).catch(report);
    };

    const result: LimitResult = {
      ok, rule: worst, rules: results, storeFailed: taken === null, headers: {},
      retryAfterMs: ok ? 0 : worst ? worst.retryAfterMs : 1000,
      delayMs: ok ? Math.ceil(Math.max(0, ...(taken?.verdicts.map((v) => v.delayMs) ?? []))) : 0,
      async settle(real) {
        const changes = asks.flatMap((a) => {
          const value = real[a.rule.unit];
          if (value === undefined || a.rule.type === 'concurrency') return [];
          costOf(a.rule, real); // complains about a cost that makes no sense
          const delta = value - known.get(a)!;
          known.set(a, value);
          return delta === 0 ? [] : [{ ask: a, delta }];
        });
        await amend(changes);
      },
      async release() {
        if (released) return;
        released = true;
        await amend(asks.filter((a) => a.rule.type === 'concurrency').map((a) => ({ ask: a, delta: 0 })));
      },
    };
    result.headers = rateLimitHeaders(result);
    return result;
  }

  const limiter: Limiter = {
    rules,
    check: (key, cost = {}) => ask(key, cost, false),
    peek: (key, cost = {}) => ask(key, cost, true),

    async wait(key, cost = {}, { signal, maxWait } = {}) {
      const deadline = maxWait === undefined ? Infinity : Date.now() + toMs(maxWait, 'maxWait');
      while (true) {
        signal?.throwIfAborted();
        const result = await ask(key, cost, false);
        const pause = result.ok ? result.delayMs : result.retryAfterMs;
        if (pause === null || Date.now() + pause > deadline) {
          await result.release();
          throw new RateLimitError(result);
        }
        try {
          // A little apart, so that everybody who waits does not come back in the same moment
          await sleep(result.ok ? pause : pause + Math.random() * Math.min(100, pause / 10 + 5), signal);
        } catch (err) {
          await result.release();
          throw err;
        }
        if (result.ok) return result;
      }
    },

    async run(key, fn, cost = {}) {
      const result = await ask(key, cost, false);
      if (!result.ok) throw new RateLimitError(result);
      try {
        if (result.delayMs > 0) await sleep(result.delayMs);
        return await fn(result);
      } finally {
        await result.release();
      }
    },

    async reset(key) {
      const keys = await keysFor(key);
      await guarded(store.reset(keys.filter((_, i) => !rules[i]!.shared)));
    },
  };
  return limiter;
}
