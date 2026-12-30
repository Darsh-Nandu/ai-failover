import { PGlite } from '@electric-sql/pglite';
import { loadConfig } from '../src/config.ts';
import { migrate, type Db } from '../src/db/index.ts';
import { openPostgres } from '../src/db/pg.ts';
import { wrapPglite } from '../src/db/pglite.ts';
import { createGateway } from '../src/gateway.ts';
import type { RequestLine } from '../src/proxy.ts';

export const ADMIN_KEY = 'test-admin-key';

/** Set TEST_DATABASE_URL to run the same tests against a PostgreSQL server. It will be emptied. */
export async function openTestDb(): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL;
  const db = url
    ? openPostgres(url, (err) => console.error(err))
    : wrapPglite(await PGlite.create());
  await migrate(db);
  return db;
}

export const CONFIG = `
settings: { circuit_failures: 2, circuit_cooldown_ms: 1000, default_max_tokens: 1000 }
providers:
  one: { type: custom, base_url: "https://one.test/v1", api_key: key-one, timeout_ms: 200, idle_timeout_ms: 200 }
  two: { type: custom, base_url: "https://two.test/v1", api_key: key-two }
  claude: { type: anthropic, api_key: key-claude }
models:
  main: { targets: [{ provider: one, model: m1, input_price: 1, output_price: 2 }, { provider: two, model: m2, input_price: 10, output_price: 20 }] }
  claude: { targets: [{ provider: claude, model: claude-test, input_price: 1, output_price: 5 }] }
  free: { targets: [{ provider: one, model: m1 }] }
`;

export interface Sent {
  host: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, any>;
}

type Handler = (sent: Sent, init: RequestInit) => Response | Promise<Response>;

export const okReply = (text = 'hello', usage: object | null = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }) =>
  Response.json({
    id: 'x',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    ...(usage ? { usage } : {}),
  });

export const failReply = (status: number, headers: Record<string, string> = {}) =>
  Response.json({ error: { message: `failed with ${status}` } }, { status, headers });

/** A streamed reply. `after` decides how it ends: normally, cut off, or silent for ever. */
export function sse(events: unknown[], after: 'close' | 'error' | 'hang' = 'close'): Response {
  const encoder = new TextEncoder();
  let i = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (i < events.length) {
          const e = events[i++];
          const name = (e as { type?: string }).type;
          const data = typeof e === 'string' ? e : JSON.stringify(e);
          controller.enqueue(encoder.encode(`${name ? `event: ${name}\n` : ''}data: ${data}\n\n`));
          return;
        }
        if (after === 'close') controller.close();
        else if (after === 'error') controller.error(new TypeError('socket closed'));
        else return new Promise<void>(() => {});
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

export const textChunk = (content: string, finish_reason: string | null = null) => ({
  id: 'x',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta: { content }, finish_reason }],
});

export const usageChunk = { id: 'x', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };

export async function setup(db: Db, handlers: Record<string, Handler> = {}, yaml = CONFIG) {
  await db.query('TRUNCATE teams, api_keys, rate_windows, rate_limits, reservations, usage_days, requests, visitor_days');
  const clock = { now: Date.parse('2026-12-27T10:00:30Z') };
  const sent: Sent[] = [];
  const errors: unknown[] = [];
  const lines: RequestLine[] = [];
  const { app, store } = createGateway({
    db,
    config: loadConfig(yaml),
    adminKey: ADMIN_KEY,
    now: () => clock.now,
    log: (_message, err) => errors.push(err),
    onRequest: (line) => lines.push(line),
    address: (c) => c.req.header('x-test-address') ?? '203.0.113.7',
    fetch: async (url, init) => {
      const s: Sent = { host: new URL(url).hostname, url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) };
      sent.push(s);
      const handler = handlers[s.host] ?? (() => okReply());
      // A real fetch gives up when its signal says so, even if the server stays silent
      return Promise.race([
        Promise.resolve(handler(s, init)),
        new Promise<never>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))),
      ]);
    },
  });

  const request = (method: string, path: string, key: string | null, body?: unknown, extra: RequestInit = {}) =>
    app.request(path, {
      method,
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...extra,
    });
  const admin = async (method: string, path: string, body?: unknown) => {
    const res = await request(method, `/admin${path}`, ADMIN_KEY, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as any) };
  };
  const team = async (settings: object = {}) => {
    const created = await admin('POST', '/teams', { name: `team-${crypto.randomUUID().slice(0, 8)}`, ...settings });
    const key = await admin('POST', `/teams/${created.body.id}/keys`, { name: 'test' });
    return { id: created.body.id as string, name: created.body.name as string, key: key.body.key as string, keyId: key.body.id as string };
  };
  const chat = (key: string | null, body: object = {}, extra: RequestInit = {}) => {
    clock.now += 1; // gives log entries an order
    return request('POST', '/v1/chat/completions', key, { model: 'main', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100, ...body }, extra);
  };
  const lastLog = async () => (await admin('GET', '/requests?limit=1')).body.requests[0];
  /** Opens a workspace the way the start page does. */
  const visit = async (address = '203.0.113.7') => {
    const res = await request('POST', '/visitors', null, undefined, { headers: { 'x-test-address': address } });
    return { status: res.status, body: (await res.json()) as any };
  };
  const mine = async (method: string, path: string, key: string, body?: unknown) => {
    const res = await request(method, `/team${path}`, key, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as any) };
  };
  const spent = async (id: string) => (await admin('GET', '/teams')).body.teams.find((t: { id: string }) => t.id === id);

  return { app, store, clock, sent, errors, lines, visit, mine, request, admin, team, chat, lastLog, spent };
}

/** Reads a streamed reply into its JSON events. */
export async function readEvents(res: Response): Promise<any[]> {
  return (await res.text())
    .split('\n\n')
    .filter(Boolean)
    .map((e) => e.replace(/^data: /, ''))
    .map((d) => (d === '[DONE]' ? d : JSON.parse(d)));
}
