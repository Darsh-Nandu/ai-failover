import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBreaker, createFailover, FailoverError, TimeoutError, UnsupportedError } from '../src/failover/index.ts';

const fail = (status?: number, extra = {}) => Promise.reject(Object.assign(new Error(`failed ${status}`), { status, ...extra }));
const never = () => new Promise<never>(() => {});

test('the first target that works answers', async () => {
  const send = createFailover({ targets: { one: () => fail(500), two: () => { throw new Error('sync'); }, three: async (n: number) => n * 2, four: () => fail() } });
  const reply = await send(21);
  assert.equal(reply.value, 42);
  assert.equal(reply.target, 'three');
  assert.deepEqual(reply.attempts.map((a) => `${a.target} ${a.result} ${a.reason ?? ''}`), ['one failed status_500', 'two failed error', 'three ok ']);
});

test('the types of input, output and names are worked out', async () => {
  const send = createFailover({ targets: { a: async (x: { id: number }) => ({ seen: x.id }), b: async (x: { id: number }) => ({ seen: x.id }) } });
  const { value, target } = await send({ id: 1 }, { first: 'b' });
  const seen: number = value.seen;
  const name: 'a' | 'b' = target;
  assert.deepEqual([seen, name], [1, 'b']);
  // @ts-expect-error there is no target with this name
  await assert.rejects(send({ id: 1 }, { first: 'c' }), /There is: a, b/);
});

test('a target that is too slow is replaced, even if it ignores the signal', async () => {
  let aborted = false;
  const send = createFailover({
    timeout: 30,
    targets: {
      deaf: never,
      polite: (_: void, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => ((aborted = true), no(signal.reason)))),
      fast: async () => 'ok',
    },
  });
  const { attempts, value } = await send();
  assert.equal(value, 'ok');
  assert.ok(aborted);
  assert.deepEqual(attempts.map((a) => a.reason), ['timeout', 'timeout', undefined]);
});

test('a mistake of the caller is not tried again elsewhere', async () => {
  let asked = 0;
  const send = createFailover({ targets: { one: () => fail(422), two: async () => ++asked } });
  await assert.rejects(send(undefined), /failed 422/);
  assert.equal(asked, 0);
  assert.equal(send.status().one.failures, 0);
  const own = createFailover({ targets: { one: () => fail(422), two: async () => ++asked }, judge: () => ({ then: 'next', reason: 'odd' }) });
  assert.equal((await own(undefined)).attempts[0]!.reason, 'odd');
});

test('a broken target is rested, then tested by one request', async () => {
  let time = 0;
  let works = false;
  let calls = 0;
  let finish = () => {};
  const send = createFailover({
    breaker: { failures: 2, rest: '10s', now: () => time },
    targets: { main: async (wait: boolean) => { calls++; if (!works) throw new Error('down'); if (wait) await new Promise<void>((r) => (finish = r)); return 'main'; }, spare: async () => 'spare' },
  });
  for (let i = 0; i < 5; i++) assert.equal((await send(false)).value, 'spare');
  assert.equal(calls, 2);
  assert.equal(send.status().main.state, 'resting');
  time = 10_000;
  works = true;
  const testing = send(true);
  assert.equal((await send(false)).attempts[0]!.reason, 'circuit_open'); // only one request tests it
  finish();
  assert.equal((await testing).value, 'main');
  assert.equal((await send(false)).value, 'main');
});

test('Retry-After is respected, within reason', async () => {
  let time = 0;
  const breaker = createBreaker({ now: () => time, maxRest: '1m' });
  const send = createFailover({ breaker, targets: { one: () => fail(429, { retryAfterMs: 5000 }), two: () => fail(429, { retryAfterMs: 9e9 }) } });
  const err = await send(undefined).catch((e) => e);
  assert.ok(err instanceof FailoverError);
  assert.equal(err.status, 503);
  assert.equal(err.retryAfterMs, 5000);
  assert.equal(breaker.status('two').restMs, 60_000);
  time = 5000;
  assert.equal((await send(undefined).catch((e) => e)).attempts[1].reason, 'circuit_open');
});

test('a busy target passes requests on, and unsupported ones cost it nothing', async () => {
  let finish = () => {};
  const send = createFailover({
    breaker: { failures: 1 },
    targets: {
      picky: async (x: string) => { if (x === 'odd') throw new UnsupportedError(); return 'picky'; },
      small: { maxParallel: 1, run: () => new Promise<string>((r) => (finish = () => r('small'))) },
      big: async () => 'big',
    },
  });
  const first = send('odd');
  assert.equal((await send('odd')).attempts[1]!.reason, 'at_capacity');
  finish();
  assert.equal((await first).value, 'small');
  assert.equal((await send('even')).value, 'picky');
});

test('retries stay with the target, but not for a rate limit', async () => {
  let calls = 0;
  const flaky = createFailover({ retries: 2, targets: { a: async () => { if (++calls < 3) throw new Error('blip'); return calls; }, b: async () => -1 } });
  assert.equal((await flaky(undefined)).value, 3);
  let limited = 0;
  const send = createFailover({ retries: 5, targets: { a: () => (limited++, fail(429)), b: async () => 1 } });
  assert.equal((await send(undefined)).target, 'b');
  assert.equal(limited, 1);
});

test('the caller can give up', async () => {
  const send = createFailover({ targets: { a: never, b: async () => 1 } });
  const stop = new AbortController();
  const waiting = send(undefined, { signal: stop.signal });
  stop.abort(new Error('enough'));
  await assert.rejects(waiting, /enough/);
  assert.equal(send.status().a.failures, 0);
  await assert.rejects(send(undefined, { signal: AbortSignal.abort(new Error('before')) }), /before/);
  assert.ok(new TimeoutError('x') instanceof Error);
});
