// Runs in a project that has installed the packed module, on every version of Node that it supports.
// It uses no TypeScript, because the oldest of them cannot run it.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as kit from 'ai-failover-kit';
import { rateLimit } from 'ai-failover-kit/express';
import { withRateLimit } from 'ai-failover-kit/fetch';

for (const part of ['fastify', 'hono', 'postgres', 'redis']) await import(`ai-failover-kit/${part}`);
assert.equal(typeof rateLimit, 'function');

const limiter = kit.createLimiter({ rules: [kit.slidingWindow({ limit: 1, per: '1m' }), kit.concurrency({ limit: 5 })] });
const handler = withRateLimit({ limiter, key: () => 'me' }, () => new Response('hello'));
assert.equal(await (await handler(new Request('http://x'))).text(), 'hello');
assert.equal((await handler(new Request('http://x'))).status, 429);

const send = kit.createFailover({ timeout: 50, targets: { slow: () => new Promise(() => {}), fast: async (n) => n + 1 } });
assert.deepEqual(await send(1).then((r) => [r.value, r.target]), [2, 'fast']);

const ai = kit.createAI({ providers: { groq: { apiKey: 'k' } }, models: { fast: ['groq/m'] }, fetch: async () => Response.json({ choices: [{ message: { content: 'hi' } }] }) });
assert.equal((await ai.chat({ model: 'fast', messages: [{ role: 'user', content: 'x' }] })).text, 'hi');

const [major] = process.versions.node.split('.').map(Number);
if (major >= 22) assert.equal(typeof createRequire(import.meta.url)('ai-failover-kit').createLimiter, 'function');
console.log(`works on Node ${process.versions.node}`);
