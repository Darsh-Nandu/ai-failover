# ai-failover-kit

Rate limiting and failover that you add to your own app. Use one of them, or both together.

- **Rate limits:** eight kinds, for requests, tokens, dollars or anything else you count. In memory, Redis or PostgreSQL.
- **Failover:** give it several functions that do the same job, and it uses the first that works. It rests the ones that keep failing.
- **AI client:** one call for OpenAI, Anthropic, Gemini, Groq, Mistral, OpenRouter, Ollama and your own server. When one fails, the next answers.

It has no dependencies, includes its types, and needs Node.js 20 or newer. The core uses only web standards.

```bash
npm install https://github.com/Darsh-Nandu/ai-failover/releases/download/v3.2.0/ai-failover-kit.tgz
```

## Limit requests

```ts
import express from 'express';
import { createLimiter, slidingWindow } from 'ai-failover-kit';
import { rateLimit } from 'ai-failover-kit/express';

const limiter = createLimiter({ rules: [slidingWindow({ limit: 100, per: '1m' })] });

const app = express();
app.use(rateLimit({ limiter }));
```

Each address may now send 100 requests a minute. After that it gets `429`, with a header that says how long to wait.
To count users instead of addresses, pass a `key`:

```ts
app.use(rateLimit({ limiter, key: (req: express.Request) => req.get('x-api-key') ?? req.ip ?? null }));
```

<details>
<summary><b>Next.js, Bun, Deno, Cloudflare Workers</b></summary>

```ts
import { createLimiter, tokenBucket } from 'ai-failover-kit';
import { withRateLimit } from 'ai-failover-kit/fetch';

const limiter = createLimiter({ rules: [tokenBucket({ capacity: 20, refill: 60, per: '1m' })] });

export const POST = withRateLimit(
  { limiter, key: (request) => request.headers.get('x-api-key') ?? 'anonymous' },
  async (request) => Response.json({ received: await request.json() }),
);
```

</details>

<details>
<summary><b>Fastify and Hono</b></summary>

```ts
import Fastify from 'fastify';
import { Hono } from 'hono';
import { createLimiter, slidingWindow } from 'ai-failover-kit';
import { rateLimit as forFastify } from 'ai-failover-kit/fastify';
import { rateLimit as forHono } from 'ai-failover-kit/hono';

const limiter = createLimiter({ rules: [slidingWindow({ limit: 100, per: '1m' })] });

const fastify = Fastify({ trustProxy: true });
fastify.addHook('onRequest', forFastify({ limiter }));

const hono = new Hono();
hono.use(forHono({ limiter, key: (c) => c.req.header('x-api-key') ?? 'anonymous' }));
```

</details>

<details>
<summary><b>No framework: jobs, queues, bots</b></summary>

```ts
import { concurrency, createLimiter, leakyBucket, slidingLog } from 'ai-failover-kit';

const signIns = createLimiter({ rules: [slidingLog({ limit: 5, per: '15m' })] });
const result = await signIns.check('ada@example.com');
if (!result.ok) console.log(`Try again in ${result.retryAfterMs} ms`);

// Stays within the limits of somebody else's API by waiting for its turn
const api = createLimiter({ rules: [leakyBucket({ limit: 10, per: '1s', queue: 500 }), concurrency({ limit: 5 })] });
const page = await api.run('weather', () => fetch('https://example.com'));
```

</details>

### Which kind of limit

| Kind | How it counts | Use it for |
|:--|:--|:--|
| `slidingWindow` | This period, plus the part of the last one that still counts | Most APIs. Start with this one |
| `fixedWindow` | Starts again at zero each period | The cheapest. Twice the limit can pass around the edge of two periods |
| `slidingLog` | Remembers the time of every request, so it is exact | Small limits, such as sign-in attempts. Memory grows with the limit |
| `tokenBucket` | A bucket that fills at a steady rate | Allowing a burst after a quiet time |
| `gcra` | Evenly spaced requests, plus a burst you choose | Steady traffic, with one number stored per key |
| `leakyBucket` | A queue that empties at a steady rate. Early requests wait | Protecting something that cannot take bursts |
| `quota` | A calendar hour, day, week or month in UTC | Plans, such as 10,000 requests a month |
| `concurrency` | How many run at the same time | Slow work, such as AI calls or exports |

