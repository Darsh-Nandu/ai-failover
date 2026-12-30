import type { Visitors } from './config.ts';
import { GatewayError, type AttemptSummary } from './errors.ts';
import type { Db } from './db/index.ts';
import type { Outages } from './outages.ts';

export type Period = 'day' | 'week' | 'month';

/** How requests and tokens per minute are counted. The kinds are explained in the kit. */
export const RATE_TYPES = ['sliding-window', 'fixed-window', 'sliding-log', 'token-bucket', 'gcra'] as const;
export type RateType = (typeof RATE_TYPES)[number];

export interface Team {
  id: string;
  name: string;
  budgetNano: number | null;
  budgetPeriod: Period;
  rpm: number | null;
  tpm: number | null;
  rateType: RateType;
  allowedModels: string[] | null;
  disabled: boolean;
  outages: Outages;
  /** Set for the workspace of a visitor: a hash of the network it was opened from. */
  visitor: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export interface TeamStatus extends Team {
  spentNano: number;
  reservedNano: number;
  activeKeys: number;
}

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface RequestRow {
  id: string;
  createdAt: string;
  team: string;
  kind: string;
  model: string;
  provider: string | null;
  upstreamModel: string | null;
  outcome: 'ok' | 'failed' | 'blocked' | 'cancelled';
  status: number;
  reason: string | null;
  stream: boolean;
  attempts: AttemptSummary[];
  inputTokens: number;
  outputTokens: number;
  costNano: number;
  durationMs: number;
  firstTokenMs: number | null;
  traceId: string | null;
}

export interface TeamInput {
  name: string;
  budgetNano: number | null;
  budgetPeriod: Period;
  rpm: number | null;
  tpm: number | null;
  rateType: RateType;
  allowedModels: string[] | null;
  disabled: boolean;
  outages: Outages;
}

type Row = Record<string, any>;

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const iso = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string).toISOString());

export const toTeam = (r: Row): Team => ({
  id: r.id,
  name: r.name,
  budgetNano: num(r.budget_nano),
  budgetPeriod: r.budget_period,
  rpm: num(r.rpm),
  tpm: num(r.tpm),
  rateType: r.rate_type,
  allowedModels: r.allowed_models,
  disabled: r.disabled,
  outages: r.outages ?? {},
  visitor: r.visitor,
  expiresAt: iso(r.expires_at),
  createdAt: iso(r.created_at)!,
});

