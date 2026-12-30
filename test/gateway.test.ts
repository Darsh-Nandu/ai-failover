import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/index.ts';
import { migrate } from '../src/db/index.ts';
import { CONFIG, failReply, okReply, openTestDb, readEvents, setup, sse, textChunk, usageChunk } from './helpers.ts';

let db: Db;
before(async () => {
  db = await openTestDb();
});
after(() => db.close());

const answer = async (res: Response) => ((await res.json()) as any).choices[0].message.content;
const errorCode = async (res: Response) => ((await res.json()) as any).error.code;

// ---------------------------------------------------------------- access

test('migrations run once', async () => {
  assert.equal(await migrate(db), 0);
});

test('a request needs a valid key', async () => {
  const g = await setup(db);
  const t = await g.team();
  assert.equal((await g.chat(null)).status, 401);
  assert.equal((await g.chat('gw_wrong')).status, 401);
  assert.equal((await g.chat(t.key)).status, 200);
  await g.admin('DELETE', `/keys/${t.keyId}`);
  assert.equal((await g.chat(t.key)).status, 401);
});

test('a disabled team is refused', async () => {
  const g = await setup(db);
  const t = await g.team({ disabled: true });
  assert.equal((await g.chat(t.key)).status, 403);
});

test('a team only sees the models it may use', async () => {
  const g = await setup(db);
  const t = await g.team({ allowed_models: ['free'] });
  const list = (await (await g.request('GET', '/v1/models', t.key)).json()) as any;
  assert.deepEqual(list.data.map((m: any) => m.id), ['free']);
  const res = await g.chat(t.key);
  assert.equal(res.status, 404);
  assert.equal(await errorCode(res), 'model_not_found');
});

test('keys are stored as hashes only', async () => {
  const g = await setup(db);
  const t = await g.team();
  const rows = await db.query('SELECT * FROM api_keys');
  assert.ok(!JSON.stringify(rows).includes(t.key));
});

test('the admin API needs the admin key and checks its input', async () => {
  const g = await setup(db);
  const t = await g.team();
  assert.equal((await g.request('GET', '/admin/teams', null)).status, 401);
  assert.equal((await g.request('GET', '/admin/teams', t.key)).status, 401);
  assert.equal((await g.admin('POST', '/teams', { name: t.name })).status, 409);
  assert.equal((await g.admin('POST', '/teams', { name: 'x', budget_usd: -1 })).status, 400);
  assert.equal((await g.admin('POST', '/teams', { name: 'x', budget: 5 })).status, 400);
  assert.equal((await g.admin('PATCH', '/teams/not-an-id', {})).status, 404);
  assert.equal((await g.admin('POST', `/teams/${crypto.randomUUID()}/keys`, { name: 'x' })).status, 404);
  const changed = await g.admin('PATCH', `/teams/${t.id}`, { budget_usd: 2.5, rpm: 7 });
  assert.equal(changed.body.budget_usd, 2.5);
  assert.equal(changed.body.rpm, 7);
  assert.equal(changed.body.name, t.name);
  assert.equal((await g.admin('PATCH', `/teams/${t.id}`, { budget_usd: null })).body.budget_usd, null);
});

// ---------------------------------------------------------------- failover

test('the first target answers and the provider key stays inside', async () => {
  const g = await setup(db);
  const t = await g.team();
  const res = await g.chat(t.key, { temperature: 0.5 });
  assert.equal(res.headers.get('x-gateway-provider'), 'one');
  assert.equal(await answer(res), 'hello');
  assert.equal(g.sent.length, 1);
  assert.equal(g.sent[0]!.url, 'https://one.test/v1/chat/completions');
  assert.equal(g.sent[0]!.headers.authorization, 'Bearer key-one');
  assert.equal(g.sent[0]!.body.model, 'm1');
  assert.equal(g.sent[0]!.body.temperature, 0.5);
});