Put several in one limiter. A request has to pass all of them, and when one refuses, the others are not charged.

```ts
import { concurrency, createLimiter, quota, slidingWindow } from 'ai-failover-kit';

const limiter = createLimiter({
  rules: [
    slidingWindow({ limit: 60, per: '1m' }),
    slidingWindow({ name: 'tokens', unit: 'tokens', limit: 100_000, per: '1m' }),
    quota({ limit: 10_000, per: 'month' }),
    concurrency({ limit: 5 }),
    slidingWindow({ name: 'everybody', limit: 1000, per: '1m', shared: true }),
  ],
});

const result = await limiter.check('user-1', { tokens: 1200 }); // what you expect it to take
if (result.ok) {
  await result.settle({ tokens: 840 }); // what it really took
  await result.release(); // frees its place under `concurrency`
}
```

| Function | What it does |
|:--|:--|
| `check(key, cost?)` | Counts a request, if every rule allows it |
| `peek(key, cost?)` | Says what `check` would answer, without counting |
| `wait(key, cost?, { maxWait, signal })` | Waits until the request may start |
| `run(key, fn, cost?)` | Runs `fn` within the limits, then gives its place back. Throws `RateLimitError` when refused |
| `reset(key)` | Forgets what was counted for a key |

### More than one server

In memory, each process counts for itself. With several servers, or on a serverless platform, let them share a store:

```ts
import { createClient } from 'redis';
import pg from 'pg';
import { createLimiter, slidingWindow } from 'ai-failover-kit';
import { postgresSchema, postgresStore } from 'ai-failover-kit/postgres';
import { redisStore } from 'ai-failover-kit/redis';

const redis = await createClient({ url: process.env.REDIS_URL }).connect(); // a client from ioredis works too
const withRedis = createLimiter({ store: redisStore(redis), rules: [slidingWindow({ limit: 100, per: '1m' })] });

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(postgresSchema()); // creates the table, once
const store = postgresStore(pool);
const withPostgres = createLimiter({ store, rules: [slidingWindow({ limit: 100, per: '1m' })] });
setInterval(() => void store.cleanUp().catch(console.error), 3_600_000); // removes counters that no longer matter
```

Each check is one step in the store, so parallel requests cannot pass the limit together. If the store cannot be reached
within a second, requests are let through. Set `ifStoreFails: 'deny'` where that would be worse than refusing, such as
for sign-ins.

### Headers

Replies carry `RateLimit` and `RateLimit-Policy` from version 12 of the
[IETF draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/), and the `X-RateLimit-*` headers
that most clients read today. Refused requests also get `Retry-After`, and a body as `application/problem+json`. Limits
in dollars are never shown. `headers: false` turns the headers off.

## Fail over between anything

```ts
import { createFailover } from 'ai-failover-kit';

const sendSms = createFailover({
  timeout: '5s',
  targets: {
    first: async (to: string, { signal }) => (await fetch(`https://sms-one.example/${to}`, { signal })).status,
    second: async (to: string, { signal }) => (await fetch(`https://sms-two.example/${to}`, { signal })).status,
  },
  onAttempt: (attempt) => console.log(attempt.target, attempt.result, attempt.reason ?? ''),
});

