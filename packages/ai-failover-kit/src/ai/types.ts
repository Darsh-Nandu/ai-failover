import type { SseEvent } from './sse.ts';
import type { Prices, Usage } from './usage.ts';

/** Default addresses. `custom` is any other server that speaks the OpenAI API. */
export const PRESETS = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  groq: 'https://api.groq.com/openai/v1',
  mistral: 'https://api.mistral.ai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  ollama: 'http://localhost:11434/v1',
  custom: undefined,
} satisfies Record<string, string | undefined>;

export type ProviderType = keyof typeof PRESETS;

export interface Provider {
  name: string;
  type: ProviderType;
  base_url: string;
  api_key?: string | undefined;
  headers: Record<string, string>;
  /** Time allowed until a full reply, or until the first piece of a streamed one. */
  timeout_ms: number;
  /** Longest silence allowed in the middle of a streamed reply. */
  idle_timeout_ms: number;
  /** Requests in flight before traffic moves on to the next target. */
  max_concurrency?: number | undefined;
}

/** One model at one provider. */
export interface Target extends Prices {
  id: string;
  provider: string;
  model: string;
  upstream: Provider;
  /** Extra fields for this model, such as `reasoning_effort: low`. They win over what the app sent. */
  params?: Json | undefined;
}

/** The full address of a provider, without a slash at the end. Null when it needs one of its own. */
export function addressOf(type: ProviderType, own?: string): string | null {
  const base = (own ?? PRESETS[type])?.replace(/\/+$/, '');
  if (!base) return null;
  return type === 'ollama' && !base.endsWith('/v1') ? `${base}/v1` : base;
}

/** Request and reply bodies in the OpenAI format. Unknown fields are passed on. */
export type Json = Record<string, any>;

export type Kind = 'chat' | 'embeddings';

export interface UpstreamRequest {
  url: string;
  headers: Record<string, string>;
  body: Json;
}

/** Translates between the OpenAI format and what a provider speaks. */
export interface Adapter {
  /** May throw UnsupportedError when the provider has no equivalent. */
  request(kind: Kind, body: Json, target: Target, maxTokens: number): UpstreamRequest;
  /** Turns a complete reply into an OpenAI reply. */
  reply(kind: Kind, body: Json): Json;
  /** Turns a streamed reply into OpenAI chunks. The last chunk carries `usage`. */
  chunks(events: AsyncIterable<SseEvent>): AsyncGenerator<Json>;
}

export function jsonHeaders(provider: Provider, auth: Record<string, string>): Record<string, string> {
  return { 'content-type': 'application/json', ...auth, ...provider.headers };
}

/** Reads the usage block of an OpenAI reply, if there is one. */
export function readUsage(body: Json): Usage | null {
  const u = body.usage;
  if (!u || typeof u.prompt_tokens !== 'number') return null;
  return {
    input: u.prompt_tokens,
    output: u.completion_tokens ?? 0,
    cached: u.prompt_tokens_details?.cached_tokens ?? 0,
    estimated: false,
  };
}
