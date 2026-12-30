import { Hono } from 'hono';
import { z } from 'zod';
import { networkOf } from '#kit/web/address';
import type { AdminDeps } from './admin.ts';
import type { Auth } from './auth.ts';
import { GatewayError } from './errors.ts';
import { usdToNano } from './money.ts';
import { RATE_TYPES, sha256, today, type TeamInput } from './store.ts';
import { check, modelsJson, outagesSchema, readJson, requestJson, requestQuery, statsJson, statsQuery, teamStatusJson } from './views.ts';

/**
 * What a gateway key may see of its own team, and the workspaces that visitors open for themselves.
 * Only visitors can change their workspace, because a normal key belongs to an app and not to a person.
 */
export function createWorkspace(deps: AdminDeps & { auth: Auth }) {
  const { config, store, health, auth, now } = deps;
  const rules = config.visitors;
  const app = new Hono();

  /** Changes every day and cannot be turned back into an address without the admin key. */
  const visitorOf = async (address: string) => (await sha256(`${deps.adminKey} ${today(now())} ${networkOf(address)}`)).slice(0, 32);

  app.get('/info', (c) =>
    c.json({
      visitors: rules && {
        hours: rules.hours, requests_per_day: rules.requests_per_day, max_tokens: rules.max_tokens,
        budget_usd: rules.budget_usd, rpm: rules.rpm, tpm: rules.tpm,
        // So that the start page can show the providers before a workspace exists
        models: modelsJson(config, health, { id: '', allowedModels: rules.models ?? null, outages: {} })
          .map((m) => ({ ...m, targets: m.targets.map((t) => ({ ...t, last_error: null, in_flight: 0 })) })),
      },
    }),
  );

  app.post('/visitors', async (c) => {
    if (!rules) throw new GatewayError(404, 'invalid_request_error', 'not_found', 'This gateway takes no visitors.');
    const { id, secret } = await store.createVisitor(await visitorOf(deps.address(c)), rules);
    c.header('cache-control', 'no-store');
    return c.json({ key: secret, ...(await describe(id)) }, 201);
  });

  async function describe(id: string) {
    const team = await store.getTeam(id);
    if (!team) throw new GatewayError(404, 'invalid_request_error', 'not_found', 'This workspace does not exist.');
    const use = team.visitor !== null && rules ? await store.visitorUse(team.visitor) : null;
    return {
      team: teamStatusJson(team),
      visitor: use && rules ? {
        expires_at: team.expiresAt,
        requests_left: Math.max(0, Math.min(rules.requests_per_day - use.mine, rules.total_requests_per_day - use.all)),
        requests_per_day: rules.requests_per_day,
      } : null,
    };
  }

  const changes = z.strictObject({
    outages: outagesSchema(config).optional(),
    budget_usd: z.number().min(0).max(rules?.budget_usd ?? 0).optional(),
    rpm: z.number().int().min(1).max(rules?.rpm ?? 1).optional(),
    // Another kind starts counting at zero. What a visitor may ask in a day stays the same
    rate_type: z.enum(RATE_TYPES).optional(),
  });
  const onlyVisitors = (visitor: string | null) => {
    if (visitor === null) throw new GatewayError(403, 'permission_error', 'read_only', 'A gateway key can only read. Use the admin key to change a team.');
  };

  app.use('/team/*', async (c, next) => {
    c.header('cache-control', 'no-store');
    await next();
  });

  app.get('/team', async (c) => c.json(await describe((await auth(c.req.raw)).team.id)));

  app.patch('/team', async (c) => {
    const { team } = await auth(c.req.raw);
    onlyVisitors(team.visitor);
    const { outages, budget_usd, rpm, rate_type } = check(changes, await readJson(c));
    const input: Partial<TeamInput> = {
      ...(outages && { outages }),
      ...(budget_usd !== undefined && { budgetNano: usdToNano(budget_usd) }),
      ...(rpm !== undefined && { rpm }),
      ...(rate_type && { rateType: rate_type }),
    };
    await store.updateTeam(team.id, input);
    if (outages) health.forget(team.id);
    return c.json(await describe(team.id));
  });

  app.delete('/team', async (c) => {
    const { team } = await auth(c.req.raw);
    onlyVisitors(team.visitor);
    await store.deleteTeam(team.id);
    health.forget(team.id);
    return c.body(null, 204);
  });

  app.get('/team/models', async (c) => {
    const { team } = await auth(c.req.raw);
    return c.json({ models: modelsJson(config, health, team), warnings: [] });
  });

  app.get('/team/requests', async (c) => {
    const { team } = await auth(c.req.raw);
    const { outcome, before, limit } = check(requestQuery, c.req.query());
    return c.json({ requests: (await store.listRequests({ teamId: team.id, outcome, before, limit })).map(requestJson) });
  });

  app.get('/team/stats', async (c) => {
    const { team } = await auth(c.req.raw);
    return c.json(statsJson(await store.stats(check(statsQuery, c.req.query()).hours, team.id)));
  });

  return app;
}
