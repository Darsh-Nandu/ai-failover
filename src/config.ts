import { parse } from 'yaml';
import { z } from 'zod';
import { addressOf, PRESETS, type Provider as KitProvider, type ProviderType, type Target as KitTarget } from '#kit/ai/types';

const providerSchema = z.strictObject({
  /** Name shown to people, such as "Google Gemini". */
  label: z.string().optional(),
  type: z.enum(Object.keys(PRESETS) as [ProviderType, ...ProviderType[]]),
  base_url: z.url().optional(),
  api_key: z.string().optional(),
  headers: z.record(z.string(), z.string()).default({}),
  /** Time allowed until a full reply, or until the first piece of a streamed one. */
  timeout_ms: z.number().int().positive().default(60_000),
  /** Longest silence allowed in the middle of a streamed reply. */
  idle_timeout_ms: z.number().int().positive().default(30_000),
  /** Requests in flight before traffic moves on to the next target. */
  max_concurrency: z.number().int().positive().optional(),
});

const price = z.number().min(0).default(0);
const count = z.number().int().positive();

const targetSchema = z.strictObject({
  provider: z.string(),
  model: z.string(),
  /** US dollars per million tokens. */
  input_price: price,
  output_price: price,
  cached_input_price: z.number().min(0).optional(),
  /** Extra fields for this model, such as `reasoning_effort: low`. They win over what the app sent. */
  params: z.record(z.string(), z.any()).optional(),
});

const configSchema = z.strictObject({
  settings: z
    .strictObject({
      /** Failures in a row before a target is rested. */
      circuit_failures: z.number().int().positive().default(3),
      circuit_cooldown_ms: z.number().int().positive().default(30_000),
      /** Reply length assumed when a request sets no limit of its own. */
      default_max_tokens: z.number().int().positive().default(8192),
      request_log_days: z.number().int().positive().default(30),
      /** Requests running at the same time, for all teams together. More are asked to come back in a second. */
      max_parallel: z.number().int().positive().default(500),
      max_body_mb: z.number().positive().max(100).default(32),
    })
    .prefault({}),
  /** Lets anyone open a small workspace of their own without an account. Left out, nobody can. */
  visitors: z
    .strictObject({
      hours: z.number().int().positive().max(720).default(24),
      models: z.array(z.string()).min(1).optional(),
      /** One address counts as one visitor. */
      requests_per_day: count.default(40),
      workspaces_per_day: count.default(5),
      /** All visitors together, so that strangers cannot use up the provider keys. */
      total_requests_per_day: count.default(400),
      max_tokens: count.default(400),
      max_parallel: count.default(3),
      budget_usd: z.number().positive().default(0.02),
      rpm: count.default(12),
      tpm: count.default(10_000),
    })
    .optional(),
  providers: z.record(z.string().regex(/^[\w-]+$/), providerSchema),
  models: z.record(z.string(), z.strictObject({ targets: z.array(targetSchema).min(1) })),
});

export type Settings = z.infer<typeof configSchema>['settings'];
export type Visitors = NonNullable<z.infer<typeof configSchema>['visitors']>;

export interface Provider extends KitProvider {
  label?: string | undefined;
}

export interface Target extends KitTarget {
  upstream: Provider;
}

export interface Config {
  settings: Settings;
  providers: Map<string, Provider>;
  models: Map<string, Target[]>;
  visitors: Visitors | null;
  warnings: string[];
}

type Env = Record<string, string | undefined>;

/** Replaces ${NAME} and ${NAME:-default}, and reports the names that are not set. */
function expand(value: unknown, env: Env, missing: Set<string>): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) => {
      const found = env[name] || fallback;
      if (found === undefined) missing.add(name);
      return found ?? '';
    });
  }
  if (Array.isArray(value)) return value.map((v) => expand(v, env, missing));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v, env, missing)]));
  }
  return value;
}

export function loadConfig(yaml: string, env: Env = {}): Config {
  const raw = (parse(yaml) ?? {}) as { providers?: Record<string, unknown>; models?: unknown };
  const warnings: string[] = [];
  const disabled = new Set<string>();

  // A provider whose key is not set is left out, so one config file can list them all
  const providersRaw: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(raw.providers ?? {})) {
    const missing = new Set<string>();
    const expanded = expand(value, env, missing);
    if (missing.size > 0) {
      disabled.add(name);
      warnings.push(`Provider "${name}" is off: ${[...missing].join(', ')} is not set`);
    } else {
      providersRaw[name] = expanded;
    }
  }

  const missing = new Set<string>();
  const modelsRaw = expand(raw.models, env, missing);
  if (missing.size > 0) throw new Error(`Invalid gateway config: the models use ${[...missing].join(', ')}, which is not set`);

  const parsed = configSchema.safeParse({ ...raw, providers: providersRaw, models: modelsRaw });
  if (!parsed.success) throw new Error(`Invalid gateway config:\n${z.prettifyError(parsed.error)}`);

  const providers = new Map<string, Provider>();
  for (const [name, p] of Object.entries(parsed.data.providers)) {
    const base_url = addressOf(p.type, p.base_url);
    if (!base_url) throw new Error(`Invalid gateway config: provider "${name}" needs a base_url`);
    providers.set(name, { ...p, name, base_url });
  }

  const models = new Map<string, Target[]>();
  for (const [alias, { targets }] of Object.entries(parsed.data.models)) {
    const usable: Target[] = [];
    for (const t of targets) {
      const upstream = providers.get(t.provider);
      if (upstream) usable.push({ ...t, id: `${t.provider}/${t.model}`, upstream });
      else if (!disabled.has(t.provider)) {
        throw new Error(`Invalid gateway config: model "${alias}" uses unknown provider "${t.provider}"`);
      }
    }
    if (usable.length > 0) models.set(alias, usable);
    else warnings.push(`Model "${alias}" is off: none of its providers are available`);
  }

  const visitors = parsed.data.visitors ?? null;
  for (const model of visitors?.models ?? []) {
    if (!(model in parsed.data.models)) throw new Error(`Invalid gateway config: visitors may use unknown model "${model}"`);
  }

  return { settings: parsed.data.settings, providers, models, visitors, warnings };
}