for (const [name, handler] of Object.entries({
  '429': () => failReply(429),
  '500': () => failReply(500),
  'a rejected provider key': () => failReply(401),
  'a missing model': () => failReply(404),
  'a refused connection': () => Promise.reject(new TypeError('fetch failed')),
  'a reply that never comes': () => new Promise<Response>(() => {}),
  'a reply that is not JSON': () => new Response('<html>'),
})) {
  test(`the next target takes over after ${name}`, async () => {
    const g = await setup(db, { 'one.test': handler, 'two.test': () => okReply('from two') });
    const t = await g.team();
    const res = await g.chat(t.key);
    assert.equal(res.status, 200);
    assert.equal(await answer(res), 'from two');
    const log = await g.lastLog();
    assert.deepEqual(log.attempts.map((a: any) => a.result), ['failed', 'ok']);
    assert.equal(log.provider, 'two');
  });
}

test('a bad request goes back to the caller without failover', async () => {
  const g = await setup(db, { 'one.test': () => failReply(400) });
  const t = await g.team();
  const res = await g.chat(t.key);
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as any).error.message, /failed with 400/);
  assert.equal(g.sent.length, 1);
});

test('when every target fails the caller gets 503 and pays nothing', async () => {
  const g = await setup(db, { 'one.test': () => failReply(500), 'two.test': () => failReply(429, { 'retry-after': '20' }) });
  const t = await g.team({ budget_usd: 1 });
  const res = await g.chat(t.key);
  assert.equal(res.status, 503);
  assert.ok(res.headers.get('retry-after'));
  const { error } = (await res.json()) as any;
  assert.deepEqual(error.attempts.map((a: any) => [a.provider, a.status]), [['one', 500], ['two', 429]]);
  const status = await g.spent(t.id);
  assert.equal(status.spent_usd, 0);
  assert.equal(status.reserved_usd, 0);
});

test('a failing target is rested, then tested with one request', async () => {
  let broken = true;
  const g = await setup(db, { 'one.test': () => (broken ? failReply(500) : okReply('back')) });
  const t = await g.team();
  await g.chat(t.key);
  await g.chat(t.key); // the second failure in a row opens the circuit
  g.sent.length = 0;
  await g.chat(t.key);
  assert.deepEqual(g.sent.map((s) => s.host), ['two.test']);
  assert.equal((await g.lastLog()).attempts[0].reason, 'circuit_open');

  g.clock.now += 1001;
  g.sent.length = 0;
  await Promise.all([g.chat(t.key), g.chat(t.key), g.chat(t.key)]);
  assert.equal(g.sent.filter((s) => s.host === 'one.test').length, 1);

  broken = false;
  g.clock.now += 1001;
  assert.equal(await answer(await g.chat(t.key)), 'back');
  assert.equal(await answer(await g.chat(t.key)), 'back');
});

test('Retry-After rests a target at once', async () => {
  const g = await setup(db, { 'one.test': () => failReply(429, { 'retry-after': '60' }) });
  const t = await g.team();
  await g.chat(t.key);
  g.clock.now += 59_000;
  await g.chat(t.key);
  assert.equal(g.sent.filter((s) => s.host === 'one.test').length, 1);
  g.clock.now += 1_001;
  await g.chat(t.key);
  assert.equal(g.sent.filter((s) => s.host === 'one.test').length, 2);
});

test('requests over the concurrency limit go to the next target', async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const yaml = `
providers:
  one: { type: custom, base_url: "https://one.test/v1", max_concurrency: 1 }
  two: { type: custom, base_url: "https://two.test/v1" }
models: { main: { targets: [{ provider: one, model: a }, { provider: two, model: b }] } }`;
  const g = await setup(db, { 'one.test': async () => (await gate, okReply()) }, yaml);
  const t = await g.team();
  const first = g.chat(t.key);
  while (g.sent.length === 0) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await g.chat(t.key)).headers.get('x-gateway-provider'), 'two');
  release();
  assert.equal((await first).headers.get('x-gateway-provider'), 'one');
  assert.equal((await g.chat(t.key)).headers.get('x-gateway-provider'), 'one');
});

// ---------------------------------------------------------------- budgets and rate limits

