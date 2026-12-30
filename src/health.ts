import { createBreaker, type Slot } from '#kit/failover/breaker';
import type { Settings, Target } from './config.ts';

/**
 * Keeps track of which targets work, with the circuit breaker of the kit.
 *
 * A practice outage is only true for the team that asked for it. Its failures are kept under the
 * `scope` of that team, so they never rest a provider for anyone else.
 */
export function createHealth(settings: Settings, now: () => number) {
  const breaker = createBreaker({ failures: settings.circuit_failures, rest: settings.circuit_cooldown_ms, now });
  const key = (target: Target, scope = '') => (scope ? `${scope}:${target.id}` : target.id);

  return {
    acquire: (target: Target, scope = ''): Slot | { skip: string } =>
      // A practised call never reaches the provider, so it takes none of its capacity
      breaker.acquire(key(target, scope), scope ? {} : { group: target.provider, max: target.upstream.max_concurrency }),

    status(target: Target, scope = '') {
      const { running, ...status } = breaker.status(key(target, scope), target.provider);
      return { ...status, inFlight: running };
    },

    /** Milliseconds until the first of these targets may be tried again. */
    nextTryMs: (targets: { target: Target; scope?: string }[]) => breaker.nextTryMs(targets.map((t) => key(t.target, t.scope))),

    /** Drops what was learned in a team's practice outages. */
    forget: (scope: string) => breaker.forget(`${scope}:`),
  };
}

export type Health = ReturnType<typeof createHealth>;
