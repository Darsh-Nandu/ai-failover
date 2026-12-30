import { UpstreamError } from '../failover/errors.ts';
import { jsonHeaders, type Adapter, type Json } from './types.ts';

/** OpenAI's newer models only know `max_completion_tokens`, while Ollama goes by `max_tokens`. */
function withTokenLimit(body: Json, type: string): Json {
  const { max_tokens, max_completion_tokens, ...rest } = body;
  const limit = max_completion_tokens ?? max_tokens;
  if (limit == null) return rest;
  if (type === 'openai') return { ...rest, max_completion_tokens: limit };
  if (type === 'ollama') return { ...rest, max_tokens: limit };
  return body;
}

/** For OpenAI and every server that speaks the same API, including Ollama and custom endpoints. */
export const openaiAdapter: Adapter = {
  request(kind, body, target) {
    const { upstream } = target;
    const auth: Record<string, string> = upstream.api_key ? { authorization: `Bearer ${upstream.api_key}` } : {};
    return {
      url: upstream.base_url + (kind === 'chat' ? '/chat/completions' : '/embeddings'),
      headers: jsonHeaders(upstream, auth),
      body: {
        ...withTokenLimit(body, upstream.type),
        model: target.model,
        // Usage is needed for billing, whether or not the caller asked for it
        ...(body.stream ? { stream_options: { ...body.stream_options, include_usage: true } } : {}),
      },
    };
  },

  reply: (_kind, body) => body,

  async *chunks(events) {
    let finished = false;
    for await (const { data } of events) {
      if (data === '[DONE]') return;
      const chunk = JSON.parse(data);
      if (chunk.error) {
        const status = Number(chunk.error.code) || undefined;
        throw new UpstreamError(String(chunk.error.message ?? 'Stream error'), { status, reason: 'stream_error', retryable: true });
      }
      if (chunk.choices?.some((c: { finish_reason?: string }) => c.finish_reason)) finished = true;
      yield chunk;
    }
    if (!finished) throw new UpstreamError('The stream ended early', { reason: 'stream_cut', retryable: true });
  },
};
