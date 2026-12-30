import type { Db } from '../src/db/index.ts';

/**
 * A made-up day for the dashboard of the demo: three teams, and a two-hour outage of the first provider.
 * It is written straight into the tables, because the gateway only records what happens now.
 */
const TEAMS = [
  { name: 'Support chat', budget: 1.5, period: 'day', rpm: 60 },
  { name: 'Search page', budget: 1, period: 'week', rpm: 120 },
  { name: 'Night reports', budget: 0.3, period: 'day', rpm: 5 },
] as const;

const PRICE: Record<string, [number, number, string]> = {
  groq: [170, 360, 'gpt-oss-20b'],
  gemini: [250, 1500, 'gemini-3.1-flash-lite'],
  mistral: [200, 200, 'ministral-14b'],
};
const HOUR = 3_600_000;

export async function addHistory(db: Db, now = Date.now()) {
  // The same day for everyone, so that pictures of it can be compared
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const between = (low: number, high: number) => Math.round(low + random() * (high - low));

  const ids: string[] = [];
  for (const t of TEAMS) {
    const [row] = await db.query<{ id: string }>(
      `INSERT INTO teams (name, budget_nano, budget_period, rpm, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [t.name, Math.round(t.budget * 1e9), t.period, t.rpm, new Date(now - 26 * HOUR)],
    );
    ids.push(row!.id);
    await db.query(`INSERT INTO api_keys (team_id, name, prefix, hash, last_used_at) VALUES ($1, 'Production', $2, $3, $4)`, [
      row!.id, `gw_${t.name.slice(0, 2)}7Kd`, crypto.randomUUID(), new Date(now - 60_000),
    ]);
  }

  const rows = [];
  for (let at = now - 24 * HOUR; at < now - 40_000; at += between(20, 270) * 1000) {
    const ago = (now - at) / HOUR;
    const pick = random() * 10;
    const team = pick < 6 ? 0 : pick < 9 ? 1 : 2;
    const outage = ago > 5 && ago < 7;
    const input = between(1200, 9000);
    const output = between(80, 900);
    const attempts: object[] = [];
    let provider: string | null = 'groq';
    let ms = 0;
    if (team === 2 && ago < 3) {
      rows.push({ at, team, provider: null, outcome: 'blocked', status: 429, reason: 'requests_per_minute', attempts, input: 0, output: 0, cost: 0, ms: 4 });
      continue;
    }
    if (outage) {
      const asked = random() < 0.15;
      const lost = asked ? between(900, 3000) : 0;
      attempts.push({ provider: 'groq', model: PRICE.groq![2], result: asked ? 'failed' : 'skipped', reason: asked ? 'server_error' : 'circuit_open', status: asked ? 503 : null, ms: lost });
      ms += lost;
      provider = random() < 0.9 ? 'mistral' : 'gemini';
      if (provider === 'gemini') {
        attempts.push({ provider: 'mistral', model: PRICE.mistral![2], result: 'failed', reason: 'rate_limited', status: 429, ms: 210 });
        ms += 210;
      }
    }
    const [inPrice, outPrice, model] = PRICE[provider]!;
    const first = between(180, 600);
    attempts.push({ provider, model, result: 'ok', reason: null, status: 200, ms: first });
    rows.push({ at, team, provider, model, outcome: 'ok', status: 200, reason: null, attempts, input, output, cost: input * inPrice + output * outPrice, ms: ms + first + output * between(1, 3), first: ms + first });
  }
  const data = rows.map((r) => ({ ...r, team: ids[r.team], at: new Date(r.at).toISOString() }));
  const table = `jsonb_to_recordset($1::jsonb) AS x(at timestamptz, team uuid, provider text, model text, outcome text, status int, reason text, attempts jsonb, input int, output int, cost bigint, ms int, first int)`;
  await db.query(
    `INSERT INTO requests (id, created_at, team_id, kind, model, provider, upstream_model, outcome, status, reason, stream, attempts, input_tokens, output_tokens, cost_nano, duration_ms, first_token_ms)
     SELECT gen_random_uuid(), at, team, 'chat', 'fast', provider, model, outcome, status, reason, true, attempts, input, output, cost, ms, first FROM ${table}`,
    [JSON.stringify(data)],
  );
  await db.query(
    `INSERT INTO usage_days (team_id, day, model, provider, requests, input_tokens, output_tokens, cost_nano)
     SELECT team, (at AT TIME ZONE 'UTC')::date, 'fast', provider, count(*), sum(input), sum(output), sum(cost) FROM ${table} WHERE outcome = 'ok' GROUP BY 1, 2, 4`,
    [JSON.stringify(data)],
  );
}
