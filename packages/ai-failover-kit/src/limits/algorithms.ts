import { calendar, type Rule } from './rules.ts';

/**
 * Every kind of limit, as plain functions from an old state to a new one. The stores in memory and PostgreSQL
 * call them directly. `stores/redis.lua.ts` is the same logic in Lua, and a test compares the two.
 */

/** What is stored for one rule and key. Its meaning depends on the kind of rule. */
export type State = (number | string)[];

export interface Verdict {
  allowed: boolean;
  /** What is left after this request, or now when it was refused. */
  remaining: number;
  /** When the same request would pass. Null when it never will, because it is larger than the limit. */
  retryAfterMs: number | null;
  /** Until the full limit is there again. Null when nobody can know. */
  resetMs: number | null;
  /** How long this request has to wait before it starts. Only the leaky bucket does that. */
  delayMs: number;
}

export interface Step extends Verdict {
  state: State;
  /** How long the state is worth keeping. */
  ttlMs: number;
}

/** Absorbs the noise of floating point numbers. */
const EPS = 1e-6;

export function take(rule: Rule, state: State | null, now: number, cost: number, id: string): Step {
  const limit = rule.limit;
  const never = cost > limit;
  const s = (state ?? []) as number[];

  switch (rule.type) {
    case 'fixed-window':
    case 'quota': {
      let [start, end] = rule.type === 'quota' ? calendar(rule.period, now) : [now - (now % rule.periodMs), now - (now % rule.periodMs) + rule.periodMs];
      // Another server may be a little ahead and in the next window already
      if (s[0]! > start) [start, end] = [s[0]!, s[1]!];
      let used = s[0] === start ? s[2]! : 0;
      const allowed = used + cost <= limit + EPS;
      if (allowed) used += cost;
      return {
        allowed, remaining: Math.max(0, limit - used), retryAfterMs: allowed ? 0 : never ? null : end - now,
        resetMs: used > 0 ? end - now : 0, delayMs: 0, state: [start, end, used], ttlMs: end - now,
      };
    }

    case 'sliding-window': {
      const { periodMs } = rule;
      now = Math.max(now, s[0] ?? 0);
      const start = now - (now % periodMs);
      let [current, previous] = s[0] === start ? [s[1]!, s[2]!] : s[0] === start - periodMs ? [0, s[1]!] : [0, 0];
      const elapsed = (now - start) / periodMs;
      const used = current + previous * (1 - elapsed);
      const allowed = used + cost <= limit + EPS;
      let retryAfterMs: number | null = 0;
      if (never) retryAfterMs = null;
      else if (!allowed) {
        retryAfterMs = current + cost <= limit
          ? (1 - (limit - current - cost) / previous - elapsed) * periodMs // enough of the last block has to pass
          : (1 - elapsed + 1 - (limit - cost) / current) * periodMs; // this block has to become the last one first
      }
      if (allowed) current += cost;
      return {
        allowed, remaining: Math.max(0, limit - used - (allowed ? cost : 0)), retryAfterMs,
        resetMs: current > 0 ? start + 2 * periodMs - now : previous > 0 ? start + periodMs - now : 0,
        delayMs: 0, state: [start, current, previous], ttlMs: start + 2 * periodMs - now,
      };
    }

    case 'sliding-log': {
      const { periodMs } = rule;
      const log: number[] = [];
      let used = 0;
      for (let i = 0; i < s.length; i += 2) {
        if (s[i]! <= now - periodMs) continue;
        log.push(s[i]!, s[i + 1]!);
        used += s[i + 1]!;
      }
      const allowed = used + cost <= limit + EPS;
      let retryAfterMs: number | null = allowed ? 0 : null;
      if (!allowed && !never) {
        let left = used;
        for (let i = 0; i < log.length; i += 2) {
          left -= log[i + 1]!;
          if (left + cost > limit + EPS) continue;
          retryAfterMs = log[i]! + periodMs - now;
          break;
        }
      }
      if (allowed && cost > 0) {
        used += cost;
        if (log.at(-2) === now) log[log.length - 1]! += cost;
        else log.push(now, cost);
      }
      const until = log.length > 0 ? log.at(-2)! + periodMs - now : 0;
      return { allowed, remaining: Math.max(0, limit - used), retryAfterMs, resetMs: until, delayMs: 0, state: log, ttlMs: until };
    }

    case 'token-bucket': {
      const { perMs } = rule;
      const at = Math.max(now, s[1] ?? now);
      let tokens = Math.min(limit, (s[0] ?? limit) + (at - (s[1] ?? at)) * perMs);
      const allowed = tokens + EPS >= cost;
      const retryAfterMs = allowed ? 0 : never ? null : (cost - tokens) / perMs;
      if (allowed) tokens -= cost;
      const full = (limit - tokens) / perMs;
      return { allowed, remaining: Math.max(0, tokens), retryAfterMs, resetMs: full, delayMs: 0, state: [tokens, at], ttlMs: full };
    }

    case 'gcra':
    case 'leaky-bucket': {
      const { intervalMs } = rule;
      // The time at which everything taken so far is paid off
      let free = Math.max(now, s[0] ?? now);
      const wait = free - now;
      const tooEarly = wait + intervalMs * cost - intervalMs * limit;
      const allowed = tooEarly <= EPS;
      if (allowed) free += intervalMs * cost;
      return {
        allowed, remaining: Math.max(0, limit - (free - now) / intervalMs), retryAfterMs: allowed ? 0 : never ? null : tooEarly,
        resetMs: free - now, delayMs: allowed && rule.type === 'leaky-bucket' ? wait : 0, state: [free], ttlMs: free - now,
      };
    }

    case 'concurrency': {
      const leases: State = [];
      let last = now;
      for (let i = 0; i < s.length; i += 2) {
        if (s[i + 1]! <= now) continue;
        leases.push(s[i]!, s[i + 1]!);
        last = Math.max(last, s[i + 1]!);
      }
      const allowed = leases.length / 2 + cost <= limit;
      if (allowed && cost > 0) {
        leases.push(id, now + rule.leaseMs);
        last = Math.max(last, now + rule.leaseMs);
      }
      // Nobody knows when a place becomes free, so a second is a polite guess
      return { allowed, remaining: Math.max(0, limit - leases.length / 2), retryAfterMs: allowed ? 0 : 1000, resetMs: null, delayMs: 0, state: leases, ttlMs: last - now };
    }
  }
}

