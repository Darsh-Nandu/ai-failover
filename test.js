/**
 * ai-failover test suite
 * Run: npm test
 *
 * Tests the routing code in static/router.js, which the server and the web page
 * both use. No API keys or running server needed.
 */

import {
  SESSION_TTL_MS,
  createSessionTracker,
  isRetryable,
  pickRoute,
  routeMessage,
} from './static/router.js';

// Minimal test harness
let passed = 0, failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓  ${name}`);
    passed++;
  } catch (e) {
    console.log(`  ✗  ${name}`);
    console.log(`     ${e.message}`);
    failed++;
  }
}

function assertEqual(a, b) {
  const [x, y] = [JSON.stringify(a), JSON.stringify(b)];
  if (x !== y) throw new Error(`Expected ${y}, got ${x}`);
}

const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

// A provider that fails with the given status per route, and records its calls
function fakeProvider(failures = {}) {
  const calls = [];
  const call = async (route) => {
    calls.push(route);
    if (failures[route]) throw httpError(failures[route]);
    return `reply from ${route}`;
  };
  return { calls, call };
}

async function errorFrom(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error('Expected an error');
}

console.log('\n=== Choosing a key ===');

await test('below the threshold → primary', () => {
  assertEqual([0, 1, 9].map((n) => pickRoute(n, 10)), ['primary', 'primary', 'primary']);
});

await test('at or above the threshold → fallback', () => {
  assertEqual([10, 11, 100].map((n) => pickRoute(n, 10)), ['fallback', 'fallback', 'fallback']);
});

await test('threshold of 1 → a single user is enough', () => {
  assertEqual([pickRoute(0, 1), pickRoute(1, 1)], ['primary', 'fallback']);
});

await test('only 429 and 5xx errors are retried', () => {
  assertEqual([429, 500, 503].map((s) => isRetryable(httpError(s))), [true, true, true]);
  assertEqual([400, 401, 404].map((s) => isRetryable(httpError(s))), [false, false, false]);
});

console.log('\n=== Counting sessions ===');

await test('a new tracker is empty', () => {
  assertEqual(createSessionTracker().count(), 0);
});

await test('each session counts once', () => {
  const t = createSessionTracker();
  for (const id of ['a', 'b', 'a']) t.register(id, 0);
  assertEqual(t.count(0), 2);
});

await test('sessions expire after 30 seconds', () => {
  const t = createSessionTracker();
  t.register('a', 0);
  assertEqual([t.count(SESSION_TTL_MS), t.count(SESSION_TTL_MS + 1)], [1, 0]);
  assertEqual(SESSION_TTL_MS, 30_000);
});

await test('only expired sessions are removed', () => {
  const t = createSessionTracker(10_000);
  t.register('old', 0);
  t.register('fresh', 9_999);
  assertEqual(t.count(10_001), 1);
});

await test('registering again renews a session', () => {
  const t = createSessionTracker(5_000);
  t.register('a', 0);
  t.register('a', 4_999);
  assertEqual(t.count(5_100), 1);
});

console.log('\n=== Sending a message ===');

await test('normal traffic → answered by the primary', async () => {
  const p = fakeProvider();
  assertEqual(await routeMessage({ activeUsers: 3, threshold: 10, call: p.call }), {
    reply: 'reply from primary', usedFallback: false, reason: null, activeUsers: 3, threshold: 10, notice: null,
  });
  assertEqual(p.calls, ['primary']);
});

await test('high traffic → answered by the fallback, primary not called', async () => {
  const p = fakeProvider();
  const r = await routeMessage({ activeUsers: 10, threshold: 10, call: p.call });
  assertEqual([r.usedFallback, r.reason, r.notice.length > 0], [true, 'load', true]);
  assertEqual(p.calls, ['fallback']);
});

for (const status of [429, 500, 503]) {
  await test(`primary returns ${status} → retried on the fallback`, async () => {
    const p = fakeProvider({ primary: status });
    const r = await routeMessage({ activeUsers: 1, threshold: 10, call: p.call });
    assertEqual([r.reply, r.usedFallback, r.reason], ['reply from fallback', true, 'error']);
    assertEqual(p.calls, ['primary', 'fallback']);
  });
}

await test('primary returns 401 → not retried', async () => {
  const p = fakeProvider({ primary: 401 });
  const e = await errorFrom(routeMessage({ activeUsers: 1, threshold: 10, call: p.call }));
  assertEqual([e.status, p.calls], [401, ['primary']]);
});

await test('both keys fail → 503', async () => {
  const p = fakeProvider({ primary: 429, fallback: 429 });
  const e = await errorFrom(routeMessage({ activeUsers: 1, threshold: 10, call: p.call }));
  assertEqual([e.status, p.calls], [503, ['primary', 'fallback']]);
});

await test('fallback fails under high traffic → its error is returned', async () => {
  const p = fakeProvider({ fallback: 429 });
  const e = await errorFrom(routeMessage({ activeUsers: 12, threshold: 10, call: p.call }));
  assertEqual([e.status, p.calls], [429, ['fallback']]);
});

// Summary
console.log(`\n${'─'.repeat(40)}`);
console.log(`  ${passed + failed} tests: ${passed} passed, ${failed} failed`);
console.log(`${'─'.repeat(40)}\n`);

if (failed > 0) process.exit(1);
