import type { Target } from '../config.ts';
import { UpstreamError } from '../errors.ts';
import { anthropicAdapter } from './anthropic.ts';
import { openaiAdapter } from './openai.ts';
import { readSse, TimeoutError } from './sse.ts';
import type { Adapter, Json, Kind } from './types.ts';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type UpstreamReply =
  | { stream: false; status: number; body: Json }
  | { stream: true; status: number; first: Json; rest: AsyncGenerator<Json> };

export interface Call {
  kind: Kind;
  body: Json;
  maxTokens: number;
  signal: AbortSignal;
  fetch: Fetch;
}

const adapterFor = (target: Target): Adapter =>
  target.upstream.type === 'anthropic' ? anthropicAdapter : openaiAdapter;

/**
 * Sends one request to one provider. A streamed reply counts as answered only after its first chunk,
 * so a provider that accepts a request and then fails can still be replaced.
 */
export async function callProvider(target: Target, call: Call): Promise<UpstreamReply> {
  const adapter = adapterFor(target);
  const { timeout_ms, idle_timeout_ms } = target.upstream;
  const request = adapter.request(call.kind, call.body, target, call.maxTokens);

  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new TimeoutError(`No reply within ${timeout_ms} ms`)), timeout_ms);
  try {
    const response = await call.fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify({ ...request.body, ...target.params }),
      signal: AbortSignal.any([call.signal, timeout.signal]),
      redirect: 'error', // a redirect could carry the API key to another host
    });
    if (!response.ok) throw await httpError(response);

    if (!call.body.stream) {
      return { stream: false, status: response.status, body: adapter.reply(call.kind, await response.json()) };
    }
    if (!response.body) throw new UpstreamError('Empty reply', { reason: 'empty_reply', retryable: true });
    const chunks = guard(adapter.chunks(readSse(response.body, idle_timeout_ms)));
    const first = await chunks.next();
    if (first.done) throw new UpstreamError('Empty reply', { reason: 'empty_reply', retryable: true });
    return { stream: true, status: response.status, first: first.value, rest: chunks };
  } catch (err) {
    throw toUpstreamError(err);
  } finally {
    clearTimeout(timer);
  }
}

async function* guard(chunks: AsyncGenerator<Json>): AsyncGenerator<Json> {
  try {
    yield* chunks;
  } catch (err) {
    throw toUpstreamError(err);
  }
}

/** Anything that is not already explained becomes a retryable network or format error. */
function toUpstreamError(err: unknown): unknown {
  if (err instanceof UpstreamError) return err;
  if (err instanceof TimeoutError) return new UpstreamError(err.message, { reason: 'timeout', retryable: true });
  if (err instanceof SyntaxError) return new UpstreamError('The reply was not valid JSON', { reason: 'bad_reply', retryable: true });
  if (err instanceof TypeError) return new UpstreamError('Could not reach the provider', { reason: 'unreachable', retryable: true });
  return err;
}

const REASONS: Record<number, string> = {
  401: 'provider_auth',
  403: 'provider_auth',
  404: 'model_not_found',
  408: 'timeout',
  429: 'rate_limited',
  529: 'overloaded',
};

async function httpError(response: Response): Promise<UpstreamError> {
  const text = await response.text().catch(() => '');
  let message = `The provider answered with ${response.status}`;
  try {
    const parsed = JSON.parse(text);
    const error = (Array.isArray(parsed) ? parsed[0] : parsed).error;
    message = (typeof error === 'string' ? error : error?.message) ?? message;
  } catch {
    // not JSON, keep the general message
  }
  const { status } = response;
  return new UpstreamError(message, {
    status,
    reason: REASONS[status] ?? (status >= 500 ? 'server_error' : 'invalid_request'),
    // 401, 403 and 404 are about the gateway's own key or model name, so the caller cannot fix them
    retryable: status in REASONS || status >= 500,
    retryAfterMs: retryAfter(response.headers.get('retry-after')),
  });
}

function retryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const ms = Number.isNaN(Number(value)) ? Date.parse(value) - Date.now() : Number(value) * 1000;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}