/** Corrects what an earlier request took at the time `then`: `delta` more or less, or the end of its lease. */
export function amend(rule: Rule, state: State | null, now: number, then: number, delta: number, id: string): { state: State; ttlMs: number } | null {
  const s = (state ?? []) as number[];
  switch (rule.type) {
    case 'fixed-window':
    case 'quota':
      if (!state || then < s[0]! || then >= s[1]!) return null; // that window is over
      return { state: [s[0]!, s[1]!, Math.max(0, s[2]! + delta)], ttlMs: s[1]! - now };
    case 'sliding-window': {
      const start = then - (then % rule.periodMs);
      const next = [...s];
      if (s[0] === start) next[1] = Math.max(0, s[1]! + delta);
      else if (s[0] === start + rule.periodMs) next[2] = Math.max(0, s[2]! + delta);
      else return null;
      return { state: next, ttlMs: s[0]! + 2 * rule.periodMs - now };
    }
    case 'sliding-log': {
      const next = [...s];
      for (let i = 0; i < s.length; i += 2) if (s[i] === then) next[i + 1] = Math.max(0, s[i + 1]! + delta);
      return s.length === 0 ? null : { state: next, ttlMs: s.at(-2)! + rule.periodMs - now };
    }
    case 'token-bucket': {
      const at = Math.max(now, s[1] ?? now);
      const tokens = Math.min(rule.limit, Math.min(rule.limit, (s[0] ?? rule.limit) + (at - (s[1] ?? at)) * rule.perMs) - delta);
      return { state: [tokens, at], ttlMs: (rule.limit - tokens) / rule.perMs };
    }
    case 'gcra':
    case 'leaky-bucket': {
      const free = Math.max(now, Math.max(now, s[0] ?? now) + rule.intervalMs * delta);
      return { state: [free], ttlMs: free - now };
    }
    case 'concurrency': {
      const next: State = [];
      for (let i = 0; i < state!.length; i += 2) if (state![i] !== id) next.push(state![i]!, state![i + 1]!);
      return { state: next, ttlMs: Math.max(0, ...next.filter((_, i) => i % 2 === 1).map((t) => Number(t) - now)) };
    }
  }
}
