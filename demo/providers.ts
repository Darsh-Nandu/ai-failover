/** Stand-ins for the AI providers. Each one answers in the format of the real API, so the real adapters are used. */

const HOSTS: Record<string, string> = {
  'api.anthropic.com': 'anthropic',
  'generativelanguage.googleapis.com': 'gemini',
  localhost: 'ollama',
};

const REPLIES: Record<string, string> = {
  anthropic: 'This is a simulated reply from Claude. The gateway sent your message to Anthropic, the first provider in the list, and translated it to and from the Messages API on the way.',
  gemini: 'This is a simulated reply from Gemini. The gateway moved on to this provider because Anthropic was not available. Your app would not notice, since the reply has the same format.',
  ollama: 'This is a simulated reply from a local model. No cloud provider was used for it, so it costs nothing.',
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createProviders() {
  const failing = new Set<string>();

  return {
    failing,
    async fetch(url: string, init: RequestInit): Promise<Response> {
      const name = HOSTS[new URL(url).hostname]!;
      await sleep(120 + Math.random() * 120);
      if (failing.has(name)) return Response.json({ error: { message: 'Overloaded' } }, { status: name === 'anthropic' ? 529 : 503 });

      const body = JSON.parse(init.body as string);
      const input = Math.ceil(JSON.stringify(body.messages).length / 4) + 40;
      const words = REPLIES[name]!.match(/\S+\s*/g)!;
      const usage = { input, output: Math.round(words.length * 1.4) };
      return new Response(stream(name === 'anthropic' ? anthropic(body.model, words, usage) : openai(body.model, words, usage)), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  };
}

type Usage = { input: number; output: number };

function* anthropic(model: string, words: string[], usage: Usage) {
  yield { type: 'message_start', message: { id: 'msg_demo', model, usage: { input_tokens: usage.input, output_tokens: 1 } } };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
  for (const text of words) yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: usage.output } };
  yield { type: 'message_stop' };
}

function* openai(model: string, words: string[], usage: Usage) {
  const chunk = (delta: object, finish_reason: string | null = null) => ({ id: 'demo', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }] });
  for (const content of words) yield chunk({ content });
  yield chunk({}, 'stop');
  yield { id: 'demo', object: 'chat.completion.chunk', model, choices: [], usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output } };
}

function stream(events: Generator<object>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = events.next();
      if (done) return controller.close();
      await sleep(18);
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
    },
  });
}
