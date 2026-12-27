import type { Target } from './config.ts';

/** Money is counted in nano-dollars: a price of $1 per million tokens is 1000 per token. */
export const NANO = 1e9;

export interface Usage {
  input: number;
  output: number;
  /** Part of `input` that the provider served from its cache. */
  cached: number;
  /** True when the provider reported no usage and the numbers are a guess. */
  estimated: boolean;
}

export function costNano(target: Pick<Target, 'input_price' | 'output_price' | 'cached_input_price'>, usage: Usage): number {
  const cached = Math.min(usage.cached, usage.input);
  const perMillion =
    (usage.input - cached) * target.input_price +
    cached * (target.cached_input_price ?? target.input_price) +
    usage.output * target.output_price;
  return Math.max(0, Math.ceil(perMillion * 1000 - 1e-6)); // the margin absorbs floating point noise
}

export const usdToNano = (usd: number) => Math.round(usd * NANO);
export const nanoToUsd = (nano: number) => nano / NANO;

/** Roughly four characters per token for English. Other scripts need up to one token per character. */
export function textTokens(text: string): number {
  const other = text.match(/[^\x00-\x7f]/g)?.length ?? 0;
  return Math.ceil((text.length - other) / 4 + other);
}

const IMAGE_TOKENS = 1000;

/** Guesses the input size of a request, without counting image data as text. */
export function estimateInput(body: Record<string, unknown>): number {
  let images = 0;
  const { messages, input, tools } = body;
  const text = JSON.stringify([messages ?? input ?? '', tools ?? ''], (key, value) => {
    if (key === 'image_url' || key === 'input_audio') {
      images += 1;
      return undefined;
    }
    return value;
  });
  return textTokens(text) + images * IMAGE_TOKENS;
}
