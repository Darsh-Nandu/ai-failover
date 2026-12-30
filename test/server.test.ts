import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import OpenAI from 'openai';

/** Starts the real server as a process and talks to it with the official OpenAI client. */

const dir = mkdtempSync(join(tmpdir(), 'ai-failover-'));
const ADMIN_KEY = 'server-test-admin-key';
const spans: any[] = [];
let upstream: Server;
let upstreamClosed = 0;
let gateway: ChildProcess;
let output = '';
let url = '';
let metricsUrl = '';
let key = '';

const listen = async (server: Server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
};
const freePort = async () => {
  const s = createServer();
  const port = await listen(s);
  s.close();
  return port;
};
const read = async (req: IncomingMessage) => {
  let text = '';
  for await (const part of req) text += part;
  return JSON.parse(text);
};

async function start(env: Record<string, string>) {
  output = '';
  gateway = spawn(process.execPath, [new URL('../src/server.ts', import.meta.url).pathname.replaceAll('%20', ' ')], {
    cwd: dir,
    env: { PATH: process.env.PATH, ADMIN_KEY, DATA_DIR: join(dir, 'data'), ...env },
  });
  gateway.stdout!.on('data', (d) => (output += d));
  gateway.stderr!.on('data', (d) => (output += d));
  while (!output.includes('Gateway on')) {
    if (gateway.exitCode !== null) throw new Error(`The server stopped:\n${output}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
const stop = async () => {
  gateway.kill('SIGTERM');
  const [code] = await once(gateway, 'exit');
  return code;
};
const admin = async (method: string, path: string, body?: object) => {
  const res = await fetch(`${url}/admin${path}`, {
    method,
    headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return (await res.json()) as any;
};
const until = async (what: string, check: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Waited too long for: ${what}`);
};

let env: Record<string, string>;
before(async () => {
  // Plays two providers and the collector for traces
  upstream = createServer(async (req, res) => {
    const body = await read(req);
    if (req.url === '/v1/traces') {
      for (const r of body.resourceSpans) for (const s of r.scopeSpans) spans.push(...s.spans);
      return res.end('{}');
    }
    if (req.url!.startsWith('/down')) return res.writeHead(503).end('{"error":{"message":"overloaded"}}');
    const chunk = (delta: object, finish_reason: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (body.stream) {
      res.on('close', () => (upstreamClosed += res.writableFinished ? 0 : 1));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      chunk({ role: 'assistant', content: 'one ' });
      if (body.messages[0].content === 'never end') return;
      chunk({ content: 'two' });
      chunk({}, 'stop');
      res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      id: 'c', object: 'chat.completion', model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 },
    }));
  });
  const up = `http://127.0.0.1:${await listen(upstream)}`;
  writeFileSync(join(dir, 'gateway.yaml'), `
settings: { circuit_failures: 100 }
providers:
  down: { type: custom, base_url: "${up}/down" }
  up: { type: custom, base_url: "${up}/up", api_key: "\${UP_KEY}" }
models:
  main: { targets: [{ provider: down, model: a, input_price: 1 }, { provider: up, model: b, input_price: 1, output_price: 2 }] }
`);
  const [port, metrics] = [await freePort(), await freePort()];
  url = `http://127.0.0.1:${port}`;
  metricsUrl = `http://127.0.0.1:${metrics}/metrics`;
  env = { UP_KEY: 'k', PORT: String(port), METRICS_PORT: String(metrics), OTEL_EXPORTER_OTLP_ENDPOINT: up, OTEL_BSP_SCHEDULE_DELAY: '50' };
  await start(env);
  const team = await admin('POST', '/teams', { name: 'e2e', budget_usd: 5 });
  key = (await admin('POST', `/teams/${team.id}/keys`, { name: 'k' })).key;
});
after(async () => {
  if (gateway.exitCode === null) await stop();
  upstream.closeAllConnections();
  upstream.close();
  rmSync(dir, { recursive: true });
});

const client = (apiKey = key) => new OpenAI({ apiKey, baseURL: `${url}/v1`, maxRetries: 0 });
const ask = (content: string) => ({ model: 'main', messages: [{ role: 'user' as const, content }] });

