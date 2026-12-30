import type { Visitors } from './config.ts';
import type { Db, Sql } from './db/index.ts';
import { GatewayError, type AttemptSummary } from './errors.ts';
import { nanoToUsd } from './money.ts';
import { periodStart, today, toTeam, type RequestRow, type Team } from './store.ts';

const MINUTE = 60_000;
/** A crashed gateway gives its reserved money back after this long. */
const RESERVATION_MS = 10 * MINUTE;

export interface Admission {
  id: string;
  team: Team;
  minute: number;
  estimatedTokens: number;
  headers: Record<string, string>;
}

export interface FinishedRequest
  extends Omit<RequestRow, 'id' | 'team' | 'createdAt' | 'attempts'> {
  keyId: string;
  startedAt: number;
  attempts: AttemptSummary[];
}

const PERIOD = { day: 'today', week: 'this week', month: 'this month' };
const usd = (nano: number) => `$${nanoToUsd(nano).toFixed(nano < 1e7 && nano > 0 ? 6 : 2)}`;

export function createLimits(db: Db, now: () => number, visitors: Visitors | null = null) {
  /**
   * Checks rate limits and budget, and reserves what the request may cost.
   * The row lock on the team makes this one step at a time, across all gateways that share the database,
   * so parallel requests cannot spend the same dollar twice.
   */
  async function admit(teamId: string, id: string, estimate: { tokens: number; costNano: number }): Promise<Admission> {
    return db.transaction(async (sql) => {
      const [row] = await sql.query<Record<string, unknown>>('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
      if (!row) throw new GatewayError(401, 'authentication_error', 'invalid_api_key', 'This API key is not valid.');
      const team = toTeam(row);
      const at = now();
      const minute = Math.floor(at / MINUTE);
      const headers = await checkRate(sql, team, at, minute, estimate.tokens);
      await checkBudget(sql, team, at, estimate.costNano);
      if (team.visitor !== null) await countVisitor(sql, team.visitor, at);

      await sql.query('INSERT INTO reservations (id, team_id, cost_nano, expires_at) VALUES ($1, $2, $3, $4)', [
        id, team.id, estimate.costNano, new Date(at + RESERVATION_MS),
      ]);
      await sql.query(
        `INSERT INTO rate_windows (team_id, minute, requests, tokens) VALUES ($1, $2, 1, $3)
         ON CONFLICT (team_id, minute) DO UPDATE
         SET requests = rate_windows.requests + 1, tokens = rate_windows.tokens + EXCLUDED.tokens`,
        [team.id, minute, estimate.tokens],
      );
      return { id, team, minute, estimatedTokens: estimate.tokens, headers };
    });
  }

  /**
   * Sliding window: the last minute counts for the share of it that still lies within 60 seconds.
   * This avoids the double burst that a counter reset every minute would allow.
   */
  async function checkRate(sql: Sql, team: Team, at: number, minute: number, tokens: number) {
    if (team.rpm === null && team.tpm === null) return {};
    const rows = await sql.query<{ minute: unknown; requests: number; tokens: unknown }>(
      'SELECT minute, requests, tokens FROM rate_windows WHERE team_id = $1 AND minute >= $2',
      [team.id, minute - 1],
    );
    const elapsed = (at % MINUTE) / MINUTE;
    let usedRequests = 0;
    let usedTokens = 0;
    for (const r of rows) {
      const weight = Number(r.minute) === minute ? 1 : 1 - elapsed;
      usedRequests += r.requests * weight;
      usedTokens += Number(r.tokens) * weight;
    }

    const headers: Record<string, string> = {};
    const check = (what: 'requests' | 'tokens', limit: number | null, used: number, wanted: number) => {
      if (limit === null) return;
      headers[`x-ratelimit-limit-${what}`] = String(limit);
      if (used + wanted > limit) {
        headers[`x-ratelimit-remaining-${what}`] = String(Math.max(0, Math.floor(limit - used)));
        const tooBig = wanted > limit;
        throw new GatewayError(
          429,
          'rate_limit_error',
          what === 'requests' ? 'requests_per_minute' : 'tokens_per_minute',
          tooBig
            ? `This request may use ${wanted} tokens, more than team "${team.name}" may use in a minute (${limit}). Send less text or set a lower max_tokens.`
            : `Team "${team.name}" reached its limit of ${limit} ${what} per minute.`,
          { headers: { ...headers, 'retry-after': String(Math.max(1, Math.ceil((MINUTE - (at % MINUTE)) / 1000))) } },
        );
      }
      headers[`x-ratelimit-remaining-${what}`] = String(Math.floor(limit - used - wanted));
    };
    check('requests', team.rpm, usedRequests, 1);
    check('tokens', team.tpm, usedTokens, tokens);
    return headers;
  }

  async function checkBudget(sql: Sql, team: Team, at: number, wanted: number) {
    if (team.budgetNano === null) return;
    const [row] = await sql.query<{ spent: unknown; reserved: unknown }>(
      `SELECT
         COALESCE((SELECT sum(cost_nano) FROM usage_days WHERE team_id = $1 AND day >= $2::date), 0) AS spent,
         COALESCE((SELECT sum(cost_nano) FROM reservations WHERE team_id = $1 AND expires_at > $3), 0) AS reserved`,
      [team.id, periodStart(team.budgetPeriod, at), new Date(at)],
    );
    const spent = Number(row!.spent);
    const reserved = Number(row!.reserved);
    // Free models still work once the budget is used up
    if (wanted > 0 && spent + reserved + wanted > team.budgetNano) {
      const left = Math.max(0, team.budgetNano - spent - reserved);
      // 402 and not 429, because clients retry a 429 on their own
      throw new GatewayError(
        402,
        'insufficient_quota',
        'budget_exceeded',
        `Team "${team.name}" has ${usd(left)} left of its ${usd(team.budgetNano)} budget for ${PERIOD[team.budgetPeriod]}, and this request may cost up to ${usd(wanted)}.`,
      );
    }
  }

  /** Counts a request of a visitor. When it is refused, the transaction takes the count back. */
  async function countVisitor(sql: Sql, visitor: string, at: number) {
    if (!visitors) throw new GatewayError(403, 'permission_error', 'visitors_off', 'This gateway no longer takes visitors.');
    const used = (message: string) => new GatewayError(402, 'insufficient_quota', 'free_requests_used', message);
    const [mine] = await sql.query<{ requests: number }>(
      `INSERT INTO visitor_days (day, visitor, requests) VALUES ($1::date, $2, 1)
       ON CONFLICT (day, visitor) DO UPDATE SET requests = visitor_days.requests + 1 RETURNING requests`,
      [today(at), visitor],
    );
    if (mine!.requests > visitors.requests_per_day) {
      throw used(`You have used your ${visitors.requests_per_day} free requests for today. They start again at midnight UTC.`);
    }
    // Parallel visitors do not see each other's last request, so this can end a few requests late
    const [all] = await sql.query<{ requests: unknown }>('SELECT sum(requests) AS requests FROM visitor_days WHERE day = $1::date', [today(at)]);
    if (Number(all!.requests) > visitors.total_requests_per_day) {
      throw used('All free requests for today are used up, by everyone together. They start again at midnight UTC.');
    }
  }

  /** Replaces the reservation with the real cost and writes the request to the log. */
  async function settle(admission: Admission, done: FinishedRequest): Promise<void> {
    const at = new Date(now());
    await db.transaction(async (sql) => {
      // Same lock order as admit(), so the two cannot block each other
      await sql.query('SELECT 1 FROM teams WHERE id = $1 FOR UPDATE', [admission.team.id]);
      await sql.query('DELETE FROM reservations WHERE id = $1', [admission.id]);
      await sql.query('UPDATE rate_windows SET tokens = GREATEST(0, tokens + $3::bigint) WHERE team_id = $1 AND minute = $2', [
        admission.team.id, admission.minute, done.inputTokens + done.outputTokens - admission.estimatedTokens,
      ]);
      if (done.provider) {
        await sql.query(
          `INSERT INTO usage_days (team_id, day, model, provider, requests, input_tokens, output_tokens, cost_nano)
           VALUES ($1, $2::date, $3, $4, 1, $5, $6, $7)
           ON CONFLICT (team_id, day, model, provider) DO UPDATE SET
             requests = usage_days.requests + 1,
             input_tokens = usage_days.input_tokens + EXCLUDED.input_tokens,
             output_tokens = usage_days.output_tokens + EXCLUDED.output_tokens,
             cost_nano = usage_days.cost_nano + EXCLUDED.cost_nano`,
          [admission.team.id, at.toISOString().slice(0, 10), done.model, done.provider, done.inputTokens, done.outputTokens, done.costNano],
        );
      }
      await insertRequest(sql, admission.id, admission.team.id, done);
      await sql.query(
        `UPDATE api_keys SET last_used_at = $2::timestamptz
         WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < $2::timestamptz - interval '1 minute')`,
        [done.keyId, at],
      );
    });
  }

  async function insertRequest(sql: Sql, id: string, teamId: string, done: FinishedRequest) {
    await sql.query(
      `INSERT INTO requests (id, created_at, team_id, key_id, kind, model, provider, upstream_model, outcome, status, reason,
         stream, attempts, input_tokens, output_tokens, cost_nano, duration_ms, first_token_ms, trace_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17, $18, $19)`,
      [
        id, new Date(done.startedAt), teamId, done.keyId, done.kind, done.model, done.provider, done.upstreamModel,
        done.outcome, done.status, done.reason, done.stream, JSON.stringify(done.attempts), done.inputTokens,
        done.outputTokens, done.costNano, Math.round(done.durationMs),
        done.firstTokenMs === null ? null : Math.round(done.firstTokenMs), done.traceId,
      ],
    );
  }

  return {
    admit,
    settle,
    /** Logs a request that was turned away before it reached a provider. */
    logBlocked: (teamId: string, id: string, done: FinishedRequest) => insertRequest(db, id, teamId, done),
  };
}

export type Limits = ReturnType<typeof createLimits>;
