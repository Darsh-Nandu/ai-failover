import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/index.ts';
import { networkOf } from '#kit/web/address';
import { createThrottle } from '../src/network.ts';
import { ADMIN_KEY, CONFIG, failReply, okReply, openTestDb, readEvents, setup, sse, textChunk, usageChunk } from './helpers.ts';

let db: Db;
before(async () => {
  db = await openTestDb();
});
after(() => db.close());

const VISITORS = `${CONFIG}
visitors: { hours: 24, models: [main], requests_per_day: 4, workspaces_per_day: 2, total_requests_per_day: 6, max_tokens: 50, max_parallel: 2, budget_usd: 1, rpm: 100, tpm: 100000 }
`;
const code = async (res: Response) => ((await res.json()) as any).error.code;

// ---------------------------------------------------------------- practice outages

test('a practice outage moves the team on without asking the provider', async () => {
  const g = await setup(db);
  const t = await g.team({ outages: { one: 'down' } });
  const res = await g.chat(t.key);
  assert.equal(res.headers.get('x-gateway-attempts'), 'one:503, two:200');
  assert.deepEqual(g.sent.map((s) => s.host), ['two.test']);
  const [first, second] = (await g.lastLog()).attempts;
  assert.equal(first.practice, true);
  assert.equal(second.practice, undefined);
  assert.deepEqual(g.lines[0]!.tried, ['one:practice_503', 'two:200']);
});

test('a practice outage never touches another team', async () => {
  const g = await setup(db);
  const practising = await g.team({ outages: { one: 'limited' } });
  const other = await g.team();
  for (let i = 0; i < 3; i++) await g.chat(practising.key); // two failures are enough to rest a target
  assert.equal((await g.lastLog()).attempts[0].reason, 'circuit_open');
  assert.equal((await g.chat(other.key)).headers.get('x-gateway-provider'), 'one');

  const states = async (query: string) => (await g.admin('GET', `/models${query}`)).body.models[0].targets.map((x: any) => x.state);
  assert.deepEqual(await states(''), ['ready', 'ready']);
  assert.deepEqual(await states(`?team=${practising.id}`), ['resting', 'ready']);

  await g.admin('PATCH', `/teams/${practising.id}`, { outages: {} });
  assert.equal((await g.chat(practising.key)).headers.get('x-gateway-provider'), 'one');
});

test('every way to fail is reported like the real thing', async () => {
  const g = await setup(db);
  for (const [outage, reason, status] of [['down', 'server_error', 503], ['limited', 'rate_limited', 429], ['slow', 'timeout', undefined]] as const) {
    const t = await g.team({ outages: { one: outage } });
    await g.chat(t.key);
    const [first] = (await g.lastLog()).attempts;
    assert.equal(first.reason, reason);
    assert.equal(first.status, status);
  }
  assert.equal((await g.admin('POST', '/teams', { name: 'x', outages: { nobody: 'down' } })).status, 400);
});

test('with every provider in a practice outage the app gets 503', async () => {
  const g = await setup(db);
  const t = await g.team({ outages: { one: 'down', two: 'down' } });
  const res = await g.chat(t.key);
  assert.equal(res.status, 503);
  assert.ok(Number(res.headers.get('retry-after')) >= 1);
  assert.equal(g.sent.length, 0);
});

// ---------------------------------------------------------------- visitors

test('a gateway takes no visitors unless told to', async () => {
  const g = await setup(db);
  assert.equal((await g.visit()).status, 404);
  assert.equal(((await (await g.request('GET', '/info', null)).json()) as any).visitors, null);
});

test('a visitor gets a workspace with a key that works', async () => {
  const g = await setup(db, {}, VISITORS);
  const info = ((await (await g.request('GET', '/info', null)).json()) as any).visitors;
  assert.deepEqual(info.models.map((m: any) => m.name), ['main']);
  assert.ok(!JSON.stringify(info).includes('key-one'));

  const { status, body } = await g.visit();
  assert.equal(status, 201);
  assert.equal(body.visitor.requests_left, 4);
  assert.equal((await g.chat(body.key)).status, 200);
  const me = (await g.mine('GET', '', body.key)).body;
  assert.equal(me.visitor.requests_left, 3);
  assert.ok(me.team.spent_usd > 0);
  assert.equal((await g.chat(body.key, { model: 'free' })).status, 404);
  assert.equal(g.lines[0]!.team, 'visitors');
});

