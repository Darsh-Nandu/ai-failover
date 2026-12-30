import type { FastifyReply, FastifyRequest } from 'fastify';
import type { LimitResult } from '../limits/limiter.ts';
import { networkOf } from './address.ts';
import { guard, refusal, type GuardOptions } from './guard.ts';

export interface FastifyOptions extends Omit<GuardOptions<FastifyRequest>, 'key'> {
  /** The address by default. Set `trustProxy` in Fastify when there is a proxy in front. */
  key?: GuardOptions<FastifyRequest>['key'];
  onLimited?: (request: FastifyRequest, reply: FastifyReply, result: LimitResult) => unknown;
}

/** `app.addHook('onRequest', rateLimit({ limiter }))`, or as `onRequest` of a single route. */
export function rateLimit(options: FastifyOptions) {
  const key = options.key ?? ((request: FastifyRequest) => networkOf(request.ip));
  return async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const gone = new AbortController();
    reply.raw.once('close', () => gone.abort());
    const result = await guard({ ...options, key }, request, gone.signal);
    if (!result) return;
    reply.headers(result.headers);
    if (!result.ok) {
      if (options.onLimited) await options.onLimited(request, reply, result);
      else {
        const { status, headers, body } = refusal(result);
        reply.headers(headers);
        reply.code(status);
        reply.send(body);
      }
      return reply;
    }
    if (gone.signal.aborted) await result.release();
    else gone.signal.addEventListener('abort', () => void result.release(), { once: true });
  };
}

export { networkOf };
