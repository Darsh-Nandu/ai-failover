import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import 'dotenv/config';
import { secureHeaders } from 'hono/secure-headers';
import { loadConfig } from './config.ts';
import { migrate, type Db } from './db/index.ts';
import { createGateway } from './gateway.ts';
import { startTelemetry } from './telemetry-node.ts';

const { env } = process;
const log = (message: string, error?: unknown) => {
  console.log(`${new Date().toISOString()} ${message}${error ? `: ${error instanceof Error ? error.message : error}` : ''}`);
};

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function readConfig() {
  const path = env.GATEWAY_CONFIG || 'gateway.yaml';
  if (!existsSync(path)) fail(`Config file ${path} does not exist`);
  try {
    return loadConfig(readFileSync(path, 'utf8'), env);
  } catch (err) {
    return fail((err as Error).message);
  }
}

async function openDatabase(): Promise<Db> {
  if (env.DATABASE_URL) {
    const { openPostgres } = await import('./db/pg.ts');
    return openPostgres(env.DATABASE_URL, (err) => log('Lost a database connection', err));
  }
  // Without a database server, PostgreSQL runs inside this process and keeps its files in ./data
  const [{ PGlite }, { wrapPglite }] = await Promise.all([import('@electric-sql/pglite'), import('./db/pglite.ts')]);
  const dir = env.DATA_DIR || 'data';
  mkdirSync(dir, { recursive: true });
  return wrapPglite(await PGlite.create(`${dir}/pglite`));
}

const config = readConfig();
for (const warning of config.warnings) log(warning);
if (config.models.size === 0) fail('No model is available. Set at least one provider key in .env');

let adminKey = env.ADMIN_KEY;
if (!adminKey) {
  if (env.NODE_ENV === 'production') fail('Set ADMIN_KEY to a long random value');
  adminKey = `admin_${crypto.randomUUID()}`;
  log(`ADMIN_KEY is not set. For this run it is ${adminKey}`);
}

const db = await openDatabase();
const applied = await migrate(db);
if (applied > 0) log(`Applied ${applied} database migration(s)`);

const stopTelemetry = await startTelemetry({
  serviceName: env.OTEL_SERVICE_NAME || 'ai-failover',
  metricsHost: env.METRICS_HOST || '127.0.0.1',
  metricsPort: Number(env.METRICS_PORT || 9464),
  sendTraces: Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT),
});

const { app, store } = createGateway({ db, config, adminKey, log });
app.use('/*', secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    styleSrc: ["'self'", 'https://fonts.googleapis.com'],
    fontSrc: ['https://fonts.gstatic.com'],
    imgSrc: ["'self'", 'data:'],
    frameAncestors: ["'none'"],
  },
}));
app.get('/*', serveStatic({ root: fileURLToPath(new URL('../web', import.meta.url)) }));

const cleanUp = () => store.cleanUp(config.settings.request_log_days).catch((err) => log('Clean-up failed', err));
await cleanUp();
setInterval(cleanUp, 60 * 60_000).unref();

const server = serve({ fetch: app.fetch, hostname: env.HOST || '127.0.0.1', port: Number(env.PORT || 3000) }, (info) => {
  log(`Gateway on http://${info.address}:${info.port} with ${db.kind}, models: ${[...config.models.keys()].join(', ')}`);
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  log('Stopping, waiting for running requests');
  const force = setTimeout(() => process.exit(1), 25_000);
  force.unref();
  await new Promise((resolve) => server.close(resolve));
  await stopTelemetry();
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