test('replies to visitors are kept short', async () => {
  const g = await setup(db, {}, VISITORS);
  const { key } = (await g.visit()).body;
  await g.chat(key, { max_tokens: 5000, n: 5 });
  await g.chat(key, { max_tokens: undefined, max_completion_tokens: 20 });
  assert.deepEqual(g.sent.map((s) => [s.body.max_tokens, s.body.max_completion_tokens, s.body.n]), [[50, undefined, undefined], [20, undefined, undefined]]);
});

test('the daily limit follows the visitor, not the workspace', async () => {
  const g = await setup(db, {}, VISITORS);
  const first = (await g.visit()).body.key;
  const second = (await g.visit()).body.key;
  assert.equal((await g.visit()).status, 429);
  for (const key of [first, first, second, second]) assert.equal((await g.chat(key)).status, 200);
  const over = await g.chat(second);
  assert.equal(over.status, 402);
  assert.equal(await code(over), 'free_requests_used');
  assert.equal((await g.lastLog()).outcome, 'blocked');

  // Someone else still gets the rest of what all visitors share: two of six
  const other = (await g.visit('198.51.100.1')).body.key;
  assert.deepEqual([(await g.chat(other)).status, (await g.chat(other)).status, (await g.chat(other)).status], [200, 200, 402]);

  g.clock.now += 14 * 3_600_000; // the next day in UTC
  assert.equal((await g.chat(first)).status, 200);
});

test('parallel requests of a visitor cannot pass the limits', async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const g = await setup(db, { 'one.test': async () => (await gate, okReply()) }, VISITORS.replace('timeout_ms: 200', 'timeout_ms: 5000'));
  const { key } = (await g.visit()).body;
  const all = Array.from({ length: 5 }, () => g.chat(key));
  const refused = (await Promise.race([Promise.all(all.map((p) => Promise.race([p, new Promise<null>((r) => setTimeout(r, 300, null))])))])).filter(Boolean) as Response[];
  assert.deepEqual(refused.map((r) => r.status), [429, 429, 429]);
  release();
  await Promise.all(all);
  assert.equal((await g.chat(key)).status, 200); // the places are free again
});

test('a stream keeps its place until it ends', async () => {
  const g = await setup(db, { 'one.test': () => sse([textChunk('a'), textChunk('', 'stop'), usageChunk, '[DONE]']) }, VISITORS);
  const { key } = (await g.visit()).body;
  const open = [await g.chat(key, { stream: true }), await g.chat(key, { stream: true })];
  assert.equal((await g.chat(key)).status, 429);
  for (const res of open) await readEvents(res);
  assert.equal((await g.chat(key, { stream: true })).status, 200);
});

test('visitors change only their own workspace, and only downwards', async () => {
  const g = await setup(db, {}, VISITORS);
  const { key } = (await g.visit()).body;
  assert.deepEqual((await g.mine('PATCH', '', key, { outages: { one: 'down' } })).body.team.outages, { one: 'down' });
  assert.equal((await g.mine('GET', '/models', key)).body.models[0].targets[0].outage, 'down');
  assert.equal((await g.mine('PATCH', '', key, { budget_usd: 2 })).status, 400);
  assert.equal((await g.mine('PATCH', '', key, { rpm: 101 })).status, 400);
  assert.equal((await g.mine('PATCH', '', key, { rate_type: 'gcra' })).body.team.rate_type, 'gcra');
  assert.equal((await g.mine('PATCH', '', key, { rate_type: 'none' })).status, 400);
  assert.equal((await g.mine('PATCH', '', key, { allowed_models: null })).status, 400);
  assert.equal((await g.mine('PATCH', '', key, { budget_usd: 0 })).status, 200);
  assert.equal(await code(await g.chat(key)), 'budget_exceeded');
  assert.equal((await g.request('GET', '/admin/teams', key)).status, 401);

  assert.equal((await g.mine('DELETE', '', key)).status, 204);
  assert.equal((await g.chat(key)).status, 401);
});

