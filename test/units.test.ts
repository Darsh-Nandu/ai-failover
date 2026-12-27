import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadConfig, type Target } from '../src/config.ts';
import { UnsupportedError } from '../src/errors.ts';
import { costNano, estimateInput, textTokens } from '../src/money.ts';
import { anthropicAdapter } from '../src/providers/anthropic.ts';
import { openaiAdapter } from '../src/providers/openai.ts';
import { readSse } from '../src/providers/sse.ts';
import { periodStart } from '../src/store.ts';

// ---------------------------------------------------------------- config

const minimal = (provider: string) => `providers: { p: ${provider} }\nmodels: { m: { targets: [{ provider: p, model: x }] } }`;

test('the config file in the repository is valid', () => {
  const yaml = readFileSync(new URL('../gateway.yaml', import.meta.url), 'utf8');
  const none = loadConfig(yaml, {});
  assert.deepEqual([...none.providers.keys()], ['ollama']);
  assert.deepEqual([...none.models.keys()], ['fast', 'local']);
  const all = loadConfig(yaml, {
    GROQ_API_KEY: 'a', GEMINI_API_KEY: 'b', OPENAI_API_KEY: 'c', ANTHROPIC_API_KEY: 'd', CUSTOM_BASE_URL: 'http://localhost:8000/v1', CUSTOM_MODEL: 'mine',
  });
  assert.equal(all.providers.size, 6);
  assert.equal(all.models.get('fast')!.length, 5);
  assert.equal(all.models.get('custom')![0]!.model, 'mine');
  assert.deepEqual(all.warnings, []);
});

test('config mistakes are explained', () => {
  assert.throws(() => loadConfig('providers: {}\nmodels: { m: { targets: [{ provider: nope, model: x }] } }'), /unknown provider "nope"/);
  assert.throws(() => loadConfig(minimal('{ type: custom }')), /needs a base_url/);
  assert.throws(() => loadConfig(minimal('{ type: openai, api_kye: x }')), /api_kye/);
});

test('Ollama addresses work with and without /v1', () => {
  for (const url of ['http://gpu:11434', 'http://gpu:11434/', 'http://gpu:11434/v1']) {
    assert.equal(loadConfig(minimal(`{ type: ollama, base_url: "${url}" }`)).providers.get('p')!.base_url, 'http://gpu:11434/v1');
  }
});

// ---------------------------------------------------------------- money and time

test('cost is exact in nano-dollars', () => {
  const price = { input_price: 0.17, output_price: 0.36, cached_input_price: 0.05 };
  assert.equal(costNano(price, { input: 1000, output: 500, cached: 0, estimated: false }), 350_000);
  assert.equal(costNano(price, { input: 1000, output: 0, cached: 400, estimated: false }), 122_000);
  assert.equal(costNano({ input_price: 0, output_price: 0 }, { input: 9, output: 9, cached: 0, estimated: false }), 0);
});

test('text in other scripts is not underestimated', () => {
  assert.equal(textTokens('abcdefgh'), 2);
  assert.equal(textTokens('नमस्ते'), 6);
});

test('image data does not count as text', () => {
  const url = `data:image/png;base64,${'A'.repeat(400_000)}`;
  const n = estimateInput({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] });
  assert.ok(n > 1000 && n < 1100, String(n));
});

test('budget periods start in UTC and weeks on Monday', () => {
  const sunday = Date.parse('2026-12-27T23:59:00Z');
  assert.equal(periodStart('day', sunday), '2026-12-27');
  assert.equal(periodStart('week', sunday), '2026-12-21');
  assert.equal(periodStart('week', Date.parse('2026-12-28T00:00:00Z')), '2026-12-28');
  assert.equal(periodStart('month', sunday), '2026-12-01');
});

// ---------------------------------------------------------------- server-sent events

async function events(pieces: string[]) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of pieces) c.enqueue(encoder.encode(p));
      c.close();
    },
  });
  const out = [];
  for await (const e of readSse(body, 1000)) out.push(e);
  return out;
}

test('events survive any split between network pieces', async () => {
  const text = ': comment\r\nevent: a\r\ndata: {"x":"é"}\r\n\r\ndata: one\ndata: two\n\ndata: last';
  const whole = await events([text]);
  assert.deepEqual(whole, [{ event: 'a', data: '{"x":"é"}' }, { event: null, data: 'one\ntwo' }, { event: null, data: 'last' }]);
  for (let i = 1; i < text.length; i++) assert.deepEqual(await events([text.slice(0, i), text.slice(i)]), whole, `split at ${i}`);
  assert.deepEqual(await events([...text]), whole);
});

