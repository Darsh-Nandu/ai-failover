import { context, SpanKind, SpanStatusCode, type Context, type Span } from '@opentelemetry/api';
import { callProvider, type Call, type UpstreamReply } from '#kit/ai/call';
import type { Slot } from '#kit/failover/breaker';
import { UnsupportedError, UpstreamError } from '#kit/failover/errors';
import { judge, tryInOrder } from '#kit/failover/in-order';
import type { Target } from './config.ts';
import { GatewayError, badRequest, type AttemptSummary } from './errors.ts';
import type { Health } from './health.ts';
import { failOnPurpose, type Outages } from './outages.ts';
import { tracer, type Metrics } from './telemetry.ts';

export interface Answer {
  target: Target;
  reply: UpstreamReply;
  attempts: AttemptSummary[];
  /** Must be released when the reply has ended, so the provider's capacity is freed. */
  slot: Slot;
  /** Covers the whole provider call. Must be ended when the reply has ended. */
  span: Span;
}

/** A failure that also says which providers were tried. */
export class FailoverError extends Error {
  readonly cause: GatewayError;
  readonly attempts: AttemptSummary[];
  constructor(cause: GatewayError, attempts: AttemptSummary[]) {
    super(cause.message);
    this.cause = cause;
    this.attempts = attempts;
  }
}

export interface FailoverDeps {
  health: Health;
  metrics: Metrics;
  now: () => number;
}

/** Names the OpenTelemetry GenAI conventions use where they differ from ours. */
const PROVIDER_NAMES: Record<string, string> = { gemini: 'gcp.gemini' };

/**
 * Tries the targets in order until one answers, and adds traces and metrics to what the kit does.
 * Providers listed in `outages` only pretend to be asked.
 */
export async function askInOrder(
  targets: Target[],
  call: Call,
  deps: FailoverDeps,
  parent: Context = context.active(),
  practice: { scope: string; outages: Outages } = { scope: '', outages: {} },
): Promise<Answer> {
  const { health, metrics, now } = deps;
  const attempts: AttemptSummary[] = [];
  const outageOf = (target: Target) => practice.outages[target.provider];
  const scopeOf = (target: Target) => (outageOf(target) ? practice.scope : '');

  const outcome = await tryInOrder<Target, { reply: UpstreamReply; span: Span }>(targets, {
    signal: call.signal,
    now,
    acquire: (target) => health.acquire(target, scopeOf(target)),
    async run(target, number) {
      const outage = outageOf(target);
      const span = tracer.startSpan(
        `${call.kind} ${target.model}`,
        {
          kind: SpanKind.CLIENT,
          attributes: {
            'gen_ai.operation.name': call.kind,
            'gen_ai.provider.name': PROVIDER_NAMES[target.upstream.type] ?? target.upstream.type,
            'gen_ai.request.model': target.model,
            'gen_ai.request.stream': Boolean(call.body.stream),
            'server.address': new URL(target.upstream.base_url).hostname,
            'gateway.provider': target.provider,
            'gateway.attempt': number,
            'gateway.practice': Boolean(outage),
          },
        },
        parent,
      );
      try {
        return { reply: await (outage ? failOnPurpose(outage, call.signal) : callProvider(target, call)), span };
      } catch (err) {
        if (call.signal.aborted) span.setAttribute('error.type', 'cancelled');
        else if (err instanceof UpstreamError) {
          span.setAttribute('error.type', err.status ? String(err.status) : err.reason);
          span.setStatus({ code: SpanStatusCode.ERROR, message: err.reason });
        }
        span.end();
        throw err;
      }
    },
    // Anything a provider did not cause is a mistake in the gateway, and trying again would hide it
    judge: (err) => (err instanceof UpstreamError || err instanceof UnsupportedError ? judge(err) : { then: 'stop', reason: 'internal' }),
    onAttempt({ target, ...attempt }) {
      const about = { provider: target.provider, model: target.model };
      const outage = outageOf(target);
      attempts.push({ ...about, ...(outage && { practice: true as const }), ...attempt });
      // Metrics are about the providers, so practice does not count
      if (!outage && attempt.reason !== 'cancelled') metrics.attempts.add(1, { ...about, result: attempt.reason ?? attempt.result });
    },
  });

  if (outcome.ok) {
    const { target, slot, value: { reply, span } } = outcome;
    attempts.at(-1)!.status = reply.status;
    const first = attempts[0]!;
    if (attempts.length > 1 && !first.practice) metrics.failovers.add(1, { from: first.provider, to: target.provider, reason: first.reason ?? '' });
    return { target, reply, attempts, slot, span };
  }

  if (outcome.why === 'cancelled') throw new FailoverError(new GatewayError(499, 'cancelled', 'client_closed', 'The caller closed the connection.'), attempts);
  if (outcome.why === 'stopped') {
    if (!(outcome.error instanceof UpstreamError)) throw outcome.error;
    // The request itself is at fault, so every provider would refuse it
    throw new FailoverError(new GatewayError(outcome.error.status ?? 400, 'invalid_request_error', 'provider_rejected', outcome.error.message), attempts);
  }
  if (outcome.error instanceof UnsupportedError && attempts.every((a) => a.reason === 'unsupported')) {
    throw new FailoverError(badRequest(outcome.error.message, 'unsupported'), attempts);
  }
  const wait = Math.max(1, Math.ceil(health.nextTryMs(targets.map((target) => ({ target, scope: scopeOf(target) }))) / 1000));
  throw new FailoverError(
    new GatewayError(503, 'provider_error', 'all_providers_failed', 'No provider could answer this request.', {
      headers: { 'retry-after': String(wait) },
      attempts,
    }),
    attempts,
  );
}