test('a workspace expires and leaves nothing behind but the daily count', async () => {
  const g = await setup(db, {}, VISITORS);
  const { key } = (await g.visit()).body;
  await g.chat(key);
  g.clock.now += 24 * 3_600_000 + 1;
  const res = await g.chat(key);
  assert.equal(res.status, 401);
  assert.equal(await code(res), 'workspace_expired');
  await g.store.cleanUp(30);
  assert.deepEqual(await db.query('SELECT * FROM teams'), []);
  assert.deepEqual(await db.query('SELECT * FROM requests'), []);
  const days = await db.query<any>('SELECT visitor, requests FROM visitor_days');
  assert.deepEqual(days.map((d) => d.requests), [1]);
  assert.ok(!JSON.stringify(days).includes('203.0.113')); // the address itself is never stored
});

test('the owner sees visitors as one number, not as teams', async () => {
  const g = await setup(db, {}, VISITORS);
  await g.chat((await g.visit()).body.key);
  await g.visit('198.51.100.1');
  const { teams, visitors } = (await g.admin('GET', '/teams')).body;
  assert.deepEqual(teams, []);
  assert.deepEqual(visitors, { today: 2, requests_today: 1, requests_per_day: 6 });
});

test('refused requests of a visitor cannot fill the log', async () => {
  const g = await setup(db, {}, VISITORS);
  const { key } = (await g.visit()).body;
  await g.mine('PATCH', '', key, { budget_usd: 0 });
  for (let i = 0; i < 120; i++) await g.chat(key);
  const [row] = await db.query<any>('SELECT count(*) AS n FROM requests');
  assert.ok(Number(row.n) < 101);
});

// ---------------------------------------------------------------- a team's own view

test('an app key reads its own team and changes nothing', async () => {
  const g = await setup(db);
  const [a, b] = [await g.team({ budget_usd: 5 }), await g.team()];
  await g.chat(a.key);
  await g.chat(b.key);
  assert.equal((await g.mine('GET', '', a.key)).body.team.name, a.name);
  assert.equal((await g.mine('GET', '', a.key)).body.visitor, null);
  assert.deepEqual((await g.mine('GET', `/requests?team=${b.id}`, a.key)).body.requests.map((r: any) => r.team), [a.name]);
  assert.equal((await g.mine('PATCH', '', a.key, { budget_usd: 0 })).status, 403);
  assert.equal((await g.mine('DELETE', '', a.key)).status, 403);
  assert.equal((await g.mine('GET', '', 'gw_wrong')).status, 401);
});

test('statistics add up, for one team and for all', async () => {
  const g = await setup(db, { 'one.test': (s) => (s.body.messages[0].content === 'fail' ? failReply(500) : okReply()) });
  const [a, b] = [await g.team(), await g.team({ budget_usd: 0 })];
  await g.chat(a.key);
  await g.chat(a.key, { messages: [{ role: 'user', content: 'fail' }] });
  await g.chat(b.key); // blocked by its budget
  const all = (await g.admin('GET', '/stats?hours=1')).body;
  const count = (stats: any, test: (x: any) => boolean) => stats.buckets.filter(test).reduce((n: number, x: any) => n + x.requests, 0);
  assert.equal(count(all, () => true), 3);
  assert.equal(count(all, (x) => x.switched), 1);
  assert.equal(count(all, (x) => x.outcome === 'blocked'), 1);
  assert.deepEqual(all.providers.map((p: any) => [p.provider, p.asked, p.failed]), [['one', 2, 1], ['two', 1, 0]]);
  assert.equal(typeof all.median_ms, 'number');
  const [first] = all.buckets;
  assert.ok(Date.parse(first.at) >= Date.parse(all.from) && Date.parse(first.at) <= g.clock.now);
  assert.equal(count((await g.admin('GET', `/stats?hours=720&team=${b.id}`)).body, () => true), 1);
  assert.equal(count((await g.mine('GET', '/stats', a.key)).body, () => true), 2);
  assert.equal((await g.admin('GET', '/requests?outcome=switched')).body.requests.length, 1);
});

