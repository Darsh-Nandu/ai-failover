import type { LimitResult } from '../limits/limiter.ts';
import { networkOf } from './address.ts';
import { guard, refusal, type GuardOptions } from './guard.ts';

/** The parts of Express that are used here. Plain Node servers and Connect work too, with a `key` of your own. */
interface Req {
  ip?: string | undefined;
}
interface Res {
  statusCode: number;
  writableFinished: boolean;
  destroyed: boolean;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
  once(event: 'close', listener: () => void): unknown;
}

export interface ExpressOptions<Q> extends Omit<GuardOptions<Q>, 'key'> {
  /** The address by default. Set `trust proxy` in Express when there is a proxy in front, or everybody shares its address. */
  key?: GuardOptions<Q>['key'];
  /** Answers refused requests instead of the default. */
  onLimited?: (req: Q, res: any, result: LimitResult) => void;
}

/** `app.use(rateLimit({ limiter }))` */
export function rateLimit<Q extends Req = Req>(options: ExpressOptions<Q>) {
  const key = options.key ?? ((req: Q) => {
    if (!req.ip) throw new TypeError('This request has no address, so rateLimit() needs a `key`');
    return networkOf(req.ip);
  });
  return (req: Q, res: Res, next: (err?: unknown) => void): void => {
    const gone = new AbortController();
    res.once('close', () => gone.abort());
    void guard({ ...options, key }, req, gone.signal).then((result) => {
      if (!result) return next();
      for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
      if (result.ok) {
        if (gone.signal.aborted) return void result.release();
        gone.signal.addEventListener('abort', () => void result.release(), { once: true });
        return next();
      }
      if (options.onLimited) return options.onLimited(req, res, result);
      const { status, headers, body } = refusal(result);
      res.statusCode = status;
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      res.end(body);
    }).catch((err: unknown) => {
      if (!gone.signal.aborted) next(err); // nobody is waiting for an answer any more
    });
  };
}

export { networkOf };