test('cost is billed at the price of the target that answered', async () => {
  const g = await setup(db, { 'one.test': () => failReply(500) });
  const t = await g.team();
  await g.chat(t.key);
  // 100 input at $10 and 50 output at $20 per million
  assert.equal((await g.spent(t.id)).spent_usd, 0.002);
  const { usage } = (await g.admin('GET', '/usage')).body;
  assert.equal(usage.length, 1);
  assert.deepEqual([usage[0].provider, usage[0].input_tokens, usage[0].output_tokens], ['two', 100, 50]);
});

test('a used up budget blocks with 402, and free models keep working', async () => {
  const g = await setup(db);
  const t = await g.team({ budget_usd: 0.0021 });
  const first = await g.chat(t.key); // may cost up to 0.00205, really costs 0.0002
  assert.equal(first.status, 200);
  const second = await g.chat(t.key);
  assert.equal(second.status, 402);
  assert.equal(await errorCode(second), 'budget_exceeded');
  assert.equal(g.sent.length, 1);
  assert.equal((await g.lastLog()).outcome, 'blocked');
  assert.equal((await g.chat(t.key, { model: 'free' })).status, 200);
});

test('a caller can choose which provider is asked first', async () => {
  const g = await setup(db, { 'two.test': () => (g.sent.length > 1 ? failReply(500) : okReply()) });
  const t = await g.team();
  const start = (first: string) => g.chat(t.key, {}, { headers: { authorization: `Bearer ${t.key}`, 'content-type': 'application/json', 'x-gateway-first': first } });
  const chosen = await start('two');
  assert.equal(chosen.headers.get('x-gateway-attempts'), 'two:200');
  // The others still step in when it fails
  const saved = await start('two');
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get('x-gateway-attempts'), 'two:500, one:200');
  const wrong = await start('three');
  assert.equal(wrong.status, 400);
  assert.equal(await errorCode(wrong), 'unknown_provider');
  assert.equal(g.sent.length, 3);
});

test('parallel requests cannot spend the same money twice', async () => {
  // No provider answers before all twelve requests were admitted or refused, however slow the machine is
  let allDecided = () => {};
  const decided = new Promise<void>((resolve) => (allDecided = resolve));
  let refused = 0;
  const check = () => g.sent.length + refused === 12 && allDecided();
  const g = await setup(db, { 'one.test': async () => (check(), await decided, okReply()) }, CONFIG.replaceAll('timeout_ms: 200', 'timeout_ms: 30000'));
  const t = await g.team({ budget_usd: 0.0065 }); // room for three requests of up to 0.0021
  const all = await Promise.all(Array.from({ length: 12 }, async () => {
    const res = await g.chat(t.key);
    if (res.status === 402) refused++;
    check();
    return res.status;
  }));
  assert.deepEqual([all.filter((s) => s === 200).length, refused], [3, 9]);
  assert.equal((await g.spent(t.id)).reserved_usd, 0);
});

test('a budget holds when every request costs as much as it can', async () => {
  const costly = async () => {
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
    return okReply('hello', { prompt_tokens: 1, completion_tokens: 100, total_tokens: 101 });
  };
  const g = await setup(db, { 'one.test': () => failReply(500), 'two.test': costly });
  const t = await g.team({ budget_usd: 0.0215 }); // room for ten, whether they still hold 0.0021 each or have paid 0.00201
  const all = await Promise.all(Array.from({ length: 40 }, async () => (await g.chat(t.key)).status));
  assert.deepEqual([all.filter((s) => s === 200).length, all.filter((s) => s === 402).length], [10, 30]);
  const { spent_usd, reserved_usd } = await g.spent(t.id);
  assert.ok(spent_usd <= 0.0215 && spent_usd > 0.02, `spent ${spent_usd}`);
  assert.equal(reserved_usd, 0);
});

test('a budget starts again with the next period', async () => {
  const g = await setup(db);
  const t = await g.team({ budget_usd: 0.0021, budget_period: 'day' });
  await g.chat(t.key);
  assert.equal((await g.chat(t.key)).status, 402);
  g.clock.now += 24 * 3_600_000;
  assert.equal((await g.chat(t.key)).status, 200);
});

