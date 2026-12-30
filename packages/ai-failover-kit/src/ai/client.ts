import { sleep, toMs, type Duration } from '../duration.ts';
import { createBreaker, type Breaker, type BreakerOptions, type Slot, type TargetStatus } from '../failover/breaker.ts';
import { FailoverError } from '../failover/failover.ts';
import { tryInOrder, type Attempt } from '../failover/in-order.ts';
import { RateLimitError, type Limiter, type LimitResult } from '../limits/limiter.ts';
import { callProvider, type Fetch, type UpstreamReply } from './call.ts';
import { meter, relay, textOf } from './relay.ts';
import { addressOf, PRESETS, readUsage, type Json, type Kind, type Provider, type ProviderType, type Target } from './types.ts';
import { costNano, estimateInput, textTokens, type Usage } from './usage.ts';

export interface ProviderOptions {
  /** Not needed when the name is already one of the known types, such as `groq`. */
  type?: ProviderType;
  /** A provider whose key is undefined or empty is left out, so one setup works with whichever keys are there. */
  apiKey?: string | undefined;
  baseUrl?: string;
  headers?: Record<string, string>;
  /** Time for a full reply, or for the first piece of a streamed one. */
  timeout?: Duration;
  /** Longest silence in the middle of a stream. */
  idleTimeout?: Duration;
  maxParallel?: number;
}

export interface ModelTarget {
  /** Provider and model, such as `groq/llama-3.3-70b-versatile`. */
  target: string;
  /** US dollars per million tokens. Needed for `costUsd` and for budgets in dollars. */
  inputPrice?: number;
  outputPrice?: number;
  cachedInputPrice?: number;
  /** Extra fields that are only for this model. */
  params?: Json;
}

export interface AIOptions<P extends string = string, M extends string = string> {
  providers: Record<P, ProviderOptions>;
  /** Your own names for models, each with the targets to try, in order. */
  models: Record<M, (string | ModelTarget)[]>;
  /** Limits per `key`. Rules can count `requests`, `tokens` and `usd`. */
  limiter?: Limiter;
  breaker?: BreakerOptions | Breaker;
  /** Reply length that is assumed when a request sets none. */
  defaultMaxTokens?: number;
  fetch?: Fetch;
  onAttempt?: (attempt: Attempt<string>) => void;
  /** Told which providers and models are left out. Prints it by default. */
  onWarning?: (message: string) => void;
}

export interface CallOptions<P extends string = string> {
  /** Who is asking, for the limiter. */
  key?: string;
  /** The provider to start with. The others still step in. */
  first?: P;
  signal?: AbortSignal;
}

/** A chat request in the OpenAI format. */
export interface ChatRequest<M extends string = string> extends Json {
  model: M;
  messages: { role: string; content?: unknown; [field: string]: unknown }[];
}

interface About {
  provider: string;
  model: string;
  /** Every target that was tried, in order. */
  attempts: Attempt<string>[];
}

export interface ChatReply extends About {
  text: string;
  usage: Usage;
  costUsd: number;
  /** The whole reply in the OpenAI format, with tool calls and everything else. */
  raw: Json;
}

export interface ChatStream extends About, AsyncIterable<string> {
  /** The pieces in the OpenAI format. Read either these or the text, not both. */
  chunks: AsyncIterable<Json>;
  /** What it took. Null until the stream has ended. */
  readonly usage: Usage | null;
  readonly costUsd: number | null;
}

export interface EmbedReply extends About {
  embeddings: number[][];
  usage: Usage;
  costUsd: number;
  raw: Json;
}

