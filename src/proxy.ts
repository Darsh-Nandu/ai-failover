import { context, propagation, SpanKind, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import { z } from 'zod';
import type { Auth } from './auth.ts';
import type { Config, Target } from './config.ts';
import { GatewayError, badRequest, type AttemptSummary } from './errors.ts';
import { askInOrder, FailoverError, type Answer, type FailoverDeps } from './failover.ts';
import type { Admission, FinishedRequest, Limits } from './limits.ts';
import { costNano, estimateInput, nanoToUsd, textTokens, type Usage } from './money.ts';
import { createThrottle } from './network.ts';
import type { Fetch } from './providers/call.ts';
import { readUsage, type Json, type Kind } from './providers/types.ts';
import type { Team } from './store.ts';
import { tracer } from './telemetry.ts';

const limit = z.number().int().positive().nullish();

const schemas = {
  chat: z.looseObject({
    model: z.string(),
    messages: z.array(z.looseObject({ role: z.string() })).min(1),
    stream: z.boolean().nullish(),
    max_tokens: limit,
    max_completion_tokens: limit,
    n: limit,
  }),
  embeddings: z.looseObject({
    model: z.string(),
    input: z.union([z.string(), z.array(z.any()).min(1)]),
  }),
} satisfies Record<Kind, z.ZodType>;

export interface ProxyDeps extends FailoverDeps {
  config: Config;
  auth: Auth;
  limits: Limits;
  fetch: Fetch;
  log: (message: string, error: unknown) => void;
  onRequest?: (line: RequestLine) => void;
}

/** One finished request, for the server log. It holds no address and no text. */
export interface RequestLine {
  id: string;
  team: string;
  model: string;
  outcome: FinishedRequest['outcome'];
  status: number;
  reason: string | null;
  provider: string | null;
  tried: string[];
  tokens: number;
  cost_usd: number;
  ms: number;
}

/** Visitors share one name in metrics and logs, because each new label costs memory for ever. */
const labelOf = (team: Team) => (team.visitor === null ? team.name : 'visitors');

/** Refused requests of one visitor that are logged per hour. More would only fill the disk. */
const BLOCKED_LOGGED = 100;

const NO_USAGE: Usage = { input: 0, output: 0, cached: 0, estimated: false };

export function createProxy(deps: ProxyDeps) {
  const { config, auth, limits, metrics, now } = deps;
  const { visitors } = config;
  const blocked = createThrottle(BLOCKED_LOGGED, 3_600_000, now);
  const running = new Map<string, number>();
  let total = 0;

  /** Takes a place for one request. A full gateway says so at once instead of running out of memory. */
  function enter(team: Team): () => void {
    const mine = running.get(team.id) ?? 0;
    const tooMany = team.visitor !== null && mine >= (visitors?.max_parallel ?? 0);
    if (tooMany || total >= config.settings.max_parallel) {
      throw new GatewayError(tooMany ? 429 : 503, tooMany ? 'rate_limit_error' : 'provider_error', tooMany ? 'too_many_at_once' : 'gateway_busy',
        tooMany ? `A visitor can run ${visitors?.max_parallel} requests at the same time.` : 'The gateway is busy. Try again in a second.',
        { headers: { 'retry-after': '1' } });
    }
    total += 1;
    running.set(team.id, mine + 1);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      total -= 1;
      const rest = (running.get(team.id) ?? 1) - 1;
      if (rest > 0) running.set(team.id, rest);
      else running.delete(team.id);
    };
  }

  const mayUse = (team: Team, model: string) => !team.allowedModels || team.allowedModels.includes(model);

  function targetsFor(team: Team, model: string): Target[] {
    const targets = config.models.get(model);
    if (!targets || !mayUse(team, model)) {
      throw new GatewayError(404, 'invalid_request_error', 'model_not_found', `Model "${model}" does not exist or team "${team.name}" may not use it.`);
    }
    return targets;
  }

  /** Puts the provider that the caller asked for in front. The others keep their order and still step in. */
  function startWith(first: string | null, targets: Target[], model: string): Target[] {
    if (first === null) return targets;
    const chosen = targets.filter((t) => t.provider === first);
    if (chosen.length === 0) {
      throw badRequest(`Model "${model}" has no provider "${first}". It has: ${[...new Set(targets.map((t) => t.provider))].join(', ')}.`, 'unknown_provider');
    }
    return [...chosen, ...targets.filter((t) => t.provider !== first)];
  }

  /** The most this request can cost, whichever provider ends up answering. */
  function estimate(kind: Kind, body: Json, targets: Target[]) {
    const input = estimateInput(body);
    const maxTokens = body.max_completion_tokens ?? body.max_tokens ?? config.settings.default_max_tokens;
    const output = kind === 'chat' ? maxTokens * (body.n ?? 1) : 0;
    const usage = { ...NO_USAGE, input, output };
    return { input, maxTokens, tokens: input + output, costNano: Math.max(...targets.map((t) => costNano(t, usage))) };
  }

  async function handle(kind: Kind, request: Request): Promise<Response> {
    const id = crypto.randomUUID();
    const parent = propagation.extract(context.active(), Object.fromEntries(request.headers));
    const span = tracer.startSpan(`POST /v1/${kind === 'chat' ? 'chat/completions' : 'embeddings'}`, { kind: SpanKind.SERVER }, parent);
    let streaming = false;
    let leave = () => {};
    try {
      const found = await auth(request);
      leave = enter(found.team);
      const response = await run(kind, request, span, { id, leave, ...found });
      streaming = response.headers.get('content-type') === 'text/event-stream';
      return response;
    } catch (err) {
      const known = err instanceof GatewayError;
      span.setAttribute('error.type', known ? err.code : 'internal');
      if (!known || err.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      if (known) err.headers['x-request-id'] = id;
      throw err;
    } finally {
      if (!streaming) {
        leave();
        span.end(); // a streamed reply does both itself
      }
    }
  }

  async function run(
    kind: Kind, request: Request, span: Span,
    { id, leave, team, keyId }: { id: string; leave: () => void; team: Team; keyId: string },
  ): Promise<Response> {
    const startedAt = now();
    span.setAttribute('gateway.team', labelOf(team));

    const parsed = schemas[kind].safeParse(await request.json().catch(() => null));
    if (!parsed.success) throw badRequest(`Invalid request: ${z.prettifyError(parsed.error)}`);
    const body: Json = team.visitor === null || kind !== 'chat' ? parsed.data : forVisitor(parsed.data);
    const targets = startWith(request.headers.get('x-gateway-first'), targetsFor(team, body.model), body.model);
    span.setAttribute('gateway.model', body.model);

    const guess = estimate(kind, body, targets);
    const traceId = trace.isSpanContextValid(span.spanContext()) ? span.spanContext().traceId : null;
    const record = (
      outcome: FinishedRequest['outcome'], status: number, reason: string | null,
      more: { attempts?: AttemptSummary[]; target?: Target; usage?: Usage; firstTokenMs?: number | null } = {},
    ): FinishedRequest => {
      const usage = more.usage ?? NO_USAGE;
      return {
        keyId, startedAt, kind, model: body.model, traceId, outcome, status, reason,
        stream: Boolean(body.stream),
        provider: more.target?.provider ?? null,
        upstreamModel: more.target?.model ?? null,
        attempts: more.attempts ?? [],
        inputTokens: usage.input,
        outputTokens: usage.output,
        costNano: more.target ? costNano(more.target, usage) : 0,
        durationMs: now() - startedAt,
        firstTokenMs: more.firstTokenMs ?? null,
      };
    };

    let admission: Admission;
    try {
      admission = await limits.admit(team.id, id, guess);
    } catch (err) {
      if (err instanceof GatewayError) {
        const done = record('blocked', err.status, err.code);
        measure(team, id, done);
        if (team.visitor !== null) blocked.add(team.visitor);
        if (team.visitor === null || blocked.blockedMs(team.visitor) === 0) await limits.logBlocked(team.id, id, done);
      }
      throw err;
    }

    const finish = async (done: FinishedRequest, call?: Span) => {
      measure(team, id, done);
      span.setAttributes({ 'gateway.outcome': done.outcome, 'gateway.cost_usd': nanoToUsd(done.costNano) });
      call?.setAttributes({ 'gen_ai.usage.input_tokens': done.inputTokens, 'gen_ai.usage.output_tokens': done.outputTokens });
      if (done.outcome !== 'ok') call?.setAttribute('error.type', done.reason ?? done.outcome);
      call?.end();
      // The provider has answered by now, so a database problem must not cost the caller the reply
      await limits.settle(admission, done).catch((err) => deps.log('Could not save a finished request', err));
    };

    const aborter = new AbortController();
    const signal = AbortSignal.any([request.signal, aborter.signal]);
    let answer: Answer;
    try {
      answer = await askInOrder(
        targets, { kind, body, maxTokens: guess.maxTokens, signal, fetch: deps.fetch }, deps, trace.setSpan(context.active(), span),
        { scope: team.id, outages: team.outages },
      );
    } catch (err) {
      const attempts = err instanceof FailoverError ? err.attempts : [];
      const cause = err instanceof FailoverError ? err.cause : new GatewayError(500, 'api_error', 'internal', 'Something went wrong in the gateway.');
      await finish(record(cause.status === 499 ? 'cancelled' : 'failed', cause.status, cause.code, { attempts }));
      throw err instanceof FailoverError ? cause : err;
    }

    const { target, reply, attempts, slot, span: call } = answer;
    const headers = {
      ...admission.headers,
      'x-request-id': id,
      'x-gateway-provider': target.provider,
      'x-gateway-model': target.model,
      'x-gateway-attempts': attempts.map((a) => `${a.provider}:${a.status ?? a.reason}`).join(', '),
    };

    if (!reply.stream) {
      slot.release();
      const usage = readUsage(reply.body) ?? {
        ...NO_USAGE,
        input: guess.input,
        output: kind === 'chat' ? textTokens(JSON.stringify(reply.body.choices ?? '')) : 0,
        estimated: true,
      };
      await finish(record('ok', 200, null, { attempts, target, usage }), call);
      return Response.json(reply.body, { headers });
    }

    const firstTokenMs = now() - startedAt;
    const stream = relay(reply.first, reply.rest, {
      wantsUsage: Boolean(body.stream_options?.include_usage),
      stop: () => aborter.abort(),
      onEnd: async (end) => {
        slot.release();
        const usage = end.usage ?? { ...NO_USAGE, input: guess.input, output: textTokens(end.text), estimated: true };
        if (end.outcome === 'failed') metrics.attempts.add(1, { provider: target.provider, model: target.model, result: 'stream_cut' });
        await finish(record(end.outcome, 200, end.outcome === 'ok' ? null : end.reason, { attempts, target, usage, firstTokenMs }), call);
        leave();
        span.end();
      },
    });
    return new Response(stream, {
      headers: { ...headers, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' },
    });
  }

  /** Keeps the replies of visitors short, whatever they ask for. */
  function forVisitor(body: Json): Json {
    const wanted = body.max_completion_tokens ?? body.max_tokens ?? Infinity;
    const { max_completion_tokens: _, n: __, ...rest } = body;
    return { ...rest, max_tokens: Math.min(wanted, visitors?.max_tokens ?? 1) };
  }

  function measure(team: Team, id: string, done: FinishedRequest) {
    deps.onRequest?.({
      id, team: labelOf(team), model: done.model, outcome: done.outcome, status: done.status, reason: done.reason, provider: done.provider,
      tried: done.attempts.map((a) => `${a.provider}:${a.practice ? 'practice_' : ''}${a.status ?? a.reason}`),
      tokens: done.inputTokens + done.outputTokens, cost_usd: nanoToUsd(done.costNano), ms: Math.round(done.durationMs),
    });
    const about = { team: labelOf(team), model: done.model };
    metrics.requests.add(1, { ...about, outcome: done.outcome, reason: done.reason ?? '' });
    if (done.outcome === 'blocked') return;
    const served = { ...about, provider: done.provider ?? 'none' };
    metrics.duration.record(done.durationMs / 1000, { ...served, outcome: done.outcome });
    if (done.firstTokenMs !== null) metrics.firstToken.record(done.firstTokenMs / 1000, served);
    if (!done.provider) return;
    metrics.tokens.add(done.inputTokens, { ...served, direction: 'input' });
    metrics.tokens.add(done.outputTokens, { ...served, direction: 'output' });
    metrics.cost.add(nanoToUsd(done.costNano), served);
  }

  async function listModels(request: Request): Promise<Response> {
    const { team } = await auth(request);
    const data = [...config.models.keys()]
      .filter((model) => mayUse(team, model))
      .map((id) => ({ id, object: 'model', created: 0, owned_by: 'ai-failover' }));
    return Response.json({ object: 'list', data });
  }

  return { handle, listModels };
}

interface StreamEnd {
  outcome: 'ok' | 'failed' | 'cancelled';
  reason: string | null;
  usage: Usage | null;
  text: string;
}

/** Passes chunks to the caller and notes usage on the way. `onEnd` runs exactly once. */
function relay(
  first: Json,
  rest: AsyncGenerator<Json>,
  opts: { wantsUsage: boolean; stop: () => void; onEnd: (end: StreamEnd) => Promise<void> },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let usage: Usage | null = null;
  let text = '';
  let ended = false;
  const end = async (outcome: StreamEnd['outcome'], reason: string | null) => {
    if (ended) return;
    ended = true;
    await opts.onEnd({ outcome, reason, usage, text });
  };

  /** Returns the line to send, or null for a usage chunk the caller did not ask for. */
  const take = (chunk: Json): Uint8Array | null => {
    usage = readUsage(chunk) ?? usage;
    for (const { delta } of chunk.choices ?? []) {
      text += delta?.content ?? '';
      text += delta?.reasoning ?? delta?.reasoning_content ?? '';
      for (const t of delta?.tool_calls ?? []) text += t.function?.arguments ?? '';
    }
    if (chunk.choices?.length === 0 && chunk.usage && !opts.wantsUsage) return null;
    return encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  let pending: Json | null = first;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          let chunk = pending;
          pending = null;
          if (!chunk) {
            const next = await rest.next();
            if (next.done) {
              await end('ok', null);
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
              return;
            }
            chunk = next.value;
          }
          const line = take(chunk);
          if (line) return controller.enqueue(line);
        }
      } catch {
        if (ended) return; // the caller left
        // Part of the reply is already with the caller, so it is too late to switch provider
        await end('failed', 'stream_cut');
        const error = new GatewayError(502, 'provider_error', 'stream_cut', 'The provider stopped in the middle of the reply.');
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(error)}\n\n`));
        controller.close();
      }
    },
    async cancel() {
      opts.stop();
      await end('cancelled', 'client_closed');
    },
  });
}