test('a deleted team is gone with its keys', async () => {
  const g = await setup(db);
  const t = await g.team();
  assert.equal((await g.admin('DELETE', `/teams/${t.id}`)).status, 204);
  assert.equal((await g.chat(t.key)).status, 401);
  assert.equal((await g.admin('DELETE', `/teams/${t.id}`)).status, 404);
});

// ---------------------------------------------------------------- protection

test('every reply has a request id, and the log knows it', async () => {
  const g = await setup(db);
  const t = await g.team();
  const res = await g.chat(t.key);
  assert.equal((await g.lastLog()).id, res.headers.get('x-request-id'));
  await g.admin('PATCH', `/teams/${t.id}`, { budget_usd: 0 });
  const refused = await g.chat(t.key);
  assert.equal((await g.lastLog()).id, refused.headers.get('x-request-id'));
  assert.ok((await g.chat(null)).headers.get('x-request-id'));
});

test('guessing the admin key is slowed down for that address only', async () => {
  const g = await setup(db);
  const attempt = (key: string, address: string) =>
    g.app.request('/admin/teams', { headers: { authorization: `Bearer ${key}`, 'x-test-address': address } });
  for (let i = 0; i < 10; i++) assert.equal((await attempt('wrong', '198.51.100.9')).status, 401);
  assert.equal((await attempt(ADMIN_KEY, '198.51.100.9')).status, 429);
  assert.equal((await attempt(ADMIN_KEY, '198.51.100.10')).status, 200);
  g.clock.now += 10 * 60_000;
  assert.equal((await attempt(ADMIN_KEY, '198.51.100.9')).status, 200);
});

test('a full gateway asks to come back, and a large body is refused', async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const g = await setup(db, { 'two.test': async () => (await gate, okReply()) }, CONFIG.replace('settings: {', 'settings: { max_parallel: 1, max_body_mb: 0.001,').replace('provider: one, model: m1, input_price: 1, output_price: 2', 'provider: two, model: m1'));
  const t = await g.team();
  const first = g.chat(t.key);
  while (g.sent.length === 0) await new Promise((r) => setTimeout(r, 5));
  const second = await g.chat(t.key);
  assert.equal(second.status, 503);
  assert.equal(await code(second), 'gateway_busy');
  release();
  assert.equal((await first).status, 200);
  const large = await g.chat(t.key, { messages: [{ role: 'user', content: 'x'.repeat(3000) }] });
  assert.equal(large.status, 413);
});

test('a target can add fields of its own', async () => {
  const g = await setup(db, {}, CONFIG.replace('model: m1, input_price: 1', 'model: m1, params: { reasoning_effort: low }, input_price: 1'));
  await g.chat((await g.team()).key);
  assert.equal(g.sent[0]!.body.reasoning_effort, 'low');
});

test('addresses of one home count as one visitor', () => {
  assert.equal(networkOf('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(networkOf('2001:db8:1:2:aaaa::1'), networkOf('2001:0db8:0001:0002::2'));
  assert.notEqual(networkOf('2001:db8:1:2::1'), networkOf('2001:db8:1:3::1'));
  assert.equal(networkOf('::1'), '0:0:0:0::/64');
});

test('the throttle forgets with time and stays small', () => {
  let now = 0;
  const t = createThrottle(1, 100, () => now);
  for (let i = 0; i < 12_000; i++) t.add(String(i));
  assert.equal(t.blockedMs('11999'), 100);
  assert.equal(t.blockedMs('0'), 0);
  now = 100;
  assert.equal(t.blockedMs('11999'), 0);
});
