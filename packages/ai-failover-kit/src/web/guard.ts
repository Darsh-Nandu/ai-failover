import { sleep } from '../duration.ts';
import { problem } from '../limits/headers.ts';
import { describe, type Cost, type LimitResult, type Limiter } from '../limits/limiter.ts';

type Maybe<T> = T | Promise<T>;

/** The same for every framework. `R` is what it calls a request. */
export interface GuardOptions<R> {
  limiter: Limiter;
  /** Who is counted: a user, an API key, an address. Return null to let a request pass uncounted. */
  key: (request: R) => Maybe<string | null>;
  /** What a request takes, for rules that count something other than requests. */
  cost?: (request: R) => Maybe<Cost>;
  /** False leaves the rate limit headers away. */
  headers?: boolean;
}

/** Counts the request and waits if a leaky bucket asks for it. Null when nothing is counted. */
export async function guard<R>(options: GuardOptions<R>, request: R, signal?: AbortSignal): Promise<LimitResult | null> {
  const key = await options.key(request);
  if (key === null) return null;
  const result = await options.limiter.check(key, await options.cost?.(request));
  if (options.headers === false) result.headers = {};
  if (result.ok && result.delayMs > 0) {
    await sleep(result.delayMs, signal).catch(async (err) => {
      await result.release();
      throw err;
    });
  }
  return result;
}

/** The answer to a request that was refused. */
export function refusal(result: LimitResult): { status: number; headers: Record<string, string>; body: string } {
  return {
    status: result.storeFailed ? 503 : 429,
    headers: { ...result.headers, 'content-type': 'application/problem+json' },
    body: JSON.stringify(result.storeFailed ? { title: 'Service unavailable', status: 503, detail: describe(result) } : problem(result, describe(result))),
  };
}

/** Calls `done` once the body has been sent, or the client is gone. */
export function whenSent(response: Response, done: () => void): Response {
  if (!response.body) return done(), response;
  const reader = response.body.getReader();
  let over = false;
  const finish = () => {
    if (!over) done();
    over = true;
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done: end, value } = await reader.read();
        if (!end) return controller.enqueue(value);
        finish();
        controller.close();
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
  return new Response(body, response);
}
