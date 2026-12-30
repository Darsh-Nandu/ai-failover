import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import Fastify from 'fastify';
import { Hono } from 'hono';
import { concurrency, createLimiter, leakyBucket, slidingWindow, type Rule } from '../src/index.ts';
import { rateLimit as forExpress } from '../src/web/express.ts';
import { rateLimit as forFastify } from '../src/web/fastify.ts';
import { networkOf, withRateLimit } from '../src/web/fetch.ts';
import { rateLimit as forHono } from '../src/web/hono.ts';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The same small app in every framework: /hello answers at once, /slow after 60 ms, /throw fails. */
const FRAMEWORKS: Record<string, (rules: Rule[]) => Promise<{ get: (path: string, signal?: AbortSignal) => Promise<Response>; close: () => unknown }>> = {
  async express(rules) {
    const app = express();
    app.use(forExpress({ limiter: createLimiter({ rules }) }));
    app.get('/hello', (_, res) => void res.send('hello'));
    app.get('/slow', async (_, res) => (await wait(60), void res.send('slow')));
    app.get('/throw', () => { throw Object.assign(new Error('x'), { expose: false }); });
    app.use((_e: unknown, _q: unknown, res: any, _n: unknown) => res.status(500).send('error'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { get: (path, signal) => fetch(base + path, { signal }), close: () => (server.closeAllConnections(), server.close()) };
  },
  async fastify(rules) {
    const app = Fastify();
    app.addHook('onRequest', forFastify({ limiter: createLimiter({ rules }) }));
    app.get('/hello', async () => 'hello');
    app.get('/slow', async () => (await wait(60), 'slow'));
    app.get('/throw', async () => { throw new Error('x'); });
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    return { get: (path, signal) => fetch(base + path, { signal }), close: () => app.close() };
  },
  async hono(rules) {
    const app = new Hono();
    app.use(forHono({ limiter: createLimiter({ rules }), key: () => 'someone' }));
    app.get('/hello', (c) => c.text('hello'));
    app.get('/slow', async (c) => (await wait(60), c.text('slow')));
    app.get('/throw', () => { throw new Error('x'); });
    app.onError((_, c) => c.text('error', 500));
    return { get: async (path) => app.request(path), close: () => {} };
  },
  async fetch(rules) {
    const handler = withRateLimit({ limiter: createLimiter({ rules }), key: () => 'someone' }, async (request, extra: string) => {
      if (request.url.endsWith('/slow')) await wait(60);
      if (request.url.endsWith('/throw')) throw new Error('x');
      return new Response(extra);
    });
    return { get: (path) => handler(new Request(`http://x${path}`), 'hello').catch(() => new Response('error', { status: 500 })), close: () => {} };
  },
};

for (const [name, open] of Object.entries(FRAMEWORKS)) {
  test(`${name}: requests are counted, and refused with a reason`, async (t) => {
    const app = await open([slidingWindow({ name: 'per-hour', limit: 2, per: '1h' })]);
    t.after(app.close);
    const first = await app.get('/hello');
    assert.equal(first.status, 200);
    assert.equal(await first.text(), 'hello');
    assert.equal(first.headers.get('ratelimit-policy'), '"per-hour";q=2;w=3600');
    assert.equal(first.headers.get('x-ratelimit-remaining'), '1');
    await (await app.get('/hello')).text();
    const refused = await app.get('/hello');
    assert.equal(refused.status, 429);
    assert.match(refused.headers.get('content-type')!, /^application\/problem\+json/); // Fastify adds a charset
    assert.ok(Number(refused.headers.get('retry-after')) > 0);
    const body: any = await refused.json();
    assert.deepEqual(body['violated-policies'], ['per-hour']);
    assert.match(body.detail, /"per-hour" is used up/);
  });

  test(`${name}: places are given back after the reply, an error and a lost client`, async (t) => {
    const app = await open([concurrency({ limit: 1 })]);
    t.after(app.close);
    const [a, b] = await Promise.all([app.get('/slow'), wait(20).then(() => app.get('/hello'))]);
    assert.deepEqual([a.status, b.status], [200, 429]);
    await a.text();
    await wait(10);
    const failed = await app.get('/throw');
    await failed.text();
    assert.equal(failed.status, 500);
    await wait(10);
    if (name === 'express' || name === 'fastify') {
      const stop = new AbortController();
      const lost = app.get('/slow', stop.signal).catch(() => null);
      await wait(20);
      stop.abort();
      await lost;
      await wait(30);
    }
    const last = await app.get('/hello');
    assert.equal(last.status, 200);
    await last.text();
  });

  test(`${name}: a leaky bucket makes requests wait`, async (t) => {
    const app = await open([leakyBucket({ limit: 20, per: '1s', queue: 2 })]);
    t.after(app.close);
    const started = Date.now();
    const times = await Promise.all([1, 2, 3, 4].map(async () => {
      const r = await app.get('/hello');
      await r.text();
      return [r.status, Date.now() - started] as const;
    }));
    assert.deepEqual(times.map(([s]) => s).sort(), [200, 200, 200, 429]);
    assert.ok(Math.max(...times.map(([, t]) => t)) >= 95, String(times));
  });
}

test('a key of null is not counted, and errors of the app reach its own handler', async () => {
  const limiter = createLimiter({ rules: [slidingWindow({ limit: 1, per: '1h' })] });
  const handler = withRateLimit({ limiter, key: (r) => r.headers.get('x-user'), headers: false, onLimited: () => new Response('own', { status: 418 }) }, () => Response.redirect('http://x/y'));
  const ask = (user?: string) => handler(new Request('http://x', { headers: user ? { 'x-user': user } : {} }));
  for (let i = 0; i < 3; i++) assert.equal((await ask()).status, 302);
  assert.equal((await ask('ann')).headers.has('ratelimit'), false);
  assert.equal((await ask('ann')).status, 418);
});

test('one home counts as one visitor', () => {
  assert.equal(networkOf('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(networkOf('2001:0DB8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
  assert.equal(networkOf('2001:db8::1'), '2001:db8:0:0::/64');
});
