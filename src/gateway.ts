import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createAdmin } from './admin.ts';
import { createAuth } from './auth.ts';
import type { Config } from './config.ts';
import type { Db } from './db/index.ts';
import { GatewayError } from './errors.ts';
import { createHealth } from './health.ts';
import { createLimits } from './limits.ts';
import { nanoToUsd } from './money.ts';
import type { Fetch } from './providers/call.ts';
import { createProxy, type RequestLine } from './proxy.ts';
import { createStore } from './store.ts';
import { createWorkspace } from './workspace.ts';
import { createMetrics } from './telemetry.ts';

export interface GatewayOptions {
  db: Db;
  config: Config;
  adminKey: string;
  fetch?: Fetch;
  now?: () => number;
  log?: (message: string, error: unknown) => void;
  /** Called once for every finished request. */
  onRequest?: (line: RequestLine) => void;
  /** The address a request came from. It only counts attempts and visitors, and is never stored. */
  address?: (c: Context) => string;
}

/**
 * Puts the parts together. The result only needs a database and `fetch`,
 * so it runs the same in Node, in tests and in the browser demo.
 */
export function createGateway(options: GatewayOptions) {
  const { db, config, adminKey } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? console.error;
  const store = createStore(db, now);
  const health = createHealth(config.settings, now);
  const metrics = createMetrics();
  const auth = createAuth(store, now);
  const address = options.address ?? (() => 'local');
  const proxy = createProxy({
    config, auth, health, metrics, now, log,
    limits: createLimits(db, now, config.visitors),
    onRequest: options.onRequest,
    fetch: options.fetch ?? ((url, init) => fetch(url, init)),
  });

  const budgetGauge = (read: (t: Awaited<ReturnType<typeof store.listTeams>>[number]) => number | null) => async () =>
    (await store.listTeams()).flatMap((t) => {
      const value = read(t);
      return value === null ? [] : [[nanoToUsd(value), { team: t.name, period: t.budgetPeriod }] as [number, Record<string, string>]];
    });
  metrics.observe('gateway.budget.limit.usd', 'Budget of a team for its period', budgetGauge((t) => t.budgetNano));
  metrics.observe('gateway.budget.used.usd', 'Spent and reserved in the current period', budgetGauge((t) => t.spentNano + t.reservedNano));
  const targets = [...new Map([...config.models.values()].flat().map((t) => [t.id, t])).values()];
  metrics.observe('gateway.target.up', '1 when a target takes traffic, 0 while it is rested', () =>
    targets.map((t) => [health.status(t).state === 'resting' ? 0 : 1, { provider: t.provider, model: t.model }]),
  );

  const app = new Hono();
  app.use('/v1/*', bodyLimit({
    maxSize: config.settings.max_body_mb * 1024 * 1024,
    onError: () => {
      throw new GatewayError(413, 'invalid_request_error', 'request_too_large', `The request is larger than ${config.settings.max_body_mb} MB.`);
    },
  }));
  app.post('/v1/chat/completions', (c) => proxy.handle('chat', c.req.raw));
  app.post('/v1/embeddings', (c) => proxy.handle('embeddings', c.req.raw));
  app.get('/v1/models', (c) => proxy.listModels(c.req.raw));
  app.get('/health', async (c) => {
    try {
      await db.query('SELECT 1');
      return c.json({ status: 'ok', database: db.kind });
    } catch {
      return c.json({ status: 'unavailable', database: db.kind }, 503);
    }
  });
  for (const path of ['/admin/*', '/team/*', '/visitors']) app.use(path, bodyLimit({ maxSize: 64 * 1024 }));
  app.route('/admin', createAdmin({ adminKey, config, store, health, now, address }));
  app.route('/', createWorkspace({ adminKey, config, store, health, auth, now, address }));

  const reply = (err: GatewayError) => Response.json(err, { status: err.status, headers: err.headers });
  app.notFound(() => reply(new GatewayError(404, 'invalid_request_error', 'not_found', 'This path does not exist.')));
  app.onError((err) => {
    if (err instanceof GatewayError) return reply(err);
    log('Unexpected error', err);
    return reply(new GatewayError(500, 'api_error', 'internal', 'Something went wrong in the gateway.'));
  });

  return { app, store };
}
