import { UnsupportedError, UpstreamError } from '../failover/errors.ts';
import { jsonHeaders, type Adapter, type Json } from './types.ts';

const API_VERSION = '2026-10-21';

const FINISH: Record<string, string> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  pause_turn: 'stop',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  tool_use: 'tool_calls',
  refusal: 'content_filter',
};

const EFFORT: Record<string, string> = { none: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' };

/** Translates OpenAI chat requests to the Anthropic Messages API and back. */
export const anthropicAdapter: Adapter = {
  request(kind, body, target, maxTokens) {
    if (kind !== 'chat') throw new UnsupportedError('Anthropic has no embeddings API');
    if (body.n && body.n > 1) throw new UnsupportedError('Anthropic returns one choice per request');
    const { upstream } = target;
    const { system, messages } = toMessages(body.messages);

    const request: Json = { model: target.model, max_tokens: maxTokens, messages };
    if (system) request.system = system;
    if (body.stream) request.stream = true;
    if (body.stop) request.stop_sequences = [body.stop].flat();
    if (body.tools?.length) {
      request.tools = body.tools.map(toTool);
      const choice = toToolChoice(body.tool_choice, body.parallel_tool_calls);
      if (choice) request.tool_choice = choice;
    }
    const output = toOutputConfig(body);
    if (output) request.output_config = output;
    // temperature and top_p are left out: this API version rejects them for every model

    return {
      url: `${upstream.base_url}/messages`,
      headers: jsonHeaders(upstream, { 'x-api-key': upstream.api_key ?? '', 'anthropic-version': API_VERSION }),
      body: request,
    };
  },

  reply(_kind, body) {
    checkStop(body.stop_reason);
    const blocks = (body.content ?? []) as Json[];
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const tools = blocks.filter((b) => b.type === 'tool_use');
    return {
      id: body.id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: text || null,
            ...(tools.length > 0
              ? {
                  tool_calls: tools.map((t) => ({
                    id: t.id,
                    type: 'function',
                    function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) },
                  })),
                }
              : {}),
          },
          finish_reason: FINISH[body.stop_reason] ?? 'stop',
        },
      ],
      usage: toUsage(body.usage ?? {}),
    };
  },

  async *chunks(events) {
    let base: Json = {};
    let usage: Json = {};
    let finish: string | null = null;
    let toolIndex = -1;
    let toolHasInput = true;
    const chunk = (delta: Json, finish_reason: string | null = null) => ({
      ...base,
      choices: [{ index: 0, delta, finish_reason }],
    });
    const toolInput = (json: string) => chunk({ tool_calls: [{ index: toolIndex, function: { arguments: json } }] });

    for await (const { data } of events) {
      const event = JSON.parse(data);
      switch (event.type) {
        case 'message_start':
          usage = { ...event.message.usage };
          base = {
            id: event.message.id,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: event.message.model,
          };
          yield chunk({ role: 'assistant', content: '' });
          break;
        case 'content_block_start':
          if (event.content_block.type === 'tool_use') {
            toolIndex += 1;
            toolHasInput = false;
            const { id, name } = event.content_block;
            yield chunk({ tool_calls: [{ index: toolIndex, id, type: 'function', function: { name, arguments: '' } }] });
          }
          break;
        case 'content_block_delta':
          if (event.delta.type === 'text_delta') yield chunk({ content: event.delta.text });
          if (event.delta.type === 'input_json_delta' && event.delta.partial_json) {
            toolHasInput = true;
            yield toolInput(event.delta.partial_json);
          }
          break;
        case 'content_block_stop':
          // A tool without arguments sends none, but clients expect valid JSON
          if (!toolHasInput) yield toolInput('{}');
          toolHasInput = true;
          break;
        case 'message_delta':
          usage = { ...usage, ...event.usage };
          if (event.delta.stop_reason) {
            checkStop(event.delta.stop_reason);
            finish = FINISH[event.delta.stop_reason] ?? 'stop';
          }
          break;
        case 'message_stop':
          yield chunk({}, finish ?? 'stop');
          yield { ...base, choices: [], usage: toUsage(usage) };
          return;
        case 'error':
          throw new UpstreamError(event.error?.message ?? 'Stream error', {
            reason: event.error?.type ?? 'stream_error',
            retryable: true,
          });
      }
    }
    throw new UpstreamError('The stream ended early', { reason: 'stream_cut', retryable: true });
  },
};

