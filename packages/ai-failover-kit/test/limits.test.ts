import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  concurrency, createLimiter, fixedWindow, gcra, leakyBucket, memoryStore, quota, RateLimitError, slidingLog, slidingWindow, tokenBucket,
  type LimiterOptions, type Rule,
} from '../src/limits/index.ts';
import { random } from './stores.ts';

const START = Date.UTC(2026, 0, 1);

/** A limiter with a clock that only moves when told to. */
function setup(rules: Rule[], options: Partial<LimiterOptions> = {}) {
  let time = START;
  const limiter = createLimiter({ rules, store: memoryStore({ now: () => time }), ...options });
  const take = async (n: number, key = 'a') => {
    let passed = 0;
    for (let i = 0; i < n; i++) if ((await limiter.check(key)).ok) passed++;
    return passed;
  };
  return { limiter, take, pass: (ms: number) => void (time += ms), at: (ms: number) => void (time = ms), now: () => time };
}

test('a fixed window starts again at zero, and lets twice the limit through at its edge', async () => {
  const t = setup([fixedWindow({ limit: 10, per: '1m' })]);
  t.pass(59_000);
  assert.equal(await t.take(15), 10);
  const refused = await t.limiter.check('a');
  assert.equal(refused.retryAfterMs, 1000);
  t.pass(1000);
  assert.equal(await t.take(15), 10);
});

test('a sliding window has no burst at the edge', async () => {
  const t = setup([slidingWindow({ limit: 10, per: '1m' })]);
  t.pass(59_000);
  assert.equal(await t.take(15), 10);
  t.pass(1000);
  assert.equal(await t.take(15), 0);
  const { retryAfterMs } = await t.limiter.check('a');
  assert.equal(retryAfterMs, 6000);
  t.pass(6000);
  assert.equal(await t.take(15), 1);
});

test('a sliding log is exact', async () => {
  const t = setup([slidingLog({ limit: 3, per: '15m' })]);
  assert.equal(await t.take(1), 1);
  t.pass(300_000);
  assert.equal(await t.take(5), 2);
  assert.equal((await t.limiter.check('a')).retryAfterMs, 600_000);
  t.pass(600_000);
  assert.equal(await t.take(5), 1);
});

test('a token bucket allows a burst and then a steady rate', async () => {
  const t = setup([tokenBucket({ capacity: 20, refill: 5, per: '1s' })]);
  assert.equal(await t.take(30), 20);
  assert.equal((await t.limiter.check('a')).retryAfterMs, 200);
  t.pass(1000);
  assert.equal(await t.take(30), 5);
  t.pass(3_600_000);
  assert.equal(await t.take(30), 20);
});

test('GCRA spaces requests evenly, plus a burst', async () => {
  const strict = setup([gcra({ limit: 60, per: '1m' })]);
  assert.equal(await strict.take(5), 1);
  strict.pass(999);
  assert.equal(await strict.take(5), 0);
  strict.pass(1);
  assert.equal(await strict.take(5), 1);
  const relaxed = setup([gcra({ limit: 60, per: '1m', burst: 5 })]);
  assert.equal(await relaxed.take(9), 5);
  relaxed.pass(2000);
  assert.equal(await relaxed.take(9), 2);
});

test('a leaky bucket lets requests wait, and refuses only when its queue is full', async () => {
  const t = setup([leakyBucket({ limit: 2, per: '1s', queue: 3 })]);
  const delays = [];
  for (let i = 0; i < 4; i++) delays.push((await t.limiter.check('a')).delayMs);
  assert.deepEqual(delays, [0, 500, 1000, 1500]);
  const full = await t.limiter.check('a');
  assert.equal(full.ok, false);
  assert.equal(full.retryAfterMs, 500);
});

test('a quota follows the calendar in UTC', async () => {
  const t = setup([quota({ limit: 2, per: 'month' })]);
  t.at(Date.UTC(2028, 1, 29, 23, 59, 59)); // a leap year
  assert.equal(await t.take(5), 2);
  assert.equal((await t.limiter.check('a')).retryAfterMs, 1000);
  t.pass(1000);
  assert.equal(await t.take(5), 2);
  const week = setup([quota({ limit: 1, per: 'week' })]);
  week.at(Date.UTC(2026, 11, 27, 12)); // a Sunday
  assert.equal(await week.take(2), 1);
  week.at(Date.UTC(2026, 11, 28));
  assert.equal(await week.take(2), 1);
});

test('concurrency counts what is running, and forgets a process that died', async () => {
  const t = setup([concurrency({ limit: 2, lease: '1m' })]);
  const [one, , three] = [await t.limiter.check('a'), await t.limiter.check('a'), await t.limiter.check('a')];
  assert.equal(three.ok, false);
  await one.release();
  await one.release(); // twice is fine
  assert.equal(await t.take(5), 1);
  t.pass(60_000);
  assert.equal(await t.take(5), 2);
});

