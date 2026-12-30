import { z } from 'zod';
import type { Config } from './config.ts';
import { badRequest } from './errors.ts';
import type { Health } from './health.ts';
import { nanoToUsd } from './money.ts';
import type { Outages } from './outages.ts';
import type { ApiKey, RequestRow, Store, Team, TeamStatus } from './store.ts';

/** How things look on the wire. The owner's API and the one for a single team share these. */

export function check<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw badRequest(z.prettifyError(parsed.error));
  return parsed.data;
}

export const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);

export const requestQuery = z.object({
  team: z.uuid().optional(),
  outcome: z.enum(['ok', 'switched', 'blocked', 'failed', 'cancelled']).optional(),
  before: z.iso.datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const statsQuery = z.object({
  team: z.uuid().optional(),
  hours: z.coerce.number().int().min(1).max(720).default(24),
});

/** Only providers from the config can be practised with. */
export const outagesSchema = (config: Config) =>
  z.record(z.string(), z.enum(['down', 'limited', 'slow'])).refine(
    (o) => Object.keys(o).every((name) => config.providers.has(name)),
    { message: 'This provider does not exist' },
  );

export const teamJson = (t: Team) => ({
  id: t.id,
  name: t.name,
  budget_usd: t.budgetNano === null ? null : nanoToUsd(t.budgetNano),
  budget_period: t.budgetPeriod,
  rpm: t.rpm,
  tpm: t.tpm,
  rate_type: t.rateType,
  allowed_models: t.allowedModels,
  disabled: t.disabled,
  outages: t.outages,
  created_at: t.createdAt,
});

export const teamStatusJson = (t: TeamStatus) => ({
  ...teamJson(t),
  spent_usd: nanoToUsd(t.spentNano),
  reserved_usd: nanoToUsd(t.reservedNano),
  active_keys: t.activeKeys,
});

export const keyJson = (k: ApiKey) => ({
  id: k.id,
  name: k.name,
  prefix: k.prefix,
  created_at: k.createdAt,
  last_used_at: k.lastUsedAt,
  revoked_at: k.revokedAt,
});

export const requestJson = (r: RequestRow) => ({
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

export const statsJson = (s: Awaited<ReturnType<Store['stats']>>) => ({
  from: s.from,
  bucket_seconds: s.bucketSeconds,
  buckets: s.buckets.map((b) => ({
    at: b.at, provider: b.provider, outcome: b.outcome, switched: b.switched, requests: b.requests, tokens: b.tokens, cost_usd: nanoToUsd(b.costNano),
  })),
  median_ms: s.medianMs,
  slow_ms: s.slowMs,
  first_token_ms: s.firstTokenMs,
  providers: s.providers.map((p) => ({ provider: p.provider, asked: p.asked, failed: p.failed, median_ms: p.medianMs })),
});

/** Models with their targets in order, and whether each one works. With a team, as that team sees it. */
export const modelsJson = (config: Config, health: Health, team?: { id: string; allowedModels: string[] | null; outages: Outages }) =>
  [...config.models]
    .filter(([name]) => !team?.allowedModels || team.allowedModels.includes(name))
    .map(([name, targets]) => ({
      name,
      targets: targets.map((t) => {
        const outage = team?.outages[t.provider] ?? null;
        const s = health.status(t, outage && team ? team.id : '');
        return {
          provider: t.provider,
          label: t.upstream.label ?? null,
          type: t.upstream.type,
          model: t.model,
          input_price: t.input_price,
          output_price: t.output_price,
          state: s.state,
          rest_ms: s.restMs,
          last_error: s.lastError,
          in_flight: s.inFlight,
          max_concurrency: t.upstream.max_concurrency ?? null,
          outage,
        };
      }),
    }));
