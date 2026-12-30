import type { Slot } from './breaker.ts';
import { TimeoutError, UnsupportedError, UpstreamError } from './errors.ts';

export interface Attempt<T> {
  target: T;
  result: 'ok' | 'failed' | 'skipped';
  /** HTTP status of the target, when it answered with one. */
  status?: number;
  /** Why it failed or was skipped, such as `rate_limited` or `circuit_open`. */
  reason?: string;
  ms: number;
}

/** What an error means for the request. */
export interface Judgement {
  /** `next` tries another target, `skip` too but without blame, and `stop` gives up. */
  then: 'next' | 'skip' | 'stop';
  reason: string;
  status?: number | undefined;
  retryAfterMs?: number | undefined;
}

export type Outcome<T, V> =
  | { ok: true; target: T; value: V; attempts: Attempt<T>[]; slot: Slot }
  | { ok: false; attempts: Attempt<T>[]; why: 'all_failed' | 'stopped' | 'cancelled'; error: unknown };

/** The meaning of an error when nobody says otherwise. */
export function judge(err: unknown): Judgement {
  if (err instanceof UnsupportedError) return { then: 'skip', reason: 'unsupported' };
  if (err instanceof UpstreamError) return { then: err.retryable ? 'next' : 'stop', reason: err.reason, status: err.status, retryAfterMs: err.retryAfterMs };
  if (err instanceof TimeoutError) return { then: 'next', reason: 'timeout' };
  const e = (err ?? {}) as { status?: unknown; statusCode?: unknown; retryAfterMs?: unknown };
  const status = Number(e.status ?? e.statusCode) || undefined;
  const retryAfterMs = typeof e.retryAfterMs === 'number' ? e.retryAfterMs : undefined;
  if (status === undefined) return { then: 'next', reason: 'error' };
  // The caller's own mistake is one everywhere. Keys, addresses, timeouts and rate limits differ from target to target
  const ours = status >= 400 && status < 500 && ![401, 403, 404, 408, 429].includes(status);
  return { then: ours ? 'stop' : 'next', reason: status === 429 ? 'rate_limited' : ours ? 'invalid_request' : `status_${status}`, status, retryAfterMs };
}

/** Tries the targets in order until one answers. The slot of the winner is still taken, so that a stream can hold it. */
export async function tryInOrder<T, V>(
  targets: readonly T[],
  how: {
    acquire(target: T): Slot | { skip: string };
    run(target: T, number: number): Promise<V>;
    judge?(err: unknown, target: T): Judgement;
    onAttempt?(attempt: Attempt<T>): void;
    signal?: AbortSignal | undefined;
    now?: () => number;
  },
): Promise<Outcome<T, V>> {
  const now = how.now ?? Date.now;
  const attempts: Attempt<T>[] = [];
  const add = (attempt: Attempt<T>) => {
    attempts.push(attempt);
    how.onAttempt?.(attempt);
  };
  let last: unknown = null;

  for (const target of targets) {
    if (how.signal?.aborted) return { ok: false, attempts, why: 'cancelled', error: how.signal.reason };
    const slot = how.acquire(target);
    if ('skip' in slot) {
      add({ target, result: 'skipped', reason: slot.skip, ms: 0 });
      continue;
    }
    const started = now();
    try {
      const value = await how.run(target, attempts.length + 1);
      slot.succeeded();
      add({ target, result: 'ok', ms: now() - started });
      return { ok: true, target, value, attempts, slot };
    } catch (err) {
      const ms = now() - started;
      last = err;
      if (how.signal?.aborted) {
        slot.release();
        add({ target, result: 'failed', reason: 'cancelled', ms });
        return { ok: false, attempts, why: 'cancelled', error: err };
      }
      const { then, reason, status, retryAfterMs } = (how.judge ?? judge)(err, target);
      if (then === 'next') slot.failed({ reason, status, retryAfterMs });
      slot.release();
      add({ target, result: then === 'skip' ? 'skipped' : 'failed', ...(status !== undefined && { status }), reason, ms });
      if (then === 'stop') return { ok: false, attempts, why: 'stopped', error: err };
    }
  }
  return { ok: false, attempts, why: 'all_failed', error: last };
}