test('rules agree together, and a refusal costs nothing', async () => {
  const t = setup([slidingWindow({ limit: 100, per: '1m' }), tokenBucket({ name: 'burst', capacity: 3, refill: 1, per: '1s' })]);
  assert.equal(await t.take(50), 3);
  const refused = await t.limiter.check('a');
  assert.equal(refused.rule?.name, 'burst');
  assert.equal(refused.rules[0]!.remaining, 97); // the 47 refused requests did not count
  assert.equal(await t.take(5, 'b'), 3);
});

test('a shared rule counts everybody together', async () => {
  const t = setup([slidingWindow({ limit: 5, per: '1m' }), fixedWindow({ name: 'all', limit: 8, per: '1m', shared: true })]);
  assert.equal(await t.take(9, 'a'), 5);
  assert.equal(await t.take(9, 'b'), 3);
  await t.limiter.reset('a');
  assert.equal(await t.take(9, 'a'), 0);
});

test('tokens are reserved first and settled later', async () => {
  const t = setup([slidingWindow({ limit: 1000, per: '1m', unit: 'tokens' })]);
  const first = await t.limiter.check('a', { tokens: 900 });
  assert.equal((await t.limiter.check('a', { tokens: 200 })).ok, false);
  await first.settle({ tokens: 100 });
  assert.equal((await t.limiter.peek('a', { tokens: 1 })).rules[0]!.remaining, 900);
  await first.settle({ tokens: 150 }); // the second time counts from the first
  assert.equal((await t.limiter.peek('a', { tokens: 1 })).rules[0]!.remaining, 850);
  const huge = await t.limiter.check('a', { tokens: 1001 });
  assert.equal(huge.retryAfterMs, null);
  assert.equal(huge.headers['retry-after'], undefined);
  await assert.rejects(t.limiter.check('a'), /needs a cost such as \{ tokens: 1 \}/);
});

test('settling works for every kind of rule, and never gives more than was taken', async () => {
  const kinds: Rule[] = [
    fixedWindow({ limit: 10, per: '1m' }), slidingWindow({ limit: 10, per: '1m' }), slidingLog({ limit: 10, per: '1m' }), quota({ limit: 10, per: 'day' }),
    tokenBucket({ capacity: 10, refill: 10, per: '1m' }), gcra({ limit: 10, per: '1m', burst: 10 }), leakyBucket({ limit: 10, per: '1m', queue: 9 }),
  ];
  for (const rule of kinds) {
    const t = setup([rule]);
    const left = async () => (await t.limiter.peek('a')).rules[0]!.remaining;
    const used = await t.limiter.check('a', { requests: 8 });
    assert.equal(await left(), 2, rule.type);
    await used.settle({ requests: 3 });
    assert.equal(await left(), 7, rule.type);
    await used.settle({ requests: 10 });
    assert.equal(await left(), 0, rule.type);
    await used.settle({ requests: 0 });
    assert.equal(await left(), 10, rule.type);
  }
});

test('no kind lets more through than it promises, at any time', async () => {
  const next = random(7);
  const period = 10_000;
  const kinds: [Rule, number][] = [
    [fixedWindow({ limit: 20, per: period }), 40],
    [slidingLog({ limit: 20, per: period }), 20],
    // The estimate assumes that the last block was even, so it can be wrong by a part of it
    [slidingWindow({ limit: 20, per: period }), 40],
    [tokenBucket({ capacity: 20, refill: 20, per: period }), 40],
    [gcra({ limit: 20, per: period, burst: 5 }), 25],
  ];
  for (const [rule, most] of kinds) {
    const t = setup([rule]);
    const passed: number[] = [];
    for (let i = 0; i < 4000; i++) {
      t.pass(Math.floor(next() * (next() < 0.1 ? 4000 : 150)));
      const result = await t.limiter.check('a');
      if (result.ok) passed.push(t.now());
      else {
        // The promise about when to come back holds, and not a moment earlier
        if (result.retryAfterMs! > 2) {
          t.pass(result.retryAfterMs! - 2);
          assert.equal((await t.limiter.peek('a')).ok, false, `${rule.type} before ${result.retryAfterMs} ms`);
          t.pass(2);
        } else t.pass(result.retryAfterMs!);
        assert.equal((await t.limiter.peek('a')).ok, true, `${rule.type} after ${result.retryAfterMs} ms`);
      }
    }
    let from = 0;
    let worst = 0;
    for (let i = 0; i < passed.length; i++) {
      while (passed[from]! <= passed[i]! - period) from++;
      worst = Math.max(worst, i - from + 1);
    }
    assert.ok(worst <= most, `${rule.type} let ${worst} through`);
    assert.ok(passed.length > 900, `${rule.type} only let ${passed.length} through`);
  }
});

