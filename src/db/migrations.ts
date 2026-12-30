/**
 * Each entry is one migration. Add new ones at the end and never edit an old one.
 * Money is stored in nano-dollars (1e-9 USD), so prices per token stay whole numbers.
 */
export const migrations: string[][] = [
  [
    `CREATE TABLE teams (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL UNIQUE,
      budget_nano bigint CHECK (budget_nano >= 0),
      budget_period text NOT NULL DEFAULT 'month' CHECK (budget_period IN ('day', 'week', 'month')),
      rpm int CHECK (rpm > 0),
      tpm int CHECK (tpm > 0),
      allowed_models text[],
      disabled boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE api_keys (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      name text NOT NULL,
      prefix text NOT NULL,
      hash text NOT NULL UNIQUE,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_used_at timestamptz,
      revoked_at timestamptz
    )`,
    `CREATE INDEX api_keys_team ON api_keys (team_id)`,

    // Requests and tokens per team and minute
    `CREATE TABLE rate_windows (
      team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      minute bigint NOT NULL,
      requests int NOT NULL DEFAULT 0,
      tokens bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (team_id, minute)
    )`,

    // Money set aside for requests that are still running
    `CREATE TABLE reservations (
      id uuid PRIMARY KEY,
      team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      cost_nano bigint NOT NULL,
      expires_at timestamptz NOT NULL
    )`,
    `CREATE INDEX reservations_team ON reservations (team_id)`,

    `CREATE TABLE usage_days (
      team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      day date NOT NULL,
      model text NOT NULL,
      provider text NOT NULL,
      requests bigint NOT NULL DEFAULT 0,
      input_tokens bigint NOT NULL DEFAULT 0,
      output_tokens bigint NOT NULL DEFAULT 0,
      cost_nano bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (team_id, day, model, provider)
    )`,

    // One row per request. Prompts and replies are never stored.
    `CREATE TABLE requests (
      id uuid PRIMARY KEY,
      created_at timestamptz NOT NULL,
      team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      key_id uuid REFERENCES api_keys(id) ON DELETE SET NULL,
      kind text NOT NULL,
      model text NOT NULL,
      provider text,
      upstream_model text,
      outcome text NOT NULL CHECK (outcome IN ('ok', 'failed', 'blocked', 'cancelled')),
      status int NOT NULL,
      reason text,
      stream boolean NOT NULL,
      attempts jsonb NOT NULL,
      input_tokens int NOT NULL,
      output_tokens int NOT NULL,
      cost_nano bigint NOT NULL,
      duration_ms int NOT NULL,
      first_token_ms int,
      trace_id text
    )`,
    `CREATE INDEX requests_created ON requests (created_at DESC)`,
    `CREATE INDEX requests_team_created ON requests (team_id, created_at DESC)`,
  ],
  [
    // Providers that pretend to be down for this team only, such as {"groq": "down"}
    `ALTER TABLE teams ADD COLUMN outages jsonb NOT NULL DEFAULT '{}'`,

    // Workspaces of visitors. `visitor` is a hash of the network they came from, new every day
    `ALTER TABLE teams ADD COLUMN visitor text`,
    `ALTER TABLE teams ADD COLUMN expires_at timestamptz`,
    `CREATE INDEX teams_expires ON teams (expires_at) WHERE expires_at IS NOT NULL`,
    `CREATE TABLE visitor_days (
      day date NOT NULL,
      visitor text NOT NULL,
      workspaces int NOT NULL DEFAULT 0,
      requests int NOT NULL DEFAULT 0,
      PRIMARY KEY (day, visitor)
    )`,
  ],
  [
    // Teams choose how their limits per minute are counted. The state belongs to the kit, see its postgresStore.
    // `rate_windows` is no longer used, but stays for one version, so that the last one can still be started again
    `ALTER TABLE teams ADD COLUMN rate_type text NOT NULL DEFAULT 'sliding-window'`,
    `CREATE TABLE rate_limits (key text PRIMARY KEY, state jsonb NOT NULL, expires_at double precision NOT NULL)`,
  ],
];
