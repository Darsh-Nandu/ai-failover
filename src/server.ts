import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { serveStatic } from '@hono/node-server/serve-static';
import 'dotenv/config';
import type { Context } from 'hono';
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
    const db = openPostgres(env.DATABASE_URL, (err) => log('Lost a database connection', err), Number(env.DATABASE_POOL || 20));
    // After a reboot the database may need longer to start than the gateway
    for (let tries = 1; ; tries++) {
      try {
        await db.query('SELECT 1');
        return db;
      } catch (err) {
        if (tries === 30) fail(`The database cannot be reached: ${(err as Error).message}`);
        if (tries === 1) log('Waiting for the database', err);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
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

const port = Number(env.PORT || 3000);
let adminKey = env.ADMIN_KEY;
if (!adminKey) {
  if (env.NODE_ENV === 'production') fail('Set ADMIN_KEY to a long random value');
  adminKey = `admin_${crypto.randomUUID()}`;
  log(`ADMIN_KEY is not set, so this run has its own. Open http://localhost:${port}/#key=${adminKey}`);
} else if (env.NODE_ENV === 'production' && adminKey.length < 16) {
  fail('ADMIN_KEY is too short to be safe. Make one with: openssl rand -hex 32');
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

/** Behind a web server the caller's address is the last one it added. Anyone can send the header, so it is only read when told to. */
const address = (c: Context) =>
  (env.TRUST_PROXY === 'true' && c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim()) || getConnInfo(c).remote.address || 'unknown';

const { app, store } = createGateway({
  db, config, adminKey, log, address,
  onRequest: env.LOG_REQUESTS === 'true' ? (line) => console.log(JSON.stringify({ time: new Date().toISOString(), ...line })) : undefined,
});
app.use('/*', secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    imgSrc: ["'self'", 'data:'],
    objectSrc: ["'none'"],
    baseUri: ["'none'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
  },
}));

// Built by scripts/build.ts: next to the bundled server, or in dist/ when the source runs directly
const web = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../dist/web' : './web', import.meta.url));
if (!existsSync(`${web}/index.html`)) log('The dashboard is not built. Run: npm run build');
app.get('/*', serveStatic({
  root: web,
  // The names of built files change with their content
  onFound: (path, c) => c.header('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'),
}));

const cleanUp = () => store.cleanUp(config.settings.request_log_days).catch((err) => log('Clean-up failed', err));
await cleanUp();
setInterval(cleanUp, 60 * 60_000).unref();

const server = serve({ fetch: app.fetch, hostname: env.HOST || '127.0.0.1', port }, (info) => {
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
