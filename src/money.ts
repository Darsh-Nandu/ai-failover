/** Money is counted in nano-dollars: a price of $1 per million tokens is 1000 per token. */
export const NANO = 1e9;

export const usdToNano = (usd: number) => Math.round(usd * NANO);
export const nanoToUsd = (nano: number) => nano / NANO;