test('the OpenAI client works, with failover', async () => {
  const { data, response } = await client().chat.completions.create(ask('ping')).withResponse();
  assert.equal(data.choices[0]!.message.content, 'pong');
  assert.equal(response.headers.get('x-gateway-attempts'), 'down:503, up:200');
  assert.deepEqual((await client().models.list()).data.map((m) => m.id), ['main']);
});

test('the OpenAI client can stream', async () => {
  let text = '';
  for await (const part of await client().chat.completions.create({ ...ask('ping'), stream: true })) {
    text += part.choices[0]?.delta.content ?? '';
  }
  assert.equal(text, 'one two');
});

test('the OpenAI client understands errors', async () => {
  await assert.rejects(client('gw_wrong').chat.completions.create(ask('ping')), OpenAI.AuthenticationError);
});

test('closing the connection stops the provider', async () => {
  const stream = await client().chat.completions.create({ ...ask('never end'), stream: true });
  for await (const _ of stream) break;
  await until('the provider to be told', () => upstreamClosed === 1);
  await until('the log entry', async () => (await admin('GET', '/requests?limit=1')).requests[0].outcome === 'cancelled');
});

test('Prometheus metrics are served on their own port', async () => {
  const text = await (await fetch(metricsUrl)).text();
  assert.match(text, /gateway_requests_total\{[^}]*team="e2e"[^}]*outcome="ok"[^}]*\} 2/);
  assert.match(text, /gateway_provider_attempts_total\{[^}]*provider="down"[^}]*result="server_error"/);
  assert.match(text, /gateway_failovers_total\{[^}]*from="down"[^}]*to="up"/);
  assert.match(text, /gateway_budget_limit_usd\{[^}]*team="e2e"[^}]*\} 5/);
  assert.match(text, /gateway_request_duration_seconds_bucket/);
  assert.equal((await fetch(`${url}/metrics`)).status, 404);
});

test('traces show each attempt and continue the trace of the caller', async () => {
  const traceId = 'a'.repeat(32);
  await client().chat.completions.create(ask('ping'), { headers: { traceparent: `00-${traceId}-${'b'.repeat(16)}-01` } });
  await until('spans', () => spans.filter((s) => s.traceId === traceId).length === 3);
  const mine = spans.filter((s) => s.traceId === traceId);
  const root = mine.find((s) => s.name === 'POST /v1/chat/completions');
  const attempts = mine.filter((s) => s !== root);
  assert.equal(root.parentSpanId, 'b'.repeat(16));
  assert.ok(attempts.every((s) => s.parentSpanId === root.spanId));
  const attr = (s: any, k: string) => Object.values(s.attributes.find((a: any) => a.key === k)?.value ?? {})[0];
  assert.deepEqual(attempts.map((s) => attr(s, 'gateway.provider')).sort(), ['down', 'up']);
  assert.equal(attr(attempts.find((s) => attr(s, 'gateway.provider') === 'up'), 'gen_ai.usage.input_tokens'), 1000);
  assert.equal((await admin('GET', '/requests?limit=1')).requests[0].trace_id, traceId);
});

test('the dashboard is served with a strict content policy', async () => {
  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy')!, /default-src 'self'/);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  // Every file of the page exists, and browsers may keep it because a change gives it a new name
  const files = [...(await res.text()).matchAll(/(?:src|href)="(assets\/[^"]+)"/g)].map((m) => m[1]);
  assert.equal(files.length, 4);
  for (const file of files) {
    const asset = await fetch(`${url}/${file}`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('cache-control')!, /immutable/);
  }
  assert.equal((await fetch(`${url}/..%2fpackage.json`)).status, 404);
});

test('teams, keys and spending survive a restart', async () => {
  const before = (await admin('GET', '/teams')).teams[0];
  assert.equal(await stop(), 0);
  await start(env);
  const now = (await admin('GET', '/teams')).teams[0];
  assert.ok(now.spent_usd > 0);
  assert.equal(now.spent_usd, before.spent_usd);
  await client().chat.completions.create(ask('ping'));
});

test('production does not start without an admin key', async () => {
  const p = spawn(process.execPath, [new URL('../src/server.ts', import.meta.url).pathname.replaceAll('%20', ' ')], {
    cwd: dir,
    env: { PATH: process.env.PATH, NODE_ENV: 'production', UP_KEY: 'k' },
  });
  assert.equal((await once(p, 'exit'))[0], 1);
});