// ---------------------------------------------------------------- OpenAI format

test('the reply limit is sent under the name each provider knows', () => {
  const send = (type: 'openai' | 'ollama' | 'groq', body: object) =>
    openaiAdapter.request('chat', { messages: [], ...body }, { ...claude, upstream: { ...claude.upstream, type } }, 1).body;
  assert.equal(send('openai', { max_tokens: 5 }).max_completion_tokens, 5);
  assert.equal('max_tokens' in send('openai', { max_tokens: 5 }), false);
  assert.equal(send('ollama', { max_completion_tokens: 5 }).max_tokens, 5);
  assert.equal(send('groq', { max_tokens: 5 }).max_tokens, 5);
});

// ---------------------------------------------------------------- Anthropic

const claude = {
  provider: 'c', model: 'claude-test', id: 'c/claude-test', input_price: 1, output_price: 5,
  upstream: { name: 'c', type: 'anthropic', base_url: 'https://api.anthropic.com/v1', api_key: 'k', headers: {}, timeout_ms: 1, idle_timeout_ms: 1 },
} satisfies Target;
const toClaude = (body: object) => anthropicAdapter.request('chat', { messages: [{ role: 'user', content: 'hi' }], ...body }, claude, 500);

test('a conversation with tools is translated for Anthropic', () => {
  const { url, headers, body } = toClaude({
    temperature: 0.2,
    stop: 'END',
    messages: [
      { role: 'system', content: 'Be brief' },
      { role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] },
      { role: 'assistant', content: null, tool_calls: [
        { id: 't1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } },
        { id: 't2', type: 'function', function: { name: 'g', arguments: '' } },
      ] },
      { role: 'tool', tool_call_id: 't1', content: 'r1' },
      { role: 'tool', tool_call_id: 't2', content: 'r2' },
    ],
    tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }],
  });
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(headers['x-api-key'], 'k');
  assert.deepEqual(body, {
    model: 'claude-test',
    max_tokens: 500,
    system: 'Be brief',
    stop_sequences: ['END'],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } }, { type: 'tool_use', id: 't2', name: 'g', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'r1' }, { type: 'tool_result', tool_use_id: 't2', content: 'r2' }] },
    ],
    tools: [{ name: 'f', description: 'd', input_schema: { type: 'object' } }],
  });
});

test('what Anthropic cannot do is left to the next target', () => {
  const tools = [{ type: 'function', function: { name: 'f' } }];
  assert.throws(() => toClaude({ n: 2 }), UnsupportedError);
  assert.throws(() => toClaude({ tools, tool_choice: 'required' }), UnsupportedError);
  assert.throws(() => toClaude({ response_format: { type: 'json_object' } }), UnsupportedError);
});

test('an Anthropic reply becomes an OpenAI reply', () => {
  const reply = anthropicAdapter.reply('chat', {
    id: 'msg', model: 'claude-test', stop_reason: 'tool_use',
    content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'ok' }, { type: 'tool_use', id: 't', name: 'f', input: { a: 1 } }],
    usage: { input_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, output_tokens: 7 },
  });
  assert.equal(reply.choices[0].finish_reason, 'tool_calls');
  assert.equal(reply.choices[0].message.content, 'ok');
  assert.deepEqual(reply.choices[0].message.tool_calls, [{ id: 't', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }]);
  assert.deepEqual(reply.usage, { prompt_tokens: 45, completion_tokens: 7, total_tokens: 52, prompt_tokens_details: { cached_tokens: 30 } });
});

test('an Anthropic stream becomes OpenAI chunks', async () => {
  async function* source() {
    const list = [
      { type: 'message_start', message: { id: 'msg', model: 'claude-test', usage: { input_tokens: 9, output_tokens: 1 } } },
      { type: 'ping' },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'f', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a":' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '1}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't2', name: 'g', input: {} } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } },
      { type: 'message_stop' },
    ];
    for (const e of list) yield { event: e.type, data: JSON.stringify(e) };
  }
  const chunks = [];
  for await (const c of anthropicAdapter.chunks(source())) chunks.push(c);
  const args = ['', ''];
  let text = '';
  for (const c of chunks) {
    text += c.choices[0]?.delta.content ?? '';
    for (const t of c.choices[0]?.delta.tool_calls ?? []) args[t.index] += t.function.arguments;
  }
  assert.equal(text, 'Hi');
  assert.deepEqual(args, ['{"a":1}', '{}']);
  assert.equal(chunks.at(-2)!.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual([chunks.at(-1)!.usage.prompt_tokens, chunks.at(-1)!.usage.completion_tokens], [9, 20]);
});
