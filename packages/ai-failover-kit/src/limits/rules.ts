import { toMs, type Duration } from '../duration.ts';

export type Period = 'hour' | 'day' | 'week' | 'month';

interface Common {
  /** Shown in headers and errors. It is also part of the stored key, so keep it stable. */
  name: string;
  /** What is counted: `requests`, or any name you pass a cost for, such as `tokens`, `bytes` or `usd`. */
  unit: string;
  /** The most that can be used at once. */
  limit: number;
  /** One counter for everybody instead of one per key. */
  shared: boolean;
}

export type Rule = Common &
  (
    | { type: 'fixed-window' | 'sliding-window' | 'sliding-log'; periodMs: number }
    | { type: 'token-bucket'; periodMs: number; perMs: number }
    | { type: 'gcra' | 'leaky-bucket'; periodMs: number; intervalMs: number }
    | { type: 'quota'; period: Period }
    | { type: 'concurrency'; leaseMs: number }
  );

export interface RuleOptions {
  name?: string;
  unit?: string;
  shared?: boolean;
}

interface PerPeriod extends RuleOptions {
  limit: number;
  per: Duration;
}

function common(type: string, fallback: string, limit: number, options: RuleOptions): Common {
  const name = options.name ?? fallback;
  if (!/^[\w.-]{1,64}$/.test(name)) throw new TypeError(`A rule name may only use letters, digits, "_", "-" and ".", not ${JSON.stringify(name)}`);
  if (!Number.isFinite(limit) || limit <= 0) throw new TypeError(`The limit of ${type} must be more than 0, not ${limit}`);
  return { name, unit: options.unit ?? 'requests', limit, shared: options.shared ?? false };
}

/** The name of a rule that got none, such as `100-tokens-per-1m`. */
function label(limit: number, per: Duration, { unit = 'requests' }: RuleOptions): string {
  toMs(per, 'per'); // a wrong period should not be reported as a wrong name
  return `${limit}${unit === 'requests' ? '' : `-${unit}`}-per-${typeof per === 'number' ? `${per}ms` : per}`;
}

/**
 * Counts in blocks of time and starts again at zero. The cheapest kind.
 * Around the edge of two blocks, twice the limit can pass in a short time.
 */
export const fixedWindow = (o: PerPeriod): Rule =>
  ({ type: 'fixed-window', ...common('fixedWindow', label(o.limit, o.per, o), o.limit, o), periodMs: toMs(o.per, 'per') });

/**
 * Counts this block, plus the share of the last one that is still within the period.
 * Needs two numbers per key and has no burst at the edge. The right choice for most APIs.
 */
export const slidingWindow = (o: PerPeriod): Rule =>
  ({ type: 'sliding-window', ...common('slidingWindow', label(o.limit, o.per, o), o.limit, o), periodMs: toMs(o.per, 'per') });

/**
 * Remembers the time of every request, so it is exact. Memory grows with the limit,
 * so use it for small ones, such as five sign-in attempts in 15 minutes.
 */
export const slidingLog = (o: PerPeriod): Rule =>
  ({ type: 'sliding-log', ...common('slidingLog', label(o.limit, o.per, o), o.limit, o), periodMs: toMs(o.per, 'per') });

/** A bucket that fills at a steady rate. Allows a burst up to `capacity`, then `refill` per period. */
export function tokenBucket(o: RuleOptions & { capacity: number; refill: number; per: Duration }): Rule {
  const periodMs = toMs(o.per, 'per');
  if (!(o.refill > 0)) throw new TypeError(`refill must be more than 0, not ${o.refill}`);
  return { type: 'token-bucket', ...common('tokenBucket', `bucket-${label(o.capacity, o.per, o)}`, o.capacity, o), periodMs, perMs: o.refill / periodMs };
}

/**
 * Generic cell rate algorithm: evenly spaced requests, plus a burst. Behaves like a token bucket,
 * but stores a single number per key.
 */
export function gcra(o: PerPeriod & { burst?: number }): Rule {
  const periodMs = toMs(o.per, 'per');
  common('gcra', 'gcra', o.limit, {});
  return { type: 'gcra', ...common('gcra', `gcra-${label(o.limit, o.per, o)}`, o.burst ?? 1, o), periodMs, intervalMs: periodMs / o.limit };
}

/**
 * A queue that empties at a steady rate. Early requests wait instead of failing, and only a full queue refuses.
 * Use it to smooth traffic towards something that cannot take bursts.
 */
export function leakyBucket(o: PerPeriod & { queue: number }): Rule {
  const periodMs = toMs(o.per, 'per');
  common('leakyBucket', 'leaky', o.limit, {});
  if (!(o.queue >= 0)) throw new TypeError(`queue must be 0 or more, not ${o.queue}`);
  // One request runs at once, and the others wait behind it
  return { type: 'leaky-bucket', ...common('leakyBucket', `leaky-${label(o.limit, o.per, o)}`, o.queue + 1, o), periodMs, intervalMs: periodMs / o.limit };
}

/** Counts within a calendar period in UTC, such as a plan with 10,000 requests a month. Weeks start on Monday. */
export const quota = (o: RuleOptions & { limit: number; per: Period }): Rule => {
  if (!['hour', 'day', 'week', 'month'].includes(o.per)) throw new TypeError(`A quota is per hour, day, week or month, not ${JSON.stringify(o.per)}`);
  return { type: 'quota', ...common('quota', `quota-${o.limit}${o.unit ? `-${o.unit}` : ''}-per-${o.per}`, o.limit, o), period: o.per };
};

/**
 * How many may run at the same time. The place is free again after `release()`,
 * or after `lease` when the process died before it could do that.
 */
export const concurrency = (o: { name?: string; shared?: boolean; limit: number; lease?: Duration }): Rule =>
  ({ type: 'concurrency', ...common('concurrency', `${o.limit}-at-once`, o.limit, { ...o, unit: 'concurrent' }), leaseMs: toMs(o.lease ?? '5m', 'lease') });

/** Start and end of the calendar period around `at`, in UTC. */
export function calendar(period: Period, at: number): [start: number, end: number] {
  const d = new Date(at);
  const [y, m, day] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
  if (period === 'month') return [Date.UTC(y, m), Date.UTC(y, m + 1)];
  const length = period === 'hour' ? 3_600_000 : period === 'day' ? 86_400_000 : 604_800_000;
  const start = period === 'hour' ? at - (at % length) : period === 'day' ? Date.UTC(y, m, day) : Date.UTC(y, m, day - ((d.getUTCDay() + 6) % 7));
  return [start, start + length];
}
