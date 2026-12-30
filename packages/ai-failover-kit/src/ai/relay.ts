import type { Json } from './types.ts';
import { readUsage } from './types.ts';
import type { Usage } from './usage.ts';

export interface StreamEnd {
  outcome: 'ok' | 'failed' | 'cancelled';
  reason: string | null;
  /** Null when the provider reported none. */
  usage: Usage | null;
  /** Everything that was written, for guessing the usage. */
  text: string;
}

/** The part of a chunk that a person reads. */
export const textOf = (chunk: Json): string => (chunk.choices ?? []).map((c: Json) => c.delta?.content ?? '').join('');

/** Collects what is needed for the bill while chunks pass by. */
export function meter() {
  let usage: Usage | null = null;
  let text = '';
  return {
    add(chunk: Json) {
      usage = readUsage(chunk) ?? usage;
      for (const { delta } of chunk.choices ?? []) {
        text += delta?.content ?? '';
        text += delta?.reasoning ?? delta?.reasoning_content ?? '';
        for (const t of delta?.tool_calls ?? []) text += t.function?.arguments ?? '';
      }
    },
    read: () => ({ usage, text }),
  };
}

/** Passes chunks on as server-sent events in the OpenAI format. `onEnd` runs exactly once. */
export function relay(
  first: Json,
  rest: AsyncGenerator<Json>,
  opts: { wantsUsage: boolean; stop: () => void; onEnd: (end: StreamEnd) => Promise<void>; cut: () => unknown },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const seen = meter();
  let ended = false;
  const end = async (outcome: StreamEnd['outcome'], reason: string | null) => {
    if (ended) return;
    ended = true;
    await opts.onEnd({ outcome, reason, ...seen.read() });
  };

  let pending: Json | null = first;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          let chunk = pending;
          pending = null;
          if (!chunk) {
            const next = await rest.next();
            if (next.done) {
              await end('ok', null);
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
              return;
            }
            chunk = next.value;
          }
          seen.add(chunk);
          // The caller did not ask for the usage, so it would not expect a chunk without choices
          if (chunk.choices?.length === 0 && chunk.usage && !opts.wantsUsage) continue;
          return controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        }
      } catch {
        if (ended) return; // the caller left
        // Part of the reply is already with the caller, so it is too late to switch provider
        await end('failed', 'stream_cut');
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(opts.cut())}\n\n`));
        controller.close();
      }
    },
    async cancel() {
      opts.stop();
      await end('cancelled', 'client_closed');
    },
  });
}
