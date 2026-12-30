import { amend, take, type State } from '../limits/algorithms.ts';
import type { Ask, Change, Taken } from './store.ts';

export interface Write {
  key: string;
  state: State;
  ttlMs: number;
}

/** Judges all asks together. Nothing is written unless all of them pass. */
export function decideAll(asks: Ask[], states: Map<string, State>, now: number, dry: boolean): Taken & { writes: Write[] } {
  const steps = asks.map((a) => take(a.rule, states.get(a.key) ?? null, now, a.cost, a.id));
  const commit = !dry && steps.every((s) => s.allowed);
  const verdicts = steps.map((s, i) => {
    // Nothing was taken, so say what is there now
    const shown = commit ? s : { ...take(asks[i]!.rule, states.get(asks[i]!.key) ?? null, now, 0, ''), allowed: s.allowed, retryAfterMs: s.retryAfterMs, delayMs: s.delayMs };
    return { allowed: shown.allowed, remaining: shown.remaining, retryAfterMs: shown.retryAfterMs, resetMs: shown.resetMs, delayMs: shown.delayMs };
  });
  return { at: now, verdicts, writes: commit ? steps.map((s, i) => ({ key: asks[i]!.key, state: s.state, ttlMs: s.ttlMs })) : [] };
}

export function amendAll(changes: Change[], states: Map<string, State>, now: number): Write[] {
  return changes.flatMap((c) => {
    const state = states.get(c.key) ?? null;
    if (c.rule.type === 'concurrency' && !state) return [];
    const next = amend(c.rule, state, now, c.at, c.delta, c.id);
    return next ? [{ key: c.key, ...next }] : [];
  });
}