test('requests per minute are limited over a sliding window', async () => {
  const g = await setup(db);
  const t = await g.team({ rpm: 4 });
  const ok = await g.chat(t.key);
  assert.equal(ok.headers.get('x-ratelimit-limit-requests'), '4');
  assert.equal(ok.headers.get('x-ratelimit-remaining-requests'), '3');
  for (let i = 0; i < 3; i++) await g.chat(t.key);
  const blocked = await g.chat(t.key);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '45');
  g.clock.now += 44_000; // into the next minute, where the old one still counts for the most part
  assert.equal((await g.chat(t.key)).status, 429);
  g.clock.now += 1000;
  assert.equal((await g.chat(t.key)).status, 200);
});

test('a team can choose how its limit is counted', async () => {
  const g = await setup(db);
  /** Sends twelve requests at once, waits, and sends twelve more. */
  const passed = async (rate_type: string, ms: number) => {
    const t = await g.team({ rpm: 10, tpm: 100_000, rate_type });
    const round = async () => {
      let ok = 0;
      for (let i = 0; i < 12; i++) if ((await g.chat(t.key)).status === 200) ok++;
      return ok;
    };
    const first = await round();
    g.clock.now += ms;
    return [first, await round()];
  };
  assert.deepEqual(await passed('fixed-window', 60_000), [10, 10]);
  assert.deepEqual(await passed('sliding-window', 30_000), [10, 0]);
  assert.deepEqual(await passed('sliding-log', 59_000), [10, 0]);
  assert.deepEqual(await passed('token-bucket', 30_000), [10, 5]);
  assert.deepEqual(await passed('gcra', 6000), [1, 1]);
  assert.equal((await g.admin('POST', '/teams', { name: 'odd', rate_type: 'magic' })).status, 400);
});

test('tokens per minute count what was really used', async () => {
  const g = await setup(db);
  const t = await g.team({ tpm: 300 });
  assert.equal((await g.chat(t.key)).status, 200); // reserved about 110, used 150
  assert.equal((await g.chat(t.key)).status, 200);
  assert.equal((await g.chat(t.key)).status, 429);
  const tooBig = await g.chat(t.key, { max_tokens: 5000 });
  assert.match(((await tooBig.json()) as any).error.message, /lower max_tokens/);
});

test('missing usage is estimated instead of billed as zero', async () => {
  const g = await setup(db, { 'one.test': () => okReply('x'.repeat(400), null) });
  const t = await g.team();
  await g.chat(t.key);
  const log = await g.lastLog();
  assert.ok(log.input_tokens > 0);
  assert.ok(log.output_tokens >= 100);
});

// ---------------------------------------------------------------- streaming

test('a stream is passed on and billed, without the usage chunk nobody asked for', async () => {
  const g = await setup(db, { 'one.test': () => sse([textChunk('Hel'), textChunk('lo', 'stop'), usageChunk, '[DONE]']) });
  const t = await g.team();
  const res = await g.chat(t.key, { stream: true });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const events = await readEvents(res);
  assert.equal(events.slice(0, 2).map((e) => e.choices[0].delta.content).join(''), 'Hello');
  assert.deepEqual(events.slice(2), ['[DONE]']);
  assert.deepEqual(g.sent[0]!.body.stream_options, { include_usage: true });
  const log = await g.lastLog();
  assert.deepEqual([log.input_tokens, log.output_tokens, log.stream, log.outcome], [10, 5, true, 'ok']);

  const asked = await readEvents(await g.chat(t.key, { stream: true, stream_options: { include_usage: true } }));
  assert.equal(asked.at(-2).usage.total_tokens, 15);
});

test('a stream that fails before its first chunk moves on', async () => {
  const g = await setup(db, {
    'one.test': () => sse([], 'hang'),
    'two.test': () => sse([textChunk('two', 'stop'), usageChunk, '[DONE]']),
  });
  const t = await g.team();
  const res = await g.chat(t.key, { stream: true });
  assert.equal(res.headers.get('x-gateway-provider'), 'two');
  assert.equal((await readEvents(res))[0].choices[0].delta.content, 'two');
});

