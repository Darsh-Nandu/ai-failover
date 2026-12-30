import assert from 'node:assert/strict';
import { test } from 'node:test';
import OpenAI from 'openai';
import { concurrency, createAI, createLimiter, FailoverError, quota, RateLimitError, slidingWindow, type AIOptions } from '../src/index.ts';

const ok = (text = 'hello', usage: object | null = { prompt_tokens: 100, completion_tokens: 50 }) =>
  Response.json({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], ...(usage && { usage }) });
const bad = (status: number) => Response.json({ error: { message: `failed with ${status}` } }, { status });
const piece = (content: string, finish: string | null = null) => ({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content }, finish_reason: finish }] });
const sse = (events: unknown[], cut = false) =>
  new Response(new ReadableStream({
    pull(c) {
      const next = events.shift();
      if (next) return c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(next)}\n\n`));
      if (cut) return c.error(new TypeError('gone'));
      c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      c.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });

const messages = [{ role: 'user', content: 'Hello' }];

function setup(replies: Record<string, () => Response | Promise<Response>>, more: Partial<AIOptions> = {}) {
  const sent: { host: string; body: any; headers: any }[] = [];
  const warnings: string[] = [];
  const ai = createAI({
    providers: { groq: { apiKey: 'key-groq' }, claude: { type: 'anthropic', apiKey: 'key-claude' }, own: { baseUrl: 'http://own.test/v1/' }, off: { baseUrl: 'http://off.test', apiKey: undefined } },
    models: { fast: [{ target: 'groq/llama', inputPrice: 1, outputPrice: 2 }, 'off/none', { target: 'own/small', inputPrice: 1, outputPrice: 2 }], smart: ['claude/claude-test', 'groq/llama'], none: ['off/none'] },
    onWarning: (m) => warnings.push(m),
    fetch: async (url, init) => {
      const { host } = new URL(url);
      sent.push({ host, body: JSON.parse(String(init.body)), headers: init.headers });
      return (replies[host] ?? (() => bad(500)))();
    },
    ...more,
  } as AIOptions);
  return { ai, sent, warnings };
}

test('chat answers, and moves on when a provider fails', async () => {
  const { ai, sent, warnings } = setup({ 'api.groq.com': () => bad(503), 'own.test': () => ok('from own') });
  const reply = await ai.chat({ model: 'fast', messages });
  assert.deepEqual([reply.text, reply.provider, reply.model, reply.costUsd], ['from own', 'own', 'small', 0.0002]);
  assert.deepEqual(reply.attempts.map((a) => `${a.target}:${a.status ?? a.result}`), ['groq/llama:503', 'own/small:ok']);
  assert.equal(sent[1]!.body.model, 'small');
  assert.equal(sent[0]!.headers.authorization, 'Bearer key-groq');
  assert.equal(warnings.length, 2);
  assert.match(warnings[0]!, /"off" is left out/);
});

test('one request can start with a provider of its own', async () => {
  const { ai } = setup({ 'api.groq.com': () => ok('groq'), 'own.test': () => ok('own') });
  assert.equal((await ai.chat({ model: 'fast', messages }, { first: 'own' })).text, 'own');
  await assert.rejects(ai.chat({ model: 'fast', messages }, { first: 'claude' }), /no provider "claude"/);
  await assert.rejects(ai.chat({ model: 'nope', messages }), (e) => e instanceof FailoverError && e.status === 404);
  await assert.rejects(ai.chat({ model: 'none', messages }), /None of the providers/);
});

test('a stream gives text, and its usage at the end', async () => {
  const { ai } = setup({ 'api.groq.com': () => sse([piece('Hel'), piece('lo', 'stop'), { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }]) });
  const stream = await ai.stream({ model: 'fast', messages });
  assert.equal(stream.provider, 'groq');
  assert.equal(stream.usage, null);
  let text = '';
  for await (const part of stream) text += part;
  assert.equal(text, 'Hello');
  assert.equal(stream.usage!.output, 5);
  assert.equal(stream.costUsd, 0.00002);
});

test('tokens, dollars and places are given back when the reply is known', async () => {
  const limiter = createLimiter({ rules: [slidingWindow({ name: 'tokens', limit: 5000, per: '1h', unit: 'tokens' }), quota({ name: 'budget', limit: 0.05, per: 'day', unit: 'usd' }), concurrency({ limit: 1 })] });
  const { ai, sent } = setup({ 'api.groq.com': () => ok(), 'own.test': () => ok() }, { limiter });
  const left = async () => (await limiter.peek('ann', { tokens: 0, usd: 0 })).rules.map((r) => Math.round(r.remaining * 1e6) / 1e6);
  await ai.chat({ model: 'fast', messages, max_tokens: 1000 }, { key: 'ann' });
  assert.deepEqual(await left(), [4850, 0.0498, 1]);
  await assert.rejects(ai.chat({ model: 'fast', messages, max_tokens: 4950 }, { key: 'ann' }), (e) => e instanceof RateLimitError && e.result.rule?.name === 'tokens');
  assert.equal(sent.length, 1);
  const both = await Promise.allSettled([1, 2].map(() => ai.chat({ model: 'fast', messages, max_tokens: 10 }, { key: 'ann' })));
  assert.deepEqual(both.map((r) => r.status), ['fulfilled', 'rejected']);
});

test('a reader who leaves early, and a request nobody answers, free their place', async () => {
  const limiter = createLimiter({ rules: [concurrency({ limit: 1 }), slidingWindow({ limit: 9000, per: '1h', unit: 'tokens' })] });
  let reply = () => sse([piece('a'), piece('b'), piece('c', 'stop')]);
  const { ai } = setup({ 'api.groq.com': () => reply() }, { limiter, breaker: { failures: 99 } });
  for await (const _ of await ai.stream({ model: 'fast', messages })) break;
  const stop = new AbortController();
  await ai.stream({ model: 'fast', messages }, { signal: stop.signal });
  stop.abort();
  await new Promise((resolve) => setTimeout(resolve, 5));
  reply = () => bad(500);
  await assert.rejects(ai.chat({ model: 'fast', messages }), (e) => e instanceof FailoverError && e.attempts.length === 2);
  const now = await limiter.peek('everyone', { tokens: 0 });
  assert.equal(now.rules[0]!.remaining, 1);
  assert.ok(now.rules[1]!.remaining > 8980);
});

test('the OpenAI SDK works with ai.fetch', async () => {
  const { ai } = setup({
    'api.groq.com': () => bad(529),
    'own.test': () => ok('via sdk'),
    'api.anthropic.com': () => Response.json({ id: 'm', model: 'claude-test', content: [{ type: 'text', text: 'from claude' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }),
  });
  const openai = new OpenAI({ apiKey: 'not used', fetch: ai.fetch() as any, maxRetries: 0 });
  const { data, response } = await openai.chat.completions.create({ model: 'fast', messages: messages as any }).withResponse();
  assert.equal(data.choices[0]!.message.content, 'via sdk');
  assert.equal(response.headers.get('x-failover-attempts'), 'groq/llama:529, own/small:ok');
  assert.equal((await openai.chat.completions.create({ model: 'smart', messages: messages as any })).choices[0]!.message.content, 'from claude');
  assert.deepEqual((await openai.models.list()).data.map((m) => m.id), ['fast', 'smart']);
  await assert.rejects(openai.chat.completions.create({ model: 'nope', messages: messages as any }), (e: any) => e.status === 404 && e.code === 'model_not_found');
  await assert.rejects(openai.images.generate({ prompt: 'x' }), (e: any) => e.status === 404);
});

test('the OpenAI SDK can stream, and sees when a reply is cut or limited', async () => {
  let cut = false;
  const limiter = createLimiter({ rules: [slidingWindow({ limit: 2, per: '1h' })] });
  const { ai } = setup({ 'api.groq.com': () => sse([piece('Hi '), piece('there', cut ? null : 'stop')], cut) }, { limiter });
  const openai = new OpenAI({ apiKey: 'not used', fetch: ai.fetch({ key: 'bob' }) as any, maxRetries: 0 });
  const read = async () => {
    let text = '';
    for await (const c of await openai.chat.completions.create({ model: 'fast', messages: messages as any, stream: true })) text += c.choices[0]?.delta.content ?? '';
    return text;
  };
  assert.equal(await read(), 'Hi there');
  cut = true;
  await assert.rejects(read(), /stopped in the middle/);
  await assert.rejects(read(), (e: any) => e.status === 429 && Number(e.headers.get('retry-after')) > 0 && e.headers.get('ratelimit').includes('a=0'));
});
