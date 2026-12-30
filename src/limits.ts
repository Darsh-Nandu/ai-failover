import type { Verdict } from '#kit/limits/algorithms';
import { fixedWindow, gcra, slidingLog, slidingWindow, tokenBucket, type Rule } from '#kit/limits/rules';
import { postgresStore } from '#kit/stores/postgres';
import type { Ask } from '#kit/stores/store';
import type { Visitors } from './config.ts';
import type { Db, Sql } from './db/index.ts';
import { GatewayError, type AttemptSummary } from './errors.ts';
import { nanoToUsd } from './money.ts';
import { periodStart, today, toTeam, type RequestRow, type Team } from './store.ts';

/** A crashed gateway gives its reserved money back after this long. */
const RESERVATION_MS = 10 * 60_000;

export interface Admission {
  id: string;
  team: Team;
  /** When the request was counted. */
  at: number;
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

/** The rules of a team, in the way it wants them to be counted. */
export function rateRules(team: Pick<Team, 'rpm' | 'tpm' | 'rateType'>): Rule[] {
  const rule = (unit: 'requests' | 'tokens', limit: number): Rule => {
    const about = { name: unit, unit, per: '1m' as const };
    switch (team.rateType) {
      case 'fixed-window': return fixedWindow({ ...about, limit });
      case 'sliding-log': return slidingLog({ ...about, limit });
      case 'token-bucket': return tokenBucket({ ...about, capacity: limit, refill: limit });
      // Spreads requests evenly. Tokens come in lumps of one request, so they need the room of a whole minute
      case 'gcra': return gcra({ ...about, limit, burst: unit === 'requests' ? Math.ceil(limit / 10) : limit });
      default: return slidingWindow({ ...about, limit });
    }
  };
  return [...(team.rpm === null ? [] : [rule('requests', team.rpm)]), ...(team.tpm === null ? [] : [rule('tokens', team.tpm)])];
}

export function createLimits(db: Db, now: () => number, visitors: Visitors | null = null) {
  /** The counters of the kit, inside a transaction that is already open. */
  const counters = (sql: Sql) => postgresStore({ transaction: (run) => run((text, params) => sql.query(text, params)) }, { now });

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
      const { headers, at } = await checkRate(sql, team, id, estimate.tokens);
      await checkBudget(sql, team, at, estimate.costNano);
      if (team.visitor !== null) await countVisitor(sql, team.visitor, at);

      await sql.query('INSERT INTO reservations (id, team_id, cost_nano, expires_at) VALUES ($1, $2, $3, $4)', [
        id, team.id, estimate.costNano, new Date(at + RESERVATION_MS),
      ]);
      return { id, team, at, estimatedTokens: estimate.tokens, headers };
    });
  }

  /** Requests and tokens per minute, counted by the kit in the way the team has chosen. */
  async function checkRate(sql: Sql, team: Team, id: string, tokens: number) {
    const asks = rateRules(team).map((rule): Ask => ({ key: `${team.id}:${rule.type}:${rule.name}`, rule, cost: rule.unit === 'tokens' ? tokens : 1, id }));
    if (asks.length === 0) return { headers: {}, at: now() };
    const { at, verdicts } = await counters(sql).take(asks, false);
    const headers: Record<string, string> = {};
    const refused: { ask: Ask; verdict: Verdict }[] = [];
    asks.forEach((ask, i) => {
      const verdict = verdicts[i]!;
      headers[`x-ratelimit-limit-${ask.rule.unit}`] = String(ask.rule.unit === 'tokens' ? team.tpm : team.rpm);
      headers[`x-ratelimit-remaining-${ask.rule.unit}`] = String(Math.floor(verdict.remaining + 1e-6));
      if (!verdict.allowed) refused.push({ ask, verdict });
    });
    if (refused.length > 0) {
      const { ask: { rule, cost }, verdict } = refused.sort((a, b) => (b.verdict.retryAfterMs ?? Infinity) - (a.verdict.retryAfterMs ?? Infinity))[0]!;
      const never = verdict.retryAfterMs === null;
      throw new GatewayError(
        429,
        'rate_limit_error',
        rule.unit === 'requests' ? 'requests_per_minute' : 'tokens_per_minute',
        never
          ? `This request may use ${cost} tokens, more than team "${team.name}" may use in a minute (${team.tpm}). Send less text or set a lower max_tokens.`
          : `Team "${team.name}" reached its limit of ${rule.unit === 'tokens' ? team.tpm : team.rpm} ${rule.unit} per minute.`,
        { headers: { ...headers, 'retry-after': String(never ? 60 : Math.max(1, Math.ceil(verdict.retryAfterMs! / 1000))) } },
      );
    }
    return { headers, at };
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
      const { team, id, estimatedTokens } = admission;
      const delta = done.inputTokens + done.outputTokens - estimatedTokens;
      const rules = rateRules(team).filter((rule) => rule.unit === 'tokens');
      if (delta !== 0 && rules.length > 0) {
        await counters(sql).amend(rules.map((rule) => ({ key: `${team.id}:${rule.type}:${rule.name}`, rule, id, at: admission.at, delta })));
      }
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
