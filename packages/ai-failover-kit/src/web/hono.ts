import type { Context, Env, MiddlewareHandler } from 'hono';
import type { LimitResult } from '../limits/limiter.ts';
import { guard, refusal, whenSent, type GuardOptions } from './guard.ts';

export interface HonoOptions<E extends Env> extends GuardOptions<Context<E>> {
  onLimited?: (c: Context<E>, result: LimitResult) => Response | Promise<Response>;
}

/** `app.use(rateLimit({ limiter, key: (c) => c.req.header('x-api-key') ?? null }))` */
export function rateLimit<E extends Env = any>(options: HonoOptions<E>): MiddlewareHandler<E> {
  return async (c, next) => {
    const result = await guard(options, c, c.req.raw.signal);
    if (!result) return next();
    for (const [name, value] of Object.entries(result.headers)) c.header(name, value);
    if (!result.ok) return options.onLimited ? options.onLimited(c, result) : new Response(refusal(result).body, refusal(result));
    try {
      await next();
    } catch (err) {
      await result.release();
      throw err;
    }
    if (options.limiter.rules.some((r) => r.type === 'concurrency')) c.res = whenSent(c.res, () => void result.release());
  };
}

export { networkOf } from './address.ts';
