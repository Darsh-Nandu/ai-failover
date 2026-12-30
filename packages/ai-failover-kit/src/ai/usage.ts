export interface Usage {
  input: number;
  output: number;
  /** Part of `input` that the provider served from its cache. */
  cached: number;
  /** True when the provider reported no usage and the numbers are a guess. */
  estimated: boolean;
}

/** US dollars per million tokens. */
export interface Prices {
  input_price: number;
  output_price: number;
  cached_input_price?: number | undefined;
}

/** In nano-dollars: a price of $1 per million tokens is 1000 per token, so the numbers stay whole. */
export function costNano(prices: Prices, usage: Usage): number {
  const cached = Math.min(usage.cached, usage.input);
  const perMillion =
    (usage.input - cached) * prices.input_price +
    cached * (prices.cached_input_price ?? prices.input_price) +
    usage.output * prices.output_price;
  return Math.max(0, Math.ceil(perMillion * 1000 - 1e-6)); // the margin absorbs floating point noise
}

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
