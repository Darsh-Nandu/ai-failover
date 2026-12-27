import type { Provider, Target } from '../config.ts';
import type { Usage } from '../money.ts';
import type { SseEvent } from './sse.ts';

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
