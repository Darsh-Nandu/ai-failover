import type { AttemptSummary } from '../../src/errors.ts';
import type { Outage, Outages } from '../../src/outages.ts';

export type { Outage, Outages };
export type Attempt = AttemptSummary;

/** Has the shape of fetch. In the browser demo it goes straight to a gateway in the same page. */
export type Call = (path: string, init?: RequestInit) => Promise<Response>;

export interface Target {
  provider: string;
  label: string | null;
  type: string;
  model: string;
  input_price: number;
  output_price: number;
  state: 'ready' | 'resting' | 'testing';
  rest_ms: number;
  last_error: string | null;
  in_flight: number;
  max_concurrency: number | null;
  outage: Outage | null;
}
export interface Model {
  name: string;
  targets: Target[];
}

export interface Info {
  visitors: null | {
    hours: number;
    requests_per_day: number;
    max_tokens: number;
    budget_usd: number;
    rpm: number;
    tpm: number;
    models: Model[];
  };
}

export type Period = 'day' | 'week' | 'month';
/** How requests and tokens per minute are counted. */
export type RateType = 'sliding-window' | 'fixed-window' | 'sliding-log' | 'token-bucket' | 'gcra';
export interface Team {
  id: string;
  name: string;
  budget_usd: number | null;
  budget_period: Period;
  rpm: number | null;
  tpm: number | null;
  rate_type: RateType;
  allowed_models: string[] | null;
  disabled: boolean;
  outages: Outages;
  created_at: string;
  spent_usd: number;
  reserved_usd: number;
  active_keys: number;
}
export interface Workspace {
  team: Team;
  visitor: null | { expires_at: string; requests_left: number; requests_per_day: number };
}
export interface TeamList {
  teams: Team[];
  visitors: null | { today: number; requests_today: number; requests_per_day: number };
}
export interface Key {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export type Outcome = 'ok' | 'failed' | 'blocked' | 'cancelled';
export interface Row {
  id: string;
  created_at: string;
  team: string;
  kind: string;
  model: string;
  provider: string | null;
  upstream_model: string | null;
  outcome: Outcome;
  status: number;
  reason: string | null;
  stream: boolean;
  attempts: Attempt[];
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  duration_ms: number;
  first_token_ms: number | null;
  trace_id: string | null;
}

export interface Stats {
  from: string;
  bucket_seconds: number;
  buckets: { at: string; provider: string | null; outcome: Outcome; switched: boolean; requests: number; tokens: number; cost_usd: number }[];
  median_ms: number | null;
  slow_ms: number | null;
  first_token_ms: number | null;
  providers: { provider: string; asked: number; failed: number; median_ms: number | null }[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly attempts: Attempt[];
  constructor(status: number, code: string, message: string, attempts: Attempt[] = []) {
    super(message);
    this.status = status;
    this.code = code;
    this.attempts = attempts;
  }
}

async function failure(res: Response): Promise<ApiError> {
  const error = await res.json().then((b) => b.error, () => null);
  return new ApiError(res.status, error?.code ?? 'unknown', error?.message ?? `The gateway answered with ${res.status}.`, error?.attempts);
}

async function send(call: Call, path: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await call(path, init);
  } catch {
    throw new ApiError(0, 'offline', 'The gateway cannot be reached. Check your connection and try again.');
  }
  if (!res.ok) throw await failure(res);
  return res;
}

export const getInfo = async (call: Call): Promise<Info> => (await send(call, '/info')).json();
export const openWorkspace = async (call: Call): Promise<Workspace & { key: string }> => (await send(call, '/visitors', { method: 'POST' })).json();

/** The owner sees every team, a gateway key only its own. Both use the same paths under another root. */
export function connect(call: Call, key: string, role: 'owner' | 'team') {
  const root = role === 'owner' ? '/admin' : '/team';
  const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await send(call, root + path, {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.status === 204 ? (null as T) : res.json();
  };
  const query = (values: Record<string, string | number | undefined>) => {
    const set = Object.entries(values).filter((e): e is [string, string | number] => e[1] !== undefined && e[1] !== '');
    return set.length > 0 ? `?${new URLSearchParams(set.map(([k, v]) => [k, String(v)]))}` : '';
  };
  return {
    role, key, call, request,
    workspace: () => request<Workspace>('GET', ''),
    teams: () => request<TeamList>('GET', '/teams'),
    models: (team?: string) => request<{ models: Model[]; warnings: string[] }>('GET', `/models${query({ team: role === 'owner' ? team : undefined })}`),
    requests: (q: { team?: string; outcome?: string; before?: string; limit?: number } = {}) => request<{ requests: Row[] }>('GET', `/requests${query(q)}`),
    stats: (hours: number) => request<Stats>('GET', `/stats${query({ hours })}`),
  };
}
export type Client = ReturnType<typeof connect>;

/** One provider on the way to an answer, as told by the reply's headers. */
export interface Step {
  provider: string;
  result: 'ok' | 'failed' | 'skipped';
  why: string;
}

const SKIPS = ['circuit_open', 'at_capacity', 'unsupported'];

export function readSteps(header: string | null): Step[] {
  return (header ?? '').split(', ').filter(Boolean).map((part) => {
    const at = part.lastIndexOf(':');
    const why = part.slice(at + 1);
    return { provider: part.slice(0, at), why, result: why.startsWith('2') ? 'ok' : SKIPS.includes(why) ? 'skipped' : 'failed' };
  });
}

/** Sends one question. `onRoute` runs as soon as it is known who answers, `onText` with all text so far. */
export async function ask(
  call: Call, key: string, model: string, question: string,
  on: { route(steps: Step[], id: string): void; text(text: string): void },
  first: string | null = null,
): Promise<string> {
  const res = await send(call, '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(first && { 'x-gateway-first': first }) },
    body: JSON.stringify({
      model, stream: true, max_tokens: 400,
      messages: [
        { role: 'system', content: 'Answer in two or three short sentences of plain text, without Markdown.' },
        { role: 'user', content: question },
      ],
    }),
  });
  const id = res.headers.get('x-request-id') ?? '';
  on.route(readSteps(res.headers.get('x-gateway-attempts')), id);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += value;
    const events = buffer.split('\n\n');
    buffer = events.pop()!;
    for (const event of events) {
      const data = event.replace(/^data: /, '');
      if (data === '[DONE]') continue;
      const chunk = JSON.parse(data);
      if (chunk.error) throw new ApiError(502, chunk.error.code, chunk.error.message);
      const piece = chunk.choices?.[0]?.delta?.content;
      if (piece) on.text((text += piece));
    }
  }
  if (!text) throw new ApiError(502, 'empty_reply', 'The model finished without writing anything. Ask again.');
  return id;
}
