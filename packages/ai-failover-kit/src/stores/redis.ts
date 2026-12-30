import { calendar, type Rule } from '../limits/rules.ts';
import { SCRIPT } from './redis.lua.ts';
import type { Ask, Change, Store } from './store.ts';

/** Runs a Lua script. For clients that are neither `redis` nor `ioredis`. */
export type RunScript = (script: string, keys: string[], args: string[]) => Promise<unknown>;

interface NodeRedis {
  evalSha(sha: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  del(keys: string[]): Promise<unknown>;
}

interface IoRedis {
  evalsha(sha: string, count: number, ...rest: string[]): Promise<unknown>;
  eval(script: string, count: number, ...rest: string[]): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
}

export type RedisLike = NodeRedis | IoRedis | RunScript;

export interface RedisOptions {
  /** For tests. Otherwise the clock of Redis counts, which all servers share. */
  now?: () => number;
}

/** The numbers of a rule in the order the script reads them. */
function numbers(rule: Rule, now: number): [period: number, rate: number, start: number | '', end: number | ''] {
  switch (rule.type) {
    case 'quota': return [0, 0, ...calendar(rule.period, now)];
    case 'concurrency': return [rule.leaseMs, 0, '', ''];
    case 'token-bucket': return [rule.periodMs, rule.perMs, '', ''];
    case 'gcra':
    case 'leaky-bucket': return [rule.periodMs, rule.intervalMs, '', ''];
    default: return [rule.periodMs, 0, '', ''];
  }
}

/** Counts in Redis or Valkey, for apps on more than one server. Takes a client from `redis` or `ioredis`. */
export function redisStore(client: RedisLike, options: RedisOptions = {}): Store {
  let sha: string | null = null;

  async function run(keys: string[], args: string[]): Promise<string[]> {
    if (typeof client === 'function') return ((await client(SCRIPT, keys, args)) as unknown[]).map(String);
    if (!sha) {
      const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(SCRIPT));
      sha = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
    const send = (script: string, known: boolean) =>
      'evalSha' in client
        ? client[known ? 'evalSha' : 'eval'](script, { keys, arguments: args })
        : client[known ? 'evalsha' : 'eval'](script, keys.length, ...keys, ...args);
    const reply = await send(sha, true).catch((err: Error) => {
      if (!String(err?.message).includes('NOSCRIPT')) throw err;
      return send(SCRIPT, false); // Redis was restarted, or sees the script for the first time
    });
    return (reply as unknown[]).map(String);
  }

  const args = (mode: string, now: number | undefined, asks: (Ask | Change)[]) => [
    mode, String(now ?? ''),
    ...asks.flatMap((a) => {
      const [period, rate, start, end] = numbers(a.rule, now ?? Date.now());
      return [a.rule.type, a.rule.limit, period, rate, 'cost' in a ? a.cost : a.delta, a.id, 'at' in a ? a.at : '', start, end].map(String);
    }),
  ];

  return {
    async take(asks, dry) {
      const [at, ...rest] = await run(asks.map((a) => a.key), args(dry ? 'peek' : 'take', options.now?.(), asks));
      return {
        at: Number(at),
        verdicts: asks.map((_, i) => {
          const [allowed, remaining, retry, reset, delay] = rest.slice(i * 5, i * 5 + 5) as [string, string, string, string, string];
          return {
            allowed: allowed === '1', remaining: Number(remaining), retryAfterMs: retry === '' ? null : Number(retry),
            resetMs: reset === '' ? null : Number(reset), delayMs: Number(delay),
          };
        }),
      };
    },
    async amend(changes) {
      if (changes.length > 0) await run(changes.map((c) => c.key), args('amend', options.now?.(), changes));
    },
    async reset(keys) {
      if (typeof client === 'function') await client("for _, k in ipairs(KEYS) do redis.call('DEL', k) end return {}", keys, []);
      else if ('evalSha' in client) await client.del(keys);
      else await client.del(...keys);
    },
  };
}
