/** Plays the providers. It answers in their real format, so the gateway does all of its usual work. */

const ANSWERS: [RegExp, string][] = [
  [/sky/i, 'Air scatters blue light far more than red light. When you look away from the sun, you see that scattered light, so the sky looks blue. In the evening, sunlight crosses much more air, most of the blue is lost on the way, and what is left looks orange.'],
  [/dns/i, 'DNS turns a name such as example.com into the number that computers use to find each other. Your device asks a DNS server for it before it opens a page, and remembers the reply for a while so that the next visit is faster.'],
  [/octop/i, 'An octopus has three hearts and blue blood. Two of the hearts pump blood through the gills, and the third one stops beating while it swims. That makes swimming tiring, so it mostly crawls.'],
];
const OTHER = 'This reply is played by the page, so it cannot answer your own question. The version with real models can. Everything around the reply is real, such as the limits, the budget and the log.';

/** How long a provider thinks, and how long it takes for a word, in milliseconds. */
const SPEED: Record<string, [number, number]> = {
  'api.groq.com': [320, 12],
  'generativelanguage.googleapis.com': [560, 24],
  'api.mistral.ai': [430, 18],
  'api.cohere.ai': [390, 26],
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function simulate(url: string, init: RequestInit): Promise<Response> {
  const [think, word] = SPEED[new URL(url).hostname] ?? [300, 15];
  const { model, messages } = JSON.parse(init.body as string) as { model: string; messages: { content: string }[] };
  await sleep(think * (0.8 + Math.random() * 0.4));

  const question = messages.at(-1)?.content ?? '';
  const words = (ANSWERS.find(([about]) => about.test(question))?.[1] ?? OTHER).match(/\S+\s*/g)!;
  const prompt_tokens = Math.ceil(JSON.stringify(messages).length / 4) + 40;
  const completion_tokens = Math.round(words.length * 1.4);
  const encoder = new TextEncoder();
  const chunk = (more: object) => encoder.encode(`data: ${JSON.stringify({ id: 'demo', object: 'chat.completion.chunk', model, choices: [], ...more })}\n\n`);
  let next = 0;
  return new Response(
    new ReadableStream({
      async pull(controller) {
        if (next < words.length) {
          await sleep(word);
          return controller.enqueue(chunk({ choices: [{ index: 0, delta: { content: words[next++] }, finish_reason: null }] }));
        }
        controller.enqueue(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
        controller.enqueue(chunk({ usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens } }));
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