for (const how of ['close', 'error', 'hang'] as const) {
  test(`a stream that breaks in the middle ends with an error (${how})`, async () => {
    const g = await setup(db, { 'one.test': () => sse([textChunk('some text')], how) });
    const t = await g.team();
    const events = await readEvents(await g.chat(t.key, { stream: true }));
    assert.equal(events.at(-1).error.code, 'stream_cut');
    assert.equal(g.sent.length, 1);
    const log = await g.lastLog();
    assert.equal(log.outcome, 'failed');
    assert.ok(log.output_tokens > 0);
    assert.equal((await g.spent(t.id)).reserved_usd, 0);
  });
}

test('a caller who leaves stops the provider and pays for what was sent', async () => {
  let signal: AbortSignal | null | undefined;
  const g = await setup(db, {
    'one.test': (_s, init) => {
      signal = init.signal;
      return sse([textChunk('a long text')], 'hang');
    },
  });
  const t = await g.team();
  const reader = (await g.chat(t.key, { stream: true })).body!.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(signal!.aborted, true);
  const log = await g.lastLog();
  assert.equal(log.outcome, 'cancelled');
  assert.ok(log.output_tokens > 0);
  assert.equal((await g.spent(t.id)).reserved_usd, 0);
});

test('a caller who leaves before the reply does not trigger failover', async () => {
  const g = await setup(db, { 'one.test': () => new Promise<Response>(() => {}) });
  const t = await g.team();
  const aborter = new AbortController();
  const pending = g.chat(t.key, {}, { signal: aborter.signal });
  while (g.sent.length === 0) await new Promise((r) => setTimeout(r, 5));
  aborter.abort();
  assert.equal((await pending).status, 499);
  assert.deepEqual(g.sent.map((s) => s.host), ['one.test']);
  assert.equal((await g.lastLog()).outcome, 'cancelled');
});

// ---------------------------------------------------------------- other

test('embeddings are passed on and billed by input', async () => {
  const g = await setup(db, {
    'one.test': () => Response.json({ object: 'list', data: [{ embedding: [1, 2] }], usage: { prompt_tokens: 1000, total_tokens: 1000 } }),
  });
  const t = await g.team();
  const res = await g.request('POST', '/v1/embeddings', t.key, { model: 'main', input: 'text' });
  assert.equal(((await res.json()) as any).data.length, 1);
  assert.equal(g.sent[0]!.url, 'https://one.test/v1/embeddings');
  assert.equal((await g.spent(t.id)).spent_usd, 0.001);
});

test('embeddings for a provider without them give a clear error', async () => {
  const g = await setup(db);
  const t = await g.team();
  const res = await g.request('POST', '/v1/embeddings', t.key, { model: 'claude', input: 'text' });
  assert.equal(res.status, 400);
  assert.equal(await errorCode(res), 'unsupported');
});

test('invalid bodies and unknown paths get an OpenAI style error', async () => {
  const g = await setup(db);
  const t = await g.team();
  assert.equal((await g.chat(t.key, { messages: [] })).status, 400);
  const broken = await g.request('POST', '/v1/chat/completions', t.key, undefined, { body: '{' });
  assert.equal(broken.status, 400);
  const res = await g.request('GET', '/v1/nothing', t.key);
  assert.equal(res.status, 404);
  assert.equal(await errorCode(res), 'not_found');
});

test('prompts and replies are not stored', async () => {
  const g = await setup(db, { 'one.test': () => okReply('a-secret-reply') });
  const t = await g.team();
  await g.chat(t.key, { messages: [{ role: 'user', content: 'a-secret-prompt' }] });
  assert.ok(!JSON.stringify(await db.query('SELECT * FROM requests')).includes('a-secret'));
});

test('clean-up removes old rows only', async () => {
  const g = await setup(db);
  const t = await g.team();
  await g.chat(t.key);
  g.clock.now += 5 * 86_400_000;
  await g.chat(t.key);
  await g.store.cleanUp(3);
  assert.equal((await g.admin('GET', '/requests')).body.requests.length, 1);
  assert.equal((await g.admin('GET', '/usage')).body.usage.length, 2);
});

test('no unexpected errors are logged on the way', async () => {
  const g = await setup(db);
  const t = await g.team({ budget_usd: 1, rpm: 100, tpm: 100000 });
  await g.chat(t.key);
  assert.deepEqual(g.errors, []);
});
