import { toMs, type Duration } from '../duration.ts';

export interface BreakerOptions {
  /** Failures in a row before a target is rested. */
  failures?: number;
  /** How long it rests before a single request tests it. */
  rest?: Duration;
  /** The longest rest that a target can ask for with Retry-After. */
  maxRest?: Duration;
  now?: () => number;
}

interface State {
  failures: number;
  restUntil: number;
  testing: boolean;
  lastError: string | null;
}

/** Permission to use a target. `release` has to be called once the reply has ended. */
export interface Slot {
  succeeded(): void;
  failed(failure: { reason: string; status?: number | undefined; retryAfterMs?: number | undefined }): void;
  release(): void;
}

export interface TargetStatus {
  state: 'ready' | 'resting' | 'testing';
  restMs: number;
  failures: number;
  lastError: string | null;
  running: number;
}

export type SkipReason = 'circuit_open' | 'at_capacity';

/**
 * Circuit breaker for any number of targets. After several failures in a row a target is rested, and then
 * a single request tests whether it is back. Kept in memory: each process learns for itself.
 */
export function createBreaker(options: BreakerOptions = {}) {
  const { failures: most = 3, now = Date.now } = options;
  const restMs = toMs(options.rest ?? '30s', 'rest');
  const maxRestMs = toMs(options.maxRest ?? '5m', 'maxRest');
  const states = new Map<string, State>();
  const running = new Map<string, number>();

  return {
    /** `group` counts what runs at the same time, for targets that share a capacity. Without one, nothing is counted. */
    acquire(id: string, { group, max }: { group?: string; max?: number | undefined } = {}): Slot | { skip: SkipReason } {
      let state = states.get(id);
      if (!state) states.set(id, (state = { failures: 0, restUntil: 0, testing: false, lastError: null }));
      const current = state;
      const resting = current.restUntil > 0;
      if (resting && (now() < current.restUntil || current.testing)) return { skip: 'circuit_open' };
      if (group !== undefined) {
        const busy = running.get(group) ?? 0;
        if (max !== undefined && busy >= max) return { skip: 'at_capacity' };
        running.set(group, busy + 1);
      }
      if (resting) current.testing = true;
      let released = false;
      return {
        succeeded() {
          Object.assign(current, { failures: 0, restUntil: 0, testing: false, lastError: null });
        },
        failed({ reason, status, retryAfterMs }) {
          current.failures += 1;
          current.lastError = reason;
          // A target that says when to come back is taken at its word
          if (status === 429 && retryAfterMs !== undefined) current.restUntil = now() + Math.min(retryAfterMs, maxRestMs);
          else if (resting || current.failures >= most) current.restUntil = now() + restMs;
        },
        release() {
          if (released) return;
          released = true;
          if (group !== undefined) running.set(group, (running.get(group) ?? 1) - 1);
          if (resting) current.testing = false;
        },
      };
    },

    status(id: string, group = id): TargetStatus {
      const s = states.get(id);
      const left = Math.max(0, (s?.restUntil ?? 0) - now());
      return {
        state: left > 0 ? 'resting' : s && s.restUntil > 0 ? 'testing' : 'ready',
        restMs: left, failures: s?.failures ?? 0, lastError: s?.lastError ?? null, running: running.get(group) ?? 0,
      };
    },

    /** Milliseconds until the first of these targets may be tried again. */
    nextTryMs: (ids: string[]) => Math.min(...ids.map((id) => Math.max(0, (states.get(id)?.restUntil ?? 0) - now()))),

    /** Forgets what was learned about the targets whose id starts with this. */
    forget(prefix: string) {
      for (const id of states.keys()) if (id.startsWith(prefix)) states.delete(id);
    },
  };
}

export type Breaker = ReturnType<typeof createBreaker>;
