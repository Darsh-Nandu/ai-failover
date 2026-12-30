import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  concurrency, createLimiter, fixedWindow, gcra, leakyBucket, quota, slidingLog, slidingWindow, tokenBucket, type LimitResult, type Rule,
} from '../src/limits/index.ts';
import { openStores, random, type Opened } from './stores.ts';

let stores: Opened[];
before(async () => void (stores = await openStores()));
after(() => Promise.all(stores.map((s) => s.close())));

const kinds = (): Rule[] => [
  fixedWindow({ name: 'fixed', limit: 12, per: 7000 }), slidingWindow({ name: 'window', limit: 12, per: 7000 }), slidingLog({ name: 'log', limit: 12, per: 7000 }), quota({ limit: 40, per: 'hour' }),
  tokenBucket({ capacity: 9, refill: 7, per: 3000 }), gcra({ limit: 11, per: 5000, burst: 4 }), leakyBucket({ limit: 11, per: 5000, queue: 3 }), concurrency({ limit: 5, lease: 4000 }),
];

const strip = ({ settle: _, release: __, headers, ...rest }: LimitResult) => {
  const { 'x-ratelimit-reset': ___, ...h } = headers; // depends on the real clock
  return { ...rest, headers: h };
};

/** Runs the same random story in a store and returns everything it answered. */
async function story(open: Opened, rules: Rule[], seed: number, steps: number) {
  let time = Date.UTC(2026, 5, 1, 9, 58) + 0;
  const next = random(seed);
  const limiter = createLimiter({ rules, store: open.store(() => time), prefix: `story-${open.name}-${seed}-${Math.floor(performance.timeOrigin)}`, storeTimeout: '20s', onStoreError: (err) => { throw err; } });
  const answers: unknown[] = [];
  const open_: LimitResult[] = [];
  for (let i = 0; i < steps; i++) {
    time += Math.floor(next() * (next() < 0.08 ? 6000 : 400));
    const what = next();
    const cost = Math.floor(next() * 4) + (next() < 0.03 ? 50 : 0);
    if (what < 0.65 || open_.length === 0) {
      const result = await limiter.check('someone', { requests: cost });
      answers.push(strip(result));
      if (result.ok) open_.push(result);
    } else if (what < 0.75) answers.push(strip(await limiter.peek('someone', { requests: cost })));
    else {
      const [chosen] = open_.splice(Math.floor(next() * open_.length), 1);
      if (what < 0.9) await chosen!.settle({ requests: Math.floor(next() * 5) + 0.5 });
      await chosen!.release();
    }
  }
  await limiter.reset('someone');
  return answers;
}

test('every store gives the same answers', async (t) => {
  const plans: [string, Rule[]][] = [...kinds().map((r): [string, Rule[]] => [r.type, [r]]), ['all together', kinds()]];
  await Promise.all(plans.map(async ([name, rules], i) => {
    const [expected, ...others] = await Promise.all(stores.map((s) => story(s, rules, 100 + i, 400)));
    assert.ok(expected!.some((a: any) => a.ok) && expected!.some((a: any) => !a.ok), `${name}: the story has both answers`);
    others.forEach((answers, n) => assert.deepEqual(answers, expected, `${name} in ${stores[n + 1]!.name}`));
  }));
  t.diagnostic(stores.map((s) => s.name).join(', '));
});

test('parallel requests never get more than the limit', async () => {
  await Promise.all(stores.map(async (open) => {
    // Two limiters with a store each stand for two servers
    const rules = [slidingWindow({ name: 'window', limit: 40, per: '10m' }), tokenBucket({ name: 'bucket', capacity: 25, refill: 1, per: '10m' }), concurrency({ limit: 30 })];
    const prefix = `parallel-${open.name}-${Date.now()}`;
    const one = open.store();
    const servers = [one, open.name === 'memory' ? one : open.store()].map((store) => createLimiter({ rules, store, prefix, storeTimeout: '20s' }));
    const results = await Promise.all(Array.from({ length: 150 }, (_, i) => servers[i % 2]!.check('someone')));
    assert.equal(results.filter((r) => r.storeFailed).length, 0, open.name);
    assert.equal(results.filter((r) => r.ok).length, 25, open.name);
    await Promise.all(results.map((r) => r.release()));
    const left = await servers[0]!.peek('someone');
    assert.deepEqual(left.rules.map((r) => r.remaining), [15, 0, 30], open.name);
  }));
});

test('the clock of the store counts, and strange keys are safe', async () => {
  await Promise.all(stores.map(async (open) => {
    const limiter = createLimiter({ rules: [slidingLog({ limit: 1, per: 300 })], store: open.store(), prefix: `clock-${open.name}-${Date.now()}`, storeTimeout: '20s' });
    for (const key of ['a b', '{x}:*', "'; DROP TABLE rate_limits; --", '\ud800 broken', 'é😀', 'y'.repeat(5000)]) {
      assert.equal((await limiter.check(key)).ok, true, `${open.name} ${key.slice(0, 20)}`);
      assert.equal((await limiter.check(key)).ok, false, `${open.name} ${key.slice(0, 20)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal((await limiter.check('a b')).ok, true, open.name);
  }));
});