test('headers follow the IETF draft and the older names', async () => {
  const t = setup([
    slidingWindow({ name: 'minute', limit: 100, per: '1m' }), quota({ name: 'tokens', limit: 1000, per: 'day', unit: 'tokens' }),
    quota({ name: 'money', limit: 5, per: 'month', unit: 'usd' }), concurrency({ limit: 4 }),
  ]);
  const { headers } = await t.limiter.check('a', { tokens: 990, usd: 0.25 });
  assert.equal(headers['ratelimit-policy'], '"minute";q=100;w=60, "tokens";q=1000;qu="tokens";w=86400, "4-at-once";q=4;qu="concurrent-requests"');
  assert.equal(headers.ratelimit, '"minute";a=99;w=120, "tokens";a=10;w=86400, "4-at-once";a=3');
  assert.equal(headers['x-ratelimit-limit'], '1000');
  assert.equal(headers['x-ratelimit-remaining'], '10');
  assert.equal(headers['retry-after'], undefined);
  const refused = await t.limiter.check('a', { tokens: 50, usd: 0 });
  assert.equal(refused.headers['retry-after'], '86400');
  assert.ok(!JSON.stringify(refused.headers).includes('money'));
});

test('run gives the place back, also after an error', async () => {
  const limiter = createLimiter({ rules: [concurrency({ limit: 1 })] });
  await assert.rejects(limiter.run('a', () => Promise.reject(new Error('no'))), /no/);
  await limiter.run('a', () => assert.rejects(limiter.run('a', () => 1), (err) => err instanceof RateLimitError && err.message === 'Only 1 may run at the same time.'));
  assert.equal(await limiter.run('a', () => 5), 5);
});

test('wait comes back when there is room, and gives up in time', async () => {
  const limiter = createLimiter({ rules: [gcra({ limit: 20, per: '1s' })] });
  const started = Date.now();
  await Promise.all(Array.from({ length: 5 }, () => limiter.wait('a')));
  assert.ok(Date.now() - started >= 195, `${Date.now() - started} ms`);
  await limiter.wait('b');
  await assert.rejects(limiter.wait('b', {}, { maxWait: 10 }), RateLimitError);
  await assert.rejects(limiter.wait('b', {}, { signal: AbortSignal.abort(new Error('stop')) }), /stop/);
});

test('when the store fails, the app decides what happens', async () => {
  const errors: unknown[] = [];
  const broken = { take: () => Promise.reject(new Error('gone')), amend: async () => {}, reset: async () => {} };
  const make = (ifStoreFails?: 'allow' | 'deny' | 'throw', store: any = broken) =>
    createLimiter({ rules: [fixedWindow({ limit: 1, per: '1s' })], store, ifStoreFails, storeTimeout: 30, onStoreError: (e) => errors.push(e) });
  const allowed = await make().check('a');
  assert.deepEqual([allowed.ok, allowed.storeFailed], [true, true]);
  await allowed.settle({ requests: 0 });
  assert.equal((await make('deny').check('a')).ok, false);
  await assert.rejects(make('throw').check('a'), /gone/);
  const silent = { ...broken, take: () => new Promise(() => {}) };
  assert.equal((await make('deny', silent).check('a')).storeFailed, true);
  assert.equal(errors.length, 4);
});

test('mistakes are explained', async () => {
  assert.throws(() => createLimiter({ rules: [] }), /at least one rule/);
  assert.throws(() => createLimiter({ rules: [fixedWindow({ limit: 1, per: '1s' }), slidingWindow({ limit: 1, per: '1s' })] }), /same name/);
  assert.throws(() => fixedWindow({ limit: 0, per: '1s' }), /more than 0/);
  assert.throws(() => fixedWindow({ limit: 1, per: '1 minute' as any }), /per must be a positive number/);
  assert.throws(() => quota({ limit: 1, per: 'year' as any }), /hour, day, week or month/);
  assert.throws(() => fixedWindow({ limit: 1, per: '1s', name: 'a"b' }), /rule name/);
  const limiter = createLimiter({ rules: [fixedWindow({ limit: 1, per: '1s' })] });
  await assert.rejects(limiter.check(undefined as any), /not empty/);
  await assert.rejects(limiter.check('a', { requests: -5 }), /0 or more/);
});

test('memory does not grow without end', async () => {
  let time = START;
  const store = memoryStore({ maxKeys: 100, now: () => time });
  const limiter = createLimiter({ rules: [fixedWindow({ limit: 1, per: '1s' })], store });
  for (let i = 0; i < 500; i++) await limiter.check(`key ${i}`);
  assert.equal(store.size, 100);
  assert.equal((await limiter.check('key 499')).ok, false);
  time += 60_000;
  await limiter.check('x'.repeat(100_000));
  assert.equal(store.size, 1);
});
