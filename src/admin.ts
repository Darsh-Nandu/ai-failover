import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { networkOf } from '#kit/web/address';
import { bearer } from './auth.ts';
import type { Config } from './config.ts';
import { GatewayError } from './errors.ts';
import type { Health } from './health.ts';
import { nanoToUsd, usdToNano } from './money.ts';
import { createThrottle } from './network.ts';
import { RATE_TYPES, sha256, type Store, type TeamInput } from './store.ts';
import { check, keyJson, modelsJson, outagesSchema, readJson, requestJson, requestQuery, statsJson, statsQuery, teamJson, teamStatusJson } from './views.ts';

/** Wrong admin keys one address may send before it has to wait. */
const GUESSES = 10;
const WAIT_MS = 10 * 60_000;

const limit = z.number().int().positive().max(2_000_000_000).nullable();

const teamFields = {
  name: z.string().trim().min(1).max(80),
  budget_usd: z.number().min(0).max(1_000_000).nullable(),
  budget_period: z.enum(['day', 'week', 'month']),
  rpm: limit,
  tpm: limit,
  rate_type: z.enum(RATE_TYPES),
  allowed_models: z.array(z.string()).nullable(),
  disabled: z.boolean(),
  outages: z.record(z.string(), z.enum(['down', 'limited', 'slow'])),
};

const newTeam = z.strictObject({
  ...teamFields,
  budget_usd: teamFields.budget_usd.default(null),
  budget_period: teamFields.budget_period.default('month'),
  rpm: limit.default(null),
  tpm: limit.default(null),
  rate_type: teamFields.rate_type.default('sliding-window'),
  allowed_models: teamFields.allowed_models.default(null),
  disabled: z.boolean().default(false),
  outages: teamFields.outages.default({}),
});
const teamChanges = z.strictObject(teamFields).partial();
const newKey = z.strictObject({ name: z.string().trim().min(1).max(80) });
const usageQuery = z.object({ days: z.coerce.number().int().min(1).max(366).default(30) });

const notFound = (what: string) => new GatewayError(404, 'invalid_request_error', 'not_found', `This ${what} does not exist.`);

function idParam(value: string, what: string): string {
  if (!z.uuid().safeParse(value).success) throw notFound(what);
  return value;
}

/** Names on the wire differ from the database only for the budget. */
function toInput(body: Partial<z.infer<typeof newTeam>>): Partial<TeamInput> {
  const map: Partial<TeamInput> = {
    name: body.name,
    budgetNano: body.budget_usd == null ? body.budget_usd : usdToNano(body.budget_usd),
    budgetPeriod: body.budget_period,
    rpm: body.rpm,
    tpm: body.tpm,
    rateType: body.rate_type,
    allowedModels: body.allowed_models,
    disabled: body.disabled,
    outages: body.outages,
  };
  return Object.fromEntries(Object.entries(map).filter(([, v]) => v !== undefined));
}

const isDuplicate = (err: unknown) => (err as { code?: string }).code === '23505';
const nameTaken = () => new GatewayError(409, 'invalid_request_error', 'name_taken', 'Another team already has this name.');

export interface AdminDeps {
  adminKey: string;
  config: Config;
  store: Store;
  health: Health;
  now: () => number;
  address: (c: Context) => string;
}

export function createAdmin(deps: AdminDeps) {
  const { config, store, health } = deps;
  const guesses = createThrottle(GUESSES, WAIT_MS, deps.now);
  const expected = sha256(deps.adminKey);
  const app = new Hono();

  app.use(async (c, next) => {
    const from = networkOf(deps.address(c));
    const wait = guesses.blockedMs(from);
    if (wait > 0) {
      throw new GatewayError(429, 'rate_limit_error', 'too_many_guesses', 'Too many wrong keys. Try again in a few minutes.', {
        headers: { 'retry-after': String(Math.ceil(wait / 1000)) },
      });
    }
    // Comparing hashes keeps the time it takes from saying anything about the key
    if ((await sha256(bearer(c.req.header('authorization')) ?? '')) !== (await expected)) {
      guesses.add(from);
      throw new GatewayError(401, 'authentication_error', 'invalid_admin_key', 'Send the admin key as "Authorization: Bearer ...".');
    }
    c.header('cache-control', 'no-store');
    await next();
  });

  /** Outages may only name providers that exist. */
  const known = (input: Partial<TeamInput>) => {
    if (input.outages) check(outagesSchema(config), input.outages);
    return input;
  };

  app.get('/teams', async (c) => {
    const { visitors } = config;
    const [teams, use] = await Promise.all([store.listTeams(), visitors ? store.visitorUse(null) : null]);
    return c.json({
      teams: teams.map(teamStatusJson),
      visitors: visitors && use ? { today: use.visitors, requests_today: use.all, requests_per_day: visitors.total_requests_per_day } : null,
    });
  });

  app.post('/teams', async (c) => {
    const input = known(toInput(check(newTeam, await readJson(c)))) as TeamInput;
    try {
      return c.json(teamJson(await store.createTeam(input)), 201);
    } catch (err) {
      throw isDuplicate(err) ? nameTaken() : err;
    }
  });

  app.patch('/teams/:id', async (c) => {
    const id = idParam(c.req.param('id'), 'team');
    const changes = known(toInput(check(teamChanges, await readJson(c))));
    const team = await store.updateTeam(id, changes).catch((err) => {
      throw isDuplicate(err) ? nameTaken() : err;
    });
    if (!team) throw notFound('team');
    if (changes.outages) health.forget(id);
    return c.json(teamJson(team));
  });

  app.delete('/teams/:id', async (c) => {
    const id = idParam(c.req.param('id'), 'team');
    if (!(await store.deleteTeam(id))) throw notFound('team');
    health.forget(id);
    return c.body(null, 204);
  });

  app.get('/teams/:id/keys', async (c) =>
    c.json({ keys: (await store.listKeys(idParam(c.req.param('id'), 'team'))).map(keyJson) }),
  );

  app.post('/teams/:id/keys', async (c) => {
    const id = idParam(c.req.param('id'), 'team');
    const { name } = check(newKey, await readJson(c));
    const key = await store.createKey(id, name);
    if (!key) throw notFound('team');
    return c.json({ id: key.id, name, key: key.secret }, 201);
  });

  app.delete('/keys/:id', async (c) => {
    if (!(await store.revokeKey(idParam(c.req.param('id'), 'key')))) throw notFound('key');
    return c.body(null, 204);
  });

  app.get('/requests', async (c) => {
    const q = check(requestQuery, c.req.query());
    const rows = await store.listRequests({ ...q, teamId: q.team });
    return c.json({ requests: rows.map(requestJson) });
  });

  app.get('/stats', async (c) => {
    const { hours, team } = check(statsQuery, c.req.query());
    return c.json(statsJson(await store.stats(hours, team)));
  });

  app.get('/usage', async (c) => {
    const rows = await store.usage(check(usageQuery, c.req.query()).days);
    return c.json({
      usage: rows.map((r) => ({
        day: r.day, team: r.team, model: r.model, provider: r.provider, requests: r.requests,
        input_tokens: r.inputTokens, output_tokens: r.outputTokens, cost_usd: nanoToUsd(r.costNano),
      })),
    });
  });

  /** With `?team=`, outages that this team practises are part of the picture. */
  app.get('/models', async (c) => {
    const id = c.req.query('team');
    const team = id ? await store.getTeam(idParam(id, 'team')) : null;
    return c.json({ models: modelsJson(config, health, team ?? undefined), warnings: config.warnings });
  });

  return app;
}