const { value, target } = await sendSms('+100000');
```

A target has failed when its function throws, or takes longer than `timeout`. `fetch` does not throw for a `500`, so check
`response.ok` yourself.

| It throws an error | What happens |
|:--|:--|
| Without a `status`, or with `401`, `403`, `404`, `408`, `429` or `5xx` | The next target is tried |
| With another `4xx`, such as `400` | The error is thrown, since the request itself is wrong |
| From every target | `FailoverError`, with all `attempts` and `retryAfterMs` |

After three failures in a row, a target rests for 30 seconds. Then one request tests it. Change that with
`breaker: { failures: 5, rest: '1m' }`, and decide yourself what an error means with `judge`.

> Only fail over what may safely happen twice. A provider that timed out may still have sent the message.

## Fail over between AI providers

```ts
import { createAI } from 'ai-failover-kit';

const ai = createAI({
  providers: {
    groq: { apiKey: process.env.GROQ_API_KEY },
    anthropic: { apiKey: process.env.ANTHROPIC_API_KEY },
    office: { type: 'custom', baseUrl: 'http://gpu-server:8000/v1', maxParallel: 10 },
  },
  models: {
    fast: ['groq/llama-3.3-70b-versatile', 'office/my-model'],
    smart: [{ target: 'anthropic/claude-opus-5-6', inputPrice: 4, outputPrice: 20 }, 'groq/llama-3.3-70b-versatile'],
  },
});

const reply = await ai.chat({ model: 'fast', messages: [{ role: 'user', content: 'Hello' }] });
console.log(reply.text, reply.provider, reply.costUsd);

for await (const text of await ai.stream({ model: 'smart', messages: [{ role: 'user', content: 'Hello' }] })) {
  process.stdout.write(text);
}
```

Requests and replies use the OpenAI format, and are translated for Claude. A provider without a key is left out. Prices
are dollars per million tokens, so check them with your provider. Only the ones you fill in count towards `costUsd`.

**Already using the OpenAI SDK?** Keep your code and change one line:

```ts
import OpenAI from 'openai';

const openai = new OpenAI({ apiKey: 'not used', fetch: ai.fetch() });
```

It answers chat completions, embeddings and the list of models. Other calls, such as the Responses API, get a `404`.

### With a budget for each user

```ts
import { concurrency, createAI, createLimiter, quota, slidingWindow } from 'ai-failover-kit';

const ai = createAI({
  providers: { groq: { apiKey: process.env.GROQ_API_KEY }, mistral: { apiKey: process.env.MISTRAL_API_KEY } },
  models: {
    fast: [
      { target: 'groq/llama-3.3-70b-versatile', inputPrice: 0.59, outputPrice: 0.79 },
      { target: 'mistral/mistral-small-latest', inputPrice: 0.1, outputPrice: 0.3 },
    ],
  },
  limiter: createLimiter({
    rules: [
      slidingWindow({ limit: 20, per: '1m' }),
      quota({ name: 'budget', unit: 'usd', limit: 0.5, per: 'day' }),
      concurrency({ limit: 2 }),
    ],
  }),
});

await ai.chat({ model: 'fast', max_tokens: 500, messages: [{ role: 'user', content: 'Hello' }] }, { key: 'user-1' });
```

The highest cost a request could have is reserved before the call, and replaced by the real one after it. So parallel
requests cannot spend the same money twice. Set `max_tokens`, since without it 4096 are assumed.

## Good to know

- **Behind a proxy**, set `trust proxy` in Express or `trustProxy` in Fastify. Otherwise everybody has the address of the
  proxy and shares one limit.
- **Redis Cluster** needs all keys of one check in one place. Put rules with `shared: true` in a limiter of their own.
- **The breaker** lives in each process, so every server finds out for itself which targets are down.
- **A stream** can move to the next provider until its first piece has arrived, but not after that.
- **The budget is strict, not exact.** Input tokens are estimated from the length of the text.

Do you want the same as a service, with teams, keys and a dashboard? That is the
[AI Failover gateway](https://github.com/Darsh-Nandu/ai-failover), which is built on this package.

## License

[MIT](LICENSE)
