import { Hono } from 'hono';
import { z } from 'zod';
import type { Config } from './config.ts';
import { GatewayError, badRequest } from './errors.ts';
import type { Health } from './health.ts';
import { nanoToUsd, usdToNano } from './money.ts';
import { sha256, type ApiKey, type RequestRow, type Store, type Team, type TeamInput, type TeamStatus } from './store.ts';

const limit = z.number().int().positive().max(2_000_000_000).nullable();

const teamFields = {
  name: z.string().trim().min(1).max(80),
  budget_usd: z.number().min(0).max(1_000_000).nullable(),
  budget_period: z.enum(['day', 'week', 'month']),
  rpm: limit,
  tpm: limit,
  allowed_models: z.array(z.string()).nullable(),
  disabled: z.boolean(),
};

const newTeam = z.strictObject({
  ...teamFields,
  budget_usd: teamFields.budget_usd.default(null),
  budget_period: teamFields.budget_period.default('month'),
  rpm: limit.default(null),
  tpm: limit.default(null),
  allowed_models: teamFields.allowed_models.default(null),
  disabled: z.boolean().default(false),
});
const teamChanges = z.strictObject(teamFields).partial();
const newKey = z.strictObject({ name: z.string().trim().min(1).max(80) });
const requestQuery = z.object({
  team: z.uuid().optional(),
  before: z.iso.datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const usageQuery = z.object({ days: z.coerce.number().int().min(1).max(366).default(30) });

const notFound = (what: string) => new GatewayError(404, 'invalid_request_error', 'not_found', `This ${what} does not exist.`);

function check<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw badRequest(z.prettifyError(parsed.error));
  return parsed.data;
}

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
    allowedModels: body.allowed_models,
    disabled: body.disabled,
  };
  return Object.fromEntries(Object.entries(map).filter(([, v]) => v !== undefined));
}

const teamJson = (t: Team) => ({
  id: t.id,
  name: t.name,
  budget_usd: t.budgetNano === null ? null : nanoToUsd(t.budgetNano),
  budget_period: t.budgetPeriod,
  rpm: t.rpm,
  tpm: t.tpm,
  allowed_models: t.allowedModels,
  disabled: t.disabled,
  created_at: t.createdAt,
});

const teamStatusJson = (t: TeamStatus) => ({
  ...teamJson(t),
  spent_usd: nanoToUsd(t.spentNano),
  reserved_usd: nanoToUsd(t.reservedNano),
  active_keys: t.activeKeys,
});

const keyJson = (k: ApiKey) => ({
  id: k.id,
  name: k.name,
  prefix: k.prefix,
  created_at: k.createdAt,
  last_used_at: k.lastUsedAt,
  revoked_at: k.revokedAt,
});

const requestJson = (r: RequestRow) => ({
  id: r.id,
  created_at: r.createdAt,
  team: r.team,
  kind: r.kind,
  model: r.model,
  provider: r.provider,
  upstream_model: r.upstreamModel,
  outcome: r.outcome,
  status: r.status,
  reason: r.reason,
  stream: r.stream,
  attempts: r.attempts,
  input_tokens: r.inputTokens,
  output_tokens: r.outputTokens,
  cost_usd: nanoToUsd(r.costNano),
  duration_ms: r.durationMs,
  first_token_ms: r.firstTokenMs,
  trace_id: r.traceId,
});

const isDuplicate = (err: unknown) => (err as { code?: string }).code === '23505';
const nameTaken = () => new GatewayError(409, 'invalid_request_error', 'name_taken', 'Another team already has this name.');

export function createAdmin(deps: { adminKey: string; config: Config; store: Store; health: Health }) {
  const { config, store, health } = deps;
  const expected = sha256(deps.adminKey);
  const app = new Hono();

  app.use(async (c, next) => {
    const sent = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? '';
    // Comparing hashes keeps the time it takes from saying anything about the key
    if ((await sha256(sent)) !== (await expected)) {
      throw new GatewayError(401, 'authentication_error', 'invalid_admin_key', 'Send the admin key as "Authorization: Bearer ...".');
    }
    c.header('cache-control', 'no-store');
    await next();
  });

  const json = async (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);

  app.get('/teams', async (c) => c.json({ teams: (await store.listTeams()).map(teamStatusJson) }));

  app.post('/teams', async (c) => {
    const input = toInput(check(newTeam, await json(c))) as TeamInput;
    try {
      return c.json(teamJson(await store.createTeam(input)), 201);
    } catch (err) {
      throw isDuplicate(err) ? nameTaken() : err;
    }
  });

  app.patch('/teams/:id', async (c) => {
    const id = idParam(c.req.param('id'), 'team');
    const changes = toInput(check(teamChanges, await json(c)));
    const team = await store.updateTeam(id, changes).catch((err) => {
      throw isDuplicate(err) ? nameTaken() : err;
    });
    if (!team) throw notFound('team');
    return c.json(teamJson(team));
  });

  app.get('/teams/:id/keys', async (c) =>
    c.json({ keys: (await store.listKeys(idParam(c.req.param('id'), 'team'))).map(keyJson) }),
  );

  app.post('/teams/:id/keys', async (c) => {
    const id = idParam(c.req.param('id'), 'team');
    const { name } = check(newKey, await json(c));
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
    const rows = await store.listRequests({ teamId: q.team, before: q.before, limit: q.limit });
    return c.json({ requests: rows.map(requestJson) });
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

  /** Every model with its targets in order, and whether each one is working. */
  app.get('/models', (c) =>
    c.json({
      models: [...config.models].map(([name, targets]) => ({
        name,
        targets: targets.map((t) => {
          const s = health.status(t);
          return {
            provider: t.provider,
            type: t.upstream.type,
            model: t.model,
            input_price: t.input_price,
            output_price: t.output_price,
            state: s.state,
            rest_ms: s.restMs,
            last_error: s.lastError,
            in_flight: s.inFlight,
            max_concurrency: t.upstream.max_concurrency ?? null,
          };
        }),
      })),
      warnings: config.warnings,
    }),
  );

  return app;
}
