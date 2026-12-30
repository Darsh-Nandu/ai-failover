import { sleep, toMs, type Duration } from '../duration.ts';
import { createBreaker, type Breaker, type BreakerOptions, type TargetStatus } from './breaker.ts';
import { TimeoutError } from './errors.ts';
import { judge, tryInOrder, type Attempt, type Judgement } from './in-order.ts';

export interface RunContext {
  /** Aborted when the time is up or the caller gave up. Pass it on, for example to `fetch`. */
  signal: AbortSignal;
}

export type Run<I, O> = (input: I, context: RunContext) => Promise<O> | O;

export interface TargetOptions<I, O> {
  run: Run<I, O>;
  timeout?: Duration;
  /** More requests than this at the same time go to the next target. */
  maxParallel?: number;
  /** How often to try this target again before the next one. */
  retries?: number;
}

export interface FailoverOptions<I, O, N extends string> {
  /** In the order they are tried. Each is a function, or a function with settings of its own. */
  targets: Record<N, Run<I, O> | TargetOptions<I, O>>;
  /** Longest wait for one target. */
  timeout?: Duration;
  /** Tries again on the same target, with a growing pause. For errors that pass quickly. */
  retries?: number;
  /** When a target is rested. Pass a breaker to share it between several failovers. */
  breaker?: BreakerOptions | Breaker;
  /** Decides what an error means. Return null for the usual answer. */
  judge?: (err: unknown, target: N) => Judgement | null;
  onAttempt?: (attempt: Attempt<N>) => void;
}

export interface Answered<O, N extends string> {
  value: O;
  target: N;
  attempts: Attempt<N>[];
}

export interface Failover<I, O, N extends string> {
  (input: I, options?: { signal?: AbortSignal; first?: N }): Promise<Answered<O, N>>;
  /** What the breaker thinks of each target. */
  status(): Record<N, TargetStatus>;
}

/** No target could answer. `cause` is the error of the last one. */
export class FailoverError extends Error {
  readonly status: number;
  readonly code: string;
  readonly attempts: Attempt<string>[];
  readonly retryAfterMs: number | undefined;
  constructor(message: string, info: { status: number; code: string; attempts: Attempt<string>[]; retryAfterMs?: number; cause?: unknown }) {
    super(message, { cause: info.cause });
    this.name = 'FailoverError';
    this.status = info.status;
    this.code = info.code;
    this.attempts = info.attempts;
    this.retryAfterMs = info.retryAfterMs;
  }
}

/** Runs something with a time limit, even when it does not listen to the signal. */
export async function withDeadline<O>(ms: number | null, outer: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<O> | O): Promise<O> {
  const own = new AbortController();
  const signal = outer ? AbortSignal.any([outer, own.signal]) : own.signal;
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop = () => {};
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        stop = () => reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
        if (ms !== null) timer = setTimeout(() => own.abort(new TimeoutError(`No answer within ${ms} ms`)), ms);
      }),
      (async () => run(signal))(),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

/** Turns several functions that do the same into one that uses the first that works. */
export function createFailover<I, O, const N extends string>(options: FailoverOptions<I, O, N>): Failover<I, O, N> {
  const names = Object.keys(options.targets) as N[];
  if (names.length === 0) throw new TypeError('A failover needs at least one target');
  const breaker = options.breaker && 'acquire' in options.breaker ? options.breaker : createBreaker(options.breaker);
  const targets = new Map(names.map((name) => {
    const t = options.targets[name];
    const own: TargetOptions<I, O> = typeof t === 'function' ? { run: t as Run<I, O> } : (t as TargetOptions<I, O>);
    const timeout = own.timeout ?? options.timeout;
    return [name, { ...own, timeoutMs: timeout === undefined ? null : toMs(timeout, 'timeout'), retries: own.retries ?? options.retries ?? 0 }];
  }));
  const meaning = (err: unknown, name: N) => options.judge?.(err, name) ?? judge(err);

  const failover = async (input: I, { signal, first }: { signal?: AbortSignal; first?: N } = {}): Promise<Answered<O, N>> => {
    if (first !== undefined && !targets.has(first)) throw new TypeError(`There is no target "${first}". There is: ${names.join(', ')}`);
    const order = first === undefined ? names : [first, ...names.filter((n) => n !== first)];
    const outcome = await tryInOrder<N, O>(order, {
      signal, judge: meaning, onAttempt: options.onAttempt,
      acquire: (name) => breaker.acquire(name, { group: name, max: targets.get(name)!.maxParallel }),
      async run(name) {
        const { run, timeoutMs, retries } = targets.get(name)!;
        for (let again = 0; ; again++) {
          try {
            return await withDeadline(timeoutMs, signal, (s) => run(input, { signal: s }));
          } catch (err) {
            const { then, status, retryAfterMs } = meaning(err, name);
            if (again >= retries || then !== 'next' || signal?.aborted || status === 429) throw err;
            // Full jitter: a random pause that can be twice as long each time
            await sleep(retryAfterMs ?? Math.random() * Math.min(5000, 100 * 2 ** again), signal);
          }
        }
      },
    });
    if (outcome.ok) {
      outcome.slot.release();
      return { value: outcome.value, target: outcome.target, attempts: outcome.attempts };
    }
    if (outcome.why === 'cancelled') throw signal!.reason;
    if (outcome.why === 'stopped') throw outcome.error; // the request itself is wrong, so its own error says it best
    throw new FailoverError(`None of ${names.join(', ')} could answer`, {
      status: 503, code: 'all_failed', attempts: outcome.attempts, cause: outcome.error, retryAfterMs: Math.max(1000, breaker.nextTryMs(order)),
    });
  };
  failover.status = () => Object.fromEntries(names.map((n) => [n, breaker.status(n)])) as Record<N, TargetStatus>;
  return failover;
}
