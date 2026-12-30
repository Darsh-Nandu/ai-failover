import { context, SpanKind, SpanStatusCode, type Context, type Span } from '@opentelemetry/api';
import type { Target } from './config.ts';
import { GatewayError, UnsupportedError, UpstreamError, badRequest, type AttemptSummary } from './errors.ts';
import type { Health, Slot } from './health.ts';
import { failOnPurpose, type Outages } from './outages.ts';
import { callProvider, type Call, type UpstreamReply } from './providers/call.ts';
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

/** Tries the targets in order until one answers. Providers listed in `outages` only pretend to be asked. */
export async function askInOrder(
  targets: Target[],
  call: Call,
  deps: FailoverDeps,
  parent: Context = context.active(),
  practice: { scope: string; outages: Outages } = { scope: '', outages: {} },
): Promise<Answer> {
  const { health, metrics, now } = deps;
  const attempts: AttemptSummary[] = [];
  let unsupported: string | null = null;

  for (const target of targets) {
    const about = { provider: target.provider, model: target.model };
    const outage = practice.outages[target.provider];
    const mark = outage ? { practice: true as const } : {};
    // Metrics are about the providers, so practice does not count
    const count = (result: string) => outage || metrics.attempts.add(1, { ...about, result });
    const slot = health.acquire(target, outage && practice.scope);
    if ('skip' in slot) {
      attempts.push({ ...about, ...mark, result: 'skipped', reason: slot.skip, ms: 0 });
      count(slot.skip);
      continue;
    }

    const started = now();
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
          'gateway.attempt': attempts.length + 1,
          'gateway.practice': Boolean(outage),
        },
      },
      parent,
    );

    let handedOver = false;
    try {
      const reply = await (outage ? failOnPurpose(outage, call.signal) : callProvider(target, call));
      slot.succeeded();
      attempts.push({ ...about, result: 'ok', status: reply.status, ms: now() - started });
      count('ok');
      const tried = attempts.length;
      if (tried > 1 && !attempts[0]!.practice) metrics.failovers.add(1, { from: targets[0]!.provider, to: target.provider, reason: attempts[0]!.reason ?? '' });
      handedOver = true;
      return { target, reply, attempts, slot, span };
    } catch (err) {
      slot.release();
      const ms = now() - started;
      if (call.signal.aborted) {
        span.setAttribute('error.type', 'cancelled');
        attempts.push({ ...about, ...mark, result: 'failed', reason: 'cancelled', ms });
        throw new FailoverError(new GatewayError(499, 'cancelled', 'client_closed', 'The caller closed the connection.'), attempts);
      }
      if (err instanceof UnsupportedError) {
        unsupported = err.message;
        attempts.push({ ...about, result: 'skipped', reason: 'unsupported', ms });
        count('unsupported');
        continue;
      }
      if (!(err instanceof UpstreamError)) throw err;

      span.setAttribute('error.type', err.status ? String(err.status) : err.reason);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.reason });
      attempts.push({ ...about, ...mark, result: 'failed', status: err.status, reason: err.reason, ms });
      count(err.reason);
      if (!err.retryable) {
        // The request itself is at fault, so every provider would refuse it
        throw new FailoverError(new GatewayError(err.status ?? 400, 'invalid_request_error', 'provider_rejected', err.message), attempts);
      }
      slot.failed(err);
    } finally {
      if (!handedOver) span.end();
    }
  }

  if (unsupported && attempts.every((a) => a.reason === 'unsupported')) {
    throw new FailoverError(badRequest(unsupported, 'unsupported'), attempts);
  }
  const scoped = targets.map((target) => ({ target, scope: practice.outages[target.provider] && practice.scope }));
  const wait = Math.max(1, Math.ceil(health.nextTryMs(scoped) / 1000));
  throw new FailoverError(
    new GatewayError(503, 'provider_error', 'all_providers_failed', 'No provider could answer this request.', {
      headers: { 'retry-after': String(wait) },
      attempts,
    }),
    attempts,
  );
}