/** Structured output that did not match its schema must be thrown away. */
function checkStop(reason: string | null) {
  if (reason === 'schema_enforcement_failed') {
    throw new UpstreamError('The reply did not match the requested schema', { reason, retryable: true });
  }
}

/** OpenAI counts cached tokens as part of the prompt, Anthropic lists them apart. */
function toUsage(u: Json) {
  const cached = u.cache_read_input_tokens ?? 0;
  const prompt = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + cached;
  const completion = u.output_tokens ?? 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cached },
  };
}

function toMessages(input: Json[]): { system: string; messages: Json[] } {
  const system: string[] = [];
  const messages: Json[] = [];
  const push = (role: string, content: Json[]) => {
    const last = messages.at(-1);
    // All results of one round of tool calls belong in a single message
    if (last?.role === role) last.content.push(...content);
    else messages.push({ role, content });
  };

  for (const m of input) {
    if (m.role === 'system' || m.role === 'developer') {
      system.push(plainText(m.content));
    } else if (m.role === 'tool') {
      push('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: plainText(m.content) }]);
    } else if (m.role === 'assistant') {
      const content = toBlocks(m.content);
      for (const call of m.tool_calls ?? []) {
        if (call.type !== 'function') throw new UnsupportedError('Only function tools can be translated');
        content.push({ type: 'tool_use', id: call.id, name: call.function.name, input: parseArguments(call.function.arguments) });
      }
      if (content.length > 0) push('assistant', content);
    } else {
      push('user', toBlocks(m.content));
    }
  }
  return { system: system.filter(Boolean).join('\n\n'), messages };
}

function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text || '{}');
  } catch {
    throw new UnsupportedError('A tool call in the history has arguments that are not valid JSON');
  }
}

function plainText(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((p) => p.text ?? '').join('') : '';
}

function toBlocks(content: unknown): Json[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  return content.map((part) => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    if (part.type === 'refusal') return { type: 'text', text: part.refusal };
    if (part.type === 'image_url') {
      const { url } = part.image_url;
      const data = /^data:([^;,]+);base64,(.*)$/s.exec(url);
      return {
        type: 'image',
        source: data ? { type: 'base64', media_type: data[1], data: data[2] } : { type: 'url', url },
      };
    }
    throw new UnsupportedError(`Content of type "${part.type}" cannot be translated`);
  });
}

function toTool(tool: Json): Json {
  if (tool.type !== 'function') throw new UnsupportedError('Only function tools can be translated');
  const { name, description, parameters, strict } = tool.function;
  return {
    name,
    ...(description ? { description } : {}),
    input_schema: parameters ?? { type: 'object', properties: {} },
    ...(strict ? { strict: true } : {}),
  };
}

function toToolChoice(choice: unknown, parallel: unknown): Json | null {
  const single = parallel === false ? { disable_parallel_tool_use: true } : {};
  if (choice === 'none') return { type: 'none' };
  if (choice === 'required' || typeof choice === 'object' && choice) {
    throw new UnsupportedError('Current Claude models do not accept a forced tool call');
  }
  return parallel === false ? { type: 'auto', ...single } : null;
}

function toOutputConfig(body: Json): Json | null {
  const config: Json = {};
  const effort = EFFORT[body.reasoning_effort];
  if (effort) config.effort = effort;
  const format = body.response_format;
  if (format?.type === 'json_schema') config.format = { type: 'json_schema', schema: format.json_schema.schema };
  if (format?.type === 'json_object') throw new UnsupportedError('Anthropic needs a schema for JSON output');
  return Object.keys(config).length > 0 ? config : null;
}