/** First day of the running budget period, in UTC. Weeks start on Monday. */
export function periodStart(period: Period, now: number): string {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  if (period === 'month') d.setUTCDate(1);
  if (period === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return 'gw_' + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const COLUMNS = {
  name: 'name',
  budgetNano: 'budget_nano',
  budgetPeriod: 'budget_period',
  rpm: 'rpm',
  tpm: 'tpm',
  rateType: 'rate_type',
  allowedModels: 'allowed_models',
  disabled: 'disabled',
  outages: 'outages',
} as const satisfies Record<keyof TeamInput, string>;

export const today = (now: number) => new Date(now).toISOString().slice(0, 10);

const DAY = 86_400_000;
/** Width of one column in the chart, so that every range has about 30 of them. */
export const bucketSeconds = (hours: number) => (hours <= 1 ? 120 : hours <= 24 ? 3600 : hours <= 168 ? 6 * 3600 : 24 * 3600);

export interface RequestFilter {
  teamId?: string;
  outcome?: string;
  before?: string;
  limit: number;
}

export function createStore(db: Db, now: () => number) {
  async function teamStatus(where: string, param: unknown[] = []): Promise<TeamStatus[]> {
    const at = now();
    const rows = await db.query<Row>(
      `SELECT t.*,
         COALESCE((SELECT sum(u.cost_nano) FROM usage_days u WHERE u.team_id = t.id AND u.day >=
           CASE t.budget_period WHEN 'day' THEN $1::date WHEN 'week' THEN $2::date ELSE $3::date END), 0) AS spent,
         COALESCE((SELECT sum(r.cost_nano) FROM reservations r WHERE r.team_id = t.id AND r.expires_at > $4), 0) AS reserved,
         (SELECT count(*) FROM api_keys k WHERE k.team_id = t.id AND k.revoked_at IS NULL) AS active_keys
       FROM teams t WHERE ${where} ORDER BY t.name`,
      [periodStart('day', at), periodStart('week', at), periodStart('month', at), new Date(at), ...param],
    );
    return rows.map((r) => ({
      ...toTeam(r),
      spentNano: Number(r.spent),
      reservedNano: Number(r.reserved),
      activeKeys: Number(r.active_keys),
    }));
  }

  return {
    /** Finds the team behind an API key. Only a hash of the key is stored. */
    async findKey(secret: string): Promise<{ keyId: string; team: Team } | null> {
      const [row] = await db.query<Row>(
        `SELECT k.id AS key_id, t.* FROM api_keys k JOIN teams t ON t.id = k.team_id
         WHERE k.hash = $1 AND k.revoked_at IS NULL`,
        [await sha256(secret)],
      );
      return row ? { keyId: row.key_id, team: toTeam(row) } : null;
    },

    /** The workspaces of visitors are not listed, because there can be hundreds. */
    listTeams: () => teamStatus('t.visitor IS NULL'),

    getTeam: async (id: string): Promise<TeamStatus | null> => (await teamStatus('t.id = $5', [id]))[0] ?? null,

    async createTeam(input: TeamInput): Promise<Team> {
      const [row] = await db.query<Row>(
        `INSERT INTO teams (name, budget_nano, budget_period, rpm, tpm, rate_type, allowed_models, disabled, outages)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) RETURNING *`,
        [input.name, input.budgetNano, input.budgetPeriod, input.rpm, input.tpm, input.rateType, input.allowedModels, input.disabled, JSON.stringify(input.outages)],
      );
      return toTeam(row!);
    },

    /** Opens a workspace for a visitor and returns its only key. */
    async createVisitor(visitor: string, rules: Visitors): Promise<{ id: string; secret: string }> {
      const at = now();
      const secret = newSecret();
      const hash = await sha256(secret);
      return db.transaction(async (sql) => {
        const [day] = await sql.query<{ workspaces: number }>(
          `INSERT INTO visitor_days (day, visitor, workspaces) VALUES ($1::date, $2, 1)
           ON CONFLICT (day, visitor) DO UPDATE SET workspaces = visitor_days.workspaces + 1 RETURNING workspaces`,
          [today(at), visitor],
        );
        if (day!.workspaces > rules.workspaces_per_day) {
          throw new GatewayError(429, 'rate_limit_error', 'too_many_workspaces', 'You have opened enough workspaces for today. They start again at midnight UTC.');
        }
        const [team] = await sql.query<{ id: string }>(
          `INSERT INTO teams (name, budget_nano, budget_period, rpm, tpm, allowed_models, visitor, expires_at)
           VALUES ($1, $2, 'day', $3, $4, $5, $6, $7) RETURNING id`,
          [
            `Visitor ${crypto.randomUUID().slice(0, 8)}`, Math.round(rules.budget_usd * 1e9), rules.rpm, rules.tpm, rules.models ?? null,
            visitor, new Date(at + rules.hours * 3_600_000),
          ],
        );
        await sql.query('INSERT INTO api_keys (team_id, name, prefix, hash) VALUES ($1, $2, $3, $4)', [team!.id, 'Visitor', secret.slice(0, 9), hash]);
        return { id: team!.id, secret };
      });
    },

    /** Requests made today, by one visitor and by all of them. */
    async visitorUse(visitor: string | null): Promise<{ mine: number; all: number; visitors: number }> {
      const [row] = await db.query<Row>(
        `SELECT COALESCE(sum(requests) FILTER (WHERE visitor = $2), 0) AS mine, COALESCE(sum(requests), 0) AS all, count(*) AS visitors
         FROM visitor_days WHERE day = $1::date`,
        [today(now()), visitor],
      );
      return { mine: Number(row!.mine), all: Number(row!.all), visitors: Number(row!.visitors) };
    },

    /** Its keys, log and spending go with it. */
    async deleteTeam(id: string): Promise<boolean> {
      return (await db.query('DELETE FROM teams WHERE id = $1 RETURNING id', [id])).length > 0;
    },

    async updateTeam(id: string, changes: Partial<TeamInput>): Promise<Team | null> {
      const keys = Object.keys(changes) as (keyof TeamInput)[];
      const set = keys.map((k, i) => `${COLUMNS[k]} = $${i + 2}${k === 'outages' ? '::jsonb' : ''}`).join(', ');
      const [row] = await db.query<Row>(
        set ? `UPDATE teams SET ${set} WHERE id = $1 RETURNING *` : 'SELECT * FROM teams WHERE id = $1',
        [id, ...keys.map((k) => (k === 'outages' ? JSON.stringify(changes[k]) : changes[k]))],
      );
      return row ? toTeam(row) : null;
    },

    async listKeys(teamId: string): Promise<ApiKey[]> {
      const rows = await db.query<Row>('SELECT * FROM api_keys WHERE team_id = $1 ORDER BY created_at DESC', [teamId]);
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        prefix: r.prefix,
        createdAt: iso(r.created_at)!,
        lastUsedAt: iso(r.last_used_at),
        revokedAt: iso(r.revoked_at),
      }));
    },

    /** Returns the secret once. It cannot be read again later. */
    async createKey(teamId: string, name: string): Promise<{ id: string; secret: string } | null> {
      const secret = newSecret();
      const [row] = await db.query<{ id: string }>(
        `INSERT INTO api_keys (team_id, name, prefix, hash)
         SELECT id, $2::text, $3::text, $4::text FROM teams WHERE id = $1 RETURNING id`,
        [teamId, name, secret.slice(0, 9), await sha256(secret)],
      );
      return row ? { id: row.id, secret } : null;
    },

    async revokeKey(id: string): Promise<boolean> {
      const rows = await db.query('UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1 RETURNING id', [id]);
      return rows.length > 0;
    },

    async listRequests(filter: RequestFilter): Promise<RequestRow[]> {
      const rows = await db.query<Row>(
        `SELECT r.*, t.name AS team FROM requests r JOIN teams t ON t.id = r.team_id
         WHERE ($1::uuid IS NULL OR r.team_id = $1::uuid) AND ($2::timestamptz IS NULL OR r.created_at < $2::timestamptz)
           AND ($4::text IS NULL OR ($4 = 'switched' AND r.outcome = 'ok' AND jsonb_array_length(r.attempts) > 1) OR r.outcome = $4)
         ORDER BY r.created_at DESC LIMIT $3`,
        [filter.teamId ?? null, filter.before ? new Date(filter.before) : null, filter.limit, filter.outcome ?? null],
      );
      return rows.map((r) => ({
        id: r.id,
        createdAt: iso(r.created_at)!,
        team: r.team,
        kind: r.kind,
        model: r.model,
        provider: r.provider,
        upstreamModel: r.upstream_model,
        outcome: r.outcome,
        status: r.status,
        reason: r.reason,
        stream: r.stream,
        attempts: r.attempts,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        costNano: Number(r.cost_nano),
        durationMs: r.duration_ms,
        firstTokenMs: r.first_token_ms,
        traceId: r.trace_id,
      }));
    },

    /** Everything the overview shows, for one team or for all of them. */
    async stats(hours: number, teamId: string | null = null) {
      const width = bucketSeconds(hours);
      const from = (Math.floor(now() / 1000 / width) - Math.round((hours * 3600) / width) + 1) * width;
      const params = [new Date(from * 1000), teamId];
      const where = 'r.created_at >= $1 AND ($2::uuid IS NULL OR r.team_id = $2::uuid)';
      const [buckets, [times], providers] = await Promise.all([
        db.query<Row>(
          `SELECT floor(extract(epoch FROM r.created_at) / $3)::bigint * $3 AS at, r.provider, r.outcome,
             (r.outcome = 'ok' AND jsonb_array_length(r.attempts) > 1) AS switched, count(*) AS requests, sum(r.cost_nano) AS cost,
             sum(r.input_tokens + r.output_tokens) AS tokens
           FROM requests r WHERE ${where} GROUP BY 1, 2, 3, 4 ORDER BY 1`,
          [...params, width],
        ),
        db.query<Row>(
          `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY first_token_ms) AS first
           FROM requests r WHERE ${where} AND r.outcome = 'ok'`,
          params,
        ),
        db.query<Row>(
          `SELECT a->>'provider' AS provider, count(*) AS asked, count(*) FILTER (WHERE a->>'result' = 'failed') AS failed,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY (a->>'ms')::float) FILTER (WHERE a->>'result' = 'ok') AS ms
           FROM requests r CROSS JOIN jsonb_array_elements(r.attempts) a
           WHERE ${where} AND a->>'result' <> 'skipped' AND a->>'practice' IS NULL GROUP BY 1 ORDER BY 1`,
          params,
        ),
      ]);
      return {
        from: new Date(from * 1000).toISOString(),
        bucketSeconds: width,
        buckets: buckets.map((b) => ({
          at: new Date(Number(b.at) * 1000).toISOString(), provider: b.provider as string | null, outcome: b.outcome as RequestRow['outcome'],
          switched: Boolean(b.switched), requests: Number(b.requests), costNano: Number(b.cost), tokens: Number(b.tokens),
        })),
        medianMs: num(times!.p50),
        slowMs: num(times!.p95),
        firstTokenMs: num(times!.first),
        providers: providers.map((p) => ({ provider: p.provider as string, asked: Number(p.asked), failed: Number(p.failed), medianMs: num(p.ms) })),
      };
    },

    async usage(days: number) {
      const since = today(now() - (days - 1) * DAY);
      const rows = await db.query<Row>(
        `SELECT u.day::text AS day, t.name AS team, u.model, u.provider, u.requests, u.input_tokens, u.output_tokens, u.cost_nano
         FROM usage_days u JOIN teams t ON t.id = u.team_id WHERE u.day >= $1::date
         ORDER BY u.day DESC, u.cost_nano DESC, t.name`,
        [since],
      );
      return rows.map((r) => ({
        day: r.day as string,
        team: r.team as string,
        model: r.model as string,
        provider: r.provider as string,
        requests: Number(r.requests),
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
        costNano: Number(r.cost_nano),
      }));
    },

    /** Removes old log rows and leftovers of requests that never finished. */
    async cleanUp(logDays: number): Promise<void> {
      await db.query('DELETE FROM requests WHERE created_at < $1', [new Date(now() - logDays * DAY)]);
      await db.query('DELETE FROM reservations WHERE expires_at < $1', [new Date(now())]);
      await db.query('DELETE FROM rate_limits WHERE expires_at < $1', [now()]);
      await db.query('DELETE FROM teams WHERE expires_at < $1', [new Date(now())]);
      await db.query('DELETE FROM visitor_days WHERE day < $1::date', [today(now() - logDays * DAY)]);
    },
  };
}

export type Store = ReturnType<typeof createStore>;
