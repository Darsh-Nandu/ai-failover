import type { AttemptSummary } from './errors.ts';
import type { Db } from './db/index.ts';

export type Period = 'day' | 'week' | 'month';

export interface Team {
  id: string;
  name: string;
  budgetNano: number | null;
  budgetPeriod: Period;
  rpm: number | null;
  tpm: number | null;
  allowedModels: string[] | null;
  disabled: boolean;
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
  allowedModels: string[] | null;
  disabled: boolean;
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
  allowedModels: r.allowed_models,
  disabled: r.disabled,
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
  allowedModels: 'allowed_models',
  disabled: 'disabled',
} as const satisfies Record<keyof TeamInput, string>;

export function createStore(db: Db, now: () => number) {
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

    async listTeams(): Promise<TeamStatus[]> {
      const at = now();
      const rows = await db.query<Row>(
        `SELECT t.*,
           COALESCE((SELECT sum(u.cost_nano) FROM usage_days u WHERE u.team_id = t.id AND u.day >=
             CASE t.budget_period WHEN 'day' THEN $1::date WHEN 'week' THEN $2::date ELSE $3::date END), 0) AS spent,
           COALESCE((SELECT sum(r.cost_nano) FROM reservations r WHERE r.team_id = t.id AND r.expires_at > $4), 0) AS reserved,
           (SELECT count(*) FROM api_keys k WHERE k.team_id = t.id AND k.revoked_at IS NULL) AS active_keys
         FROM teams t ORDER BY t.name`,
        [periodStart('day', at), periodStart('week', at), periodStart('month', at), new Date(at)],
      );
      return rows.map((r) => ({
        ...toTeam(r),
        spentNano: Number(r.spent),
        reservedNano: Number(r.reserved),
        activeKeys: Number(r.active_keys),
      }));
    },

    async createTeam(input: TeamInput): Promise<Team> {
      const [row] = await db.query<Row>(
        `INSERT INTO teams (name, budget_nano, budget_period, rpm, tpm, allowed_models, disabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [input.name, input.budgetNano, input.budgetPeriod, input.rpm, input.tpm, input.allowedModels, input.disabled],
      );
      return toTeam(row!);
    },

    async updateTeam(id: string, changes: Partial<TeamInput>): Promise<Team | null> {
      const keys = Object.keys(changes) as (keyof TeamInput)[];
      const set = keys.map((k, i) => `${COLUMNS[k]} = $${i + 2}`).join(', ');
      const [row] = await db.query<Row>(
        set ? `UPDATE teams SET ${set} WHERE id = $1 RETURNING *` : 'SELECT * FROM teams WHERE id = $1',
        [id, ...keys.map((k) => changes[k])],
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

    async listRequests(filter: { teamId?: string; before?: string; limit: number }): Promise<RequestRow[]> {
      const rows = await db.query<Row>(
        `SELECT r.*, t.name AS team FROM requests r JOIN teams t ON t.id = r.team_id
         WHERE ($1::uuid IS NULL OR r.team_id = $1::uuid) AND ($2::timestamptz IS NULL OR r.created_at < $2::timestamptz)
         ORDER BY r.created_at DESC LIMIT $3`,
        [filter.teamId ?? null, filter.before ? new Date(filter.before) : null, filter.limit],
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

    async usage(days: number) {
      const since = new Date(now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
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
      await db.query('DELETE FROM requests WHERE created_at < $1', [new Date(now() - logDays * 86_400_000)]);
      await db.query('DELETE FROM reservations WHERE expires_at < $1', [new Date(now())]);
      await db.query('DELETE FROM rate_windows WHERE minute < $1', [Math.floor(now() / 60_000) - 1]);
    },
  };
}

export type Store = ReturnType<typeof createStore>;