export interface AI<P extends string = string, M extends string = string> {
  chat(request: ChatRequest<M>, options?: CallOptions<P>): Promise<ChatReply>;
  stream(request: ChatRequest<M>, options?: CallOptions<P>): Promise<ChatStream>;
  embed(request: { model: M; input: string | string[]; [field: string]: unknown }, options?: CallOptions<P>): Promise<EmbedReply>;
  /**
   * A `fetch` that answers the calls of the OpenAI SDK, so an app that already uses it needs one more line:
   * `new OpenAI({ apiKey: 'not used', fetch: ai.fetch() })`. Every address is answered from here, and nothing goes to OpenAI
   * unless it is one of your providers.
   */
  fetch(options?: Omit<CallOptions<P>, 'signal'>): (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** The models that can be used, with the state of their targets. */
  status(): Record<M, ({ target: string } & TargetStatus)[]>;
}

const NO_USAGE: Usage = { input: 0, output: 0, cached: 0, estimated: false };

interface Opened {
  target: Target;
  reply: UpstreamReply;
  attempts: Attempt<string>[];
  estimate: { input: number };
  stop: () => void;
  /** Settles the limits and frees the capacity. Runs once. */
  close(usage: Usage | null): Promise<void>;
  limit: LimitResult | null;
}

export function createAI<const P extends string, const M extends string>(options: AIOptions<P, M>): AI<P, M> {
  const { limiter, defaultMaxTokens = 4096 } = options;
  const warn = options.onWarning ?? ((message: string) => console.warn(`ai-failover-kit: ${message}`));
  const send: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const breaker = options.breaker && 'acquire' in options.breaker ? options.breaker : createBreaker(options.breaker);

  const providers = new Map<string, Provider>();
  const left = new Set<string>();
  for (const [name, p] of Object.entries<ProviderOptions>(options.providers)) {
    const type = p.type ?? (name in PRESETS ? (name as ProviderType) : 'custom');
    const base_url = addressOf(type, p.baseUrl);
    if (!base_url) throw new TypeError(`The provider "${name}" needs a baseUrl, or a type out of ${Object.keys(PRESETS).filter((t) => t !== 'custom').join(', ')}`);
    if (!p.apiKey && ('apiKey' in p || (type !== 'ollama' && type !== 'custom'))) {
      left.add(name);
      warn(`provider "${name}" is left out, because it has no API key`);
      continue;
    }
    providers.set(name, {
      name, type, base_url, api_key: p.apiKey, headers: p.headers ?? {}, max_concurrency: p.maxParallel,
      timeout_ms: toMs(p.timeout ?? '60s', 'timeout'), idle_timeout_ms: toMs(p.idleTimeout ?? '30s', 'idleTimeout'),
    });
  }

  const models = new Map<string, Target[]>();
  for (const [name, list] of Object.entries<(string | ModelTarget)[]>(options.models)) {
    const targets = list.flatMap((item): Target[] => {
      const t = typeof item === 'string' ? { target: item } : item;
      const cut = t.target.indexOf('/');
      const [provider, model] = [t.target.slice(0, cut), t.target.slice(cut + 1)];
      if (cut < 1 || !model) throw new TypeError(`The target ${JSON.stringify(t.target)} of model "${name}" has to look like "provider/model"`);
      const upstream = providers.get(provider);
      if (!upstream && !left.has(provider)) throw new TypeError(`Model "${name}" uses the provider "${provider}", which is not in the list`);
      return upstream
        ? [{ id: t.target, provider, model, upstream, params: t.params, input_price: t.inputPrice ?? 0, output_price: t.outputPrice ?? 0, cached_input_price: t.cachedInputPrice }]
        : [];
    });
    models.set(name, targets);
    if (targets.length === 0) warn(`model "${name}" cannot be used, because none of its providers has an API key`);
  }
  if (limiter?.rules.some((r) => r.unit === 'usd') && [...models.values()].flat().every((t) => t.input_price + t.output_price === 0)) {
    warn('a limit counts usd, but no model has a price, so it will never be reached');
  }

  function targetsOf(model: string, first?: string): Target[] {
    const targets = models.get(model);
    if (!targets) throw new FailoverError(`There is no model "${model}". There is: ${[...models.keys()].join(', ')}`, { status: 404, code: 'model_not_found', attempts: [] });
    if (targets.length === 0) throw new FailoverError(`None of the providers of model "${model}" has an API key`, { status: 503, code: 'no_provider', attempts: [] });
    if (first === undefined || left.has(first)) return targets;
    const chosen = targets.filter((t) => t.provider === first);
    if (chosen.length === 0) throw new FailoverError(`Model "${model}" has no provider "${first}"`, { status: 400, code: 'unknown_provider', attempts: [] });
    return [...chosen, ...targets.filter((t) => t.provider !== first)];
  }

  async function open(kind: Kind, body: Json, { key = 'everyone', first, signal }: CallOptions): Promise<Opened> {
    const targets = targetsOf(body.model, first);
    const maxTokens = body.max_completion_tokens ?? body.max_tokens ?? defaultMaxTokens;
    const input = estimateInput(body);
    const guess: Usage = { ...NO_USAGE, input, output: kind === 'chat' ? maxTokens * (body.n ?? 1) : 0 };

    let limit: LimitResult | null = null;
    if (limiter) {
      // Reserves the most this can take, so that parallel requests cannot go over a budget together
      limit = await limiter.check(key, { tokens: guess.input + guess.output, usd: Math.max(...targets.map((t) => costNano(t, guess))) / 1e9 });
      if (!limit.ok) throw new RateLimitError(limit);
    }
    const settle = async (tokens: number, usd: number) => {
      await limit?.settle({ tokens, usd });
      await limit?.release();
    };

    const own = new AbortController();
    const both = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
    try {
      if (limit && limit.delayMs > 0) await sleep(limit.delayMs, signal);
      const outcome = await tryInOrder<Target, UpstreamReply>(targets, {
        signal: both,
        acquire: (t): Slot | { skip: string } => breaker.acquire(t.id, { group: t.provider, max: t.upstream.max_concurrency }),
        run: (target) => callProvider(target, { kind, body, maxTokens, signal: both, fetch: send }),
        onAttempt: (a) => options.onAttempt?.({ ...a, target: a.target.id }),
      });
      const attempts = outcome.attempts.map((a) => ({ ...a, target: a.target.id }));
      if (!outcome.ok) {
        if (outcome.why === 'cancelled') throw both.reason;
        const last = outcome.error as { message?: string; status?: number } | null;
        if (outcome.why === 'stopped') throw new FailoverError(last?.message ?? 'The provider refused the request', { status: last?.status ?? 400, code: 'provider_rejected', attempts, cause: outcome.error });
        throw new FailoverError('No provider could answer this request', {
          status: 503, code: 'all_failed', attempts, cause: outcome.error, retryAfterMs: Math.max(1000, breaker.nextTryMs(targets.map((t) => t.id))),
        });
      }
      const { target, slot, value: reply } = outcome;
      let closed = false;
      return {
        target, reply, attempts, limit, estimate: { input }, stop: () => own.abort(),
        async close(usage) {
          if (closed) return;
          closed = true;
          slot.release();
          await settle(usage ? usage.input + usage.output : 0, usage ? costNano(target, usage) / 1e9 : 0);
        },
      };
    } catch (err) {
      await settle(0, 0); // nobody answered, so only the request itself counts
      throw err;
    }
  }

  async function whole(kind: Kind, request: Json, call: CallOptions) {
    const opened = await open(kind, { ...request, stream: undefined }, call);
    const { target, reply, attempts, estimate } = opened;
    const raw = (reply as Extract<UpstreamReply, { stream: false }>).body;
    const usage = readUsage(raw) ?? { ...NO_USAGE, input: estimate.input, output: kind === 'chat' ? textTokens(JSON.stringify(raw.choices ?? '')) : 0, estimated: true };
    await opened.close(usage);
    return { opened, about: { provider: target.provider, model: target.model, attempts, usage, costUsd: costNano(target, usage) / 1e9, raw } };
  }

  const chat = async (request: ChatRequest<M>, call: CallOptions<P> = {}): Promise<ChatReply> => {
    const { about } = await whole('chat', request, call);
    return { text: about.raw.choices?.[0]?.message?.content ?? '', ...about };
  };

  const embed: AI<P, M>['embed'] = async (request, call = {}) => {
    const { about } = await whole('embeddings', request, call);
    return { embeddings: (about.raw.data ?? []).map((d: Json) => d.embedding), ...about };
  };

  const stream = async (request: ChatRequest<M>, call: CallOptions<P> = {}): Promise<ChatStream> => {
    const opened = await open('chat', { ...request, stream: true }, call);
    const { target, attempts, estimate } = opened;
    const reply = opened.reply as Extract<UpstreamReply, { stream: true }>;
    let usage: Usage | null = null;
    // Somebody may give up without ever reading
    call.signal?.addEventListener('abort', () => void opened.close(usage), { once: true });
    async function* chunks(): AsyncGenerator<Json> {
      const seen = meter();
      let finished = false;
      try {
        seen.add(reply.first);
        yield reply.first;
        for await (const chunk of reply.rest) {
          seen.add(chunk);
          yield chunk;
        }
        finished = true;
      } finally {
        if (!finished) opened.stop(); // the reader left early
        const end = seen.read();
        usage = end.usage ?? { ...NO_USAGE, input: estimate.input, output: textTokens(end.text), estimated: true };
        await opened.close(usage);
      }
    }
    const once = chunks();
    return {
      provider: target.provider, model: target.model, attempts, chunks: once,
      get usage() { return usage; },
      get costUsd() { return usage && costNano(target, usage) / 1e9; },
      async *[Symbol.asyncIterator]() {
        for await (const chunk of once) {
          const text = textOf(chunk);
          if (text) yield text;
        }
      },
    };
  };

  const about = (o: Opened) => ({
    ...o.limit?.headers,
    'x-failover-provider': o.target.provider,
    'x-failover-model': o.target.model,
    'x-failover-attempts': tried(o.attempts),
  });
  const tried = (attempts: Attempt<string>[]) => attempts.map((a) => `${a.target}:${a.status ?? a.reason ?? a.result}`).join(', ');

  const answer = (call: Omit<CallOptions<P>, 'signal'> = {}) => async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const signal = init?.signal ?? request.signal;
    const fail = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
      Response.json({ error: { message, type: status === 429 ? 'rate_limit_error' : status < 500 ? 'invalid_request_error' : 'provider_error', code, param: null } }, { status, headers });
    if (request.method === 'GET' && path.endsWith('/models')) {
      return Response.json({ object: 'list', data: [...models].filter(([, t]) => t.length > 0).map(([id]) => ({ id, object: 'model', created: 0, owned_by: 'ai-failover-kit' })) });
    }
    const kind = path.endsWith('/chat/completions') ? 'chat' : path.endsWith('/embeddings') ? 'embeddings' : null;
    if (request.method !== 'POST' || !kind) return fail(404, 'not_found', `ai-failover-kit answers chat completions, embeddings and the list of models, not ${request.method} ${path}`);
    const body = (await request.json().catch(() => null)) as Json | null;
    if (!body || typeof body.model !== 'string' || (kind === 'chat' ? !Array.isArray(body.messages) : body.input === undefined)) {
      return fail(400, 'invalid_request', `The request needs a model and ${kind === 'chat' ? 'messages' : 'an input'}`);
    }
    try {
      if (!body.stream) {
        const { opened, about: a } = await whole(kind, body, { ...call, signal });
        return Response.json(a.raw, { headers: about(opened) });
      }
      const opened = await open(kind, body, { ...call, signal });
      const { first, rest } = opened.reply as Extract<UpstreamReply, { stream: true }>;
      const lines = relay(first, rest, {
        wantsUsage: Boolean(body.stream_options?.include_usage), stop: opened.stop,
        cut: () => ({ error: { message: 'The provider stopped in the middle of the reply', type: 'provider_error', code: 'stream_cut', param: null } }),
        onEnd: (end) => opened.close(end.usage ?? { ...NO_USAGE, input: opened.estimate.input, output: textTokens(end.text), estimated: true }),
      });
      return new Response(lines, { headers: { ...about(opened), 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
    } catch (err) {
      // The SDK would try again by itself, which only helps when there is something to wait for
      if (err instanceof RateLimitError) return fail(429, err.code, err.message, { ...err.headers, ...(err.retryAfterMs === null && { 'x-should-retry': 'false' }) });
      if (err instanceof FailoverError) {
        return fail(err.status, err.code, err.message, {
          ...(err.attempts.length > 0 && { 'x-failover-attempts': tried(err.attempts) }),
          ...(err.retryAfterMs !== undefined && { 'retry-after': String(Math.ceil(err.retryAfterMs / 1000)) }),
        });
      }
      throw err;
    }
  };

  return {
    chat, stream, embed, fetch: answer,
    status: () => Object.fromEntries([...models].map(([name, targets]) => [name, targets.map((t) => ({ target: t.id, ...breaker.status(t.id, t.provider) }))])) as ReturnType<AI<P, M>['status']>,
  };
}
