import type { Settings, Target } from './config.ts';
import type { UpstreamError } from './errors.ts';

const MAX_REST_MS = 5 * 60_000;

interface State {
  failures: number;
  restUntil: number;
  probing: boolean;
  lastError: string | null;
}

/** Permission to use a target. `release` must be called once the reply has ended. */
export interface Slot {
  succeeded(): void;
  failed(err: UpstreamError): void;
  release(): void;
}

/**
 * Keeps track of which targets work. After several failures in a row a target is rested, and then
 * a single request tests whether it is back. Kept in memory: each gateway process learns for itself.
 */
export function createHealth(settings: Settings, now: () => number) {
  const states = new Map<string, State>();
  const inFlight = new Map<string, number>();

  const stateOf = (id: string) => {
    let state = states.get(id);
    if (!state) states.set(id, (state = { failures: 0, restUntil: 0, probing: false, lastError: null }));
    return state;
  };

  return {
    acquire(target: Target): Slot | { skip: 'circuit_open' | 'at_capacity' } {
      const { name, max_concurrency } = target.upstream;
      const state = stateOf(target.id);
      const resting = state.restUntil > 0;
      if (resting && (now() < state.restUntil || state.probing)) return { skip: 'circuit_open' };
      const busy = inFlight.get(name) ?? 0;
      if (max_concurrency !== undefined && busy >= max_concurrency) return { skip: 'at_capacity' };

      inFlight.set(name, busy + 1);
      if (resting) state.probing = true;
      let released = false;
      return {
        succeeded() {
          Object.assign(state, { failures: 0, restUntil: 0, probing: false, lastError: null });
        },
        failed(err) {
          state.failures += 1;
          state.lastError = err.reason;
          // A provider that says when to come back is taken at its word
          const rest = err.status === 429 ? err.retryAfterMs : undefined;
          if (rest !== undefined) state.restUntil = now() + Math.min(rest, MAX_REST_MS);
          else if (resting || state.failures >= settings.circuit_failures) state.restUntil = now() + settings.circuit_cooldown_ms;
        },
        release() {
          if (released) return;
          released = true;
          inFlight.set(name, (inFlight.get(name) ?? 1) - 1);
          if (resting) state.probing = false;
        },
      };
    },

    status(target: Target) {
      const s = states.get(target.id);
      const restMs = Math.max(0, (s?.restUntil ?? 0) - now());
      return {
        state: restMs > 0 ? ('resting' as const) : s && s.restUntil > 0 ? ('testing' as const) : ('ready' as const),
        restMs,
        failures: s?.failures ?? 0,
        lastError: s?.lastError ?? null,
        inFlight: inFlight.get(target.upstream.name) ?? 0,
      };
    },

    /** Milliseconds until the first of these targets may be tried again. */
    nextTryMs: (targets: Target[]) =>
      Math.min(...targets.map((t) => Math.max(0, (states.get(t.id)?.restUntil ?? 0) - now()))),
  };
}

export type Health = ReturnType<typeof createHealth>;
