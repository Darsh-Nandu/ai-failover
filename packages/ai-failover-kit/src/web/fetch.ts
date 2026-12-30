import type { LimitResult } from '../limits/limiter.ts';
import { guard, refusal, whenSent, type GuardOptions } from './guard.ts';

export interface FetchOptions extends GuardOptions<Request> {
  /** Replaces the answer to refused requests. */
  onLimited?: (request: Request, result: LimitResult) => Response | Promise<Response>;
}

/**
 * Wraps any handler that takes a `Request` and returns a `Response`:
 * Next.js route handlers, Bun, Deno, Cloudflare Workers, Remix and SvelteKit.
 */
export function withRateLimit<Rest extends unknown[]>(
  options: FetchOptions,
  handler: (request: Request, ...rest: Rest) => Response | Promise<Response>,
): (request: Request, ...rest: Rest) => Promise<Response> {
  return async (request, ...rest) => {
    const result = await guard(options, request, request.signal);
    if (!result) return handler(request, ...rest);
    if (!result.ok) return options.onLimited ? withHeaders(await options.onLimited(request, result), result.headers) : new Response(refusal(result).body, refusal(result));
    let response: Response;
    try {
      response = withHeaders(await handler(request, ...rest), result.headers);
    } catch (err) {
      await result.release();
      throw err;
    }
    return options.limiter.rules.some((r) => r.type === 'concurrency') ? whenSent(response, () => void result.release()) : response;
  };
}

/** Some responses, such as redirects, have headers that cannot be changed. */
function withHeaders(response: Response, headers: Record<string, string>): Response {
  try {
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return response;
  } catch {
    return withHeaders(new Response(response.body, response), headers);
  }
}

export { networkOf } from './address.ts';
