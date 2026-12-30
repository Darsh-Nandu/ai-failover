import type { Period, Target } from './api.ts';

const NAMES: Record<string, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Google Gemini', groq: 'Groq', mistral: 'Mistral',
  openrouter: 'OpenRouter', ollama: 'Ollama', cohere: 'Cohere',
};
export const nameOf = (provider: string, label?: string | null) => label ?? NAMES[provider] ?? provider;
/** Fits where the full name does not. */
export const shortName = (provider: string) => (provider === 'gemini' ? 'Gemini' : nameOf(provider));

const WHY: Record<string, string> = {
  rate_limited: 'rate limited', server_error: 'server error', overloaded: 'overloaded', timeout: 'too slow', unreachable: 'not reachable',
  provider_auth: 'key rejected', model_not_found: 'model not found', circuit_open: 'resting', at_capacity: 'at capacity', unsupported: 'cannot do this',
  budget_exceeded: 'over budget', requests_per_minute: 'too many requests', tokens_per_minute: 'too many tokens', all_providers_failed: 'every provider failed',
  client_closed: 'app hung up', stream_cut: 'broke off', free_requests_used: 'free requests used up', too_many_at_once: 'too many at once',
  empty_reply: 'empty reply', bad_reply: 'unreadable reply', invalid_request: 'request not valid', provider_rejected: 'request not valid',
  '429': 'rate limited', '500': 'server error', '502': 'server error', '503': 'server error', '529': 'overloaded', '401': 'key rejected', '403': 'key rejected', '404': 'model not found',
};
export const why = (reason: string | null | undefined) => WHY[reason ?? ''] ?? String(reason ?? 'failed').replaceAll('_', ' ');

export function usd(value: number): string {
  if (value === 0) return '$0';
  if (value < 0.000001) return 'under $0.000001';
  const digits = value >= 1 ? 2 : value >= 0.01 ? 3 : value >= 0.0001 ? 5 : 6;
  return `$${value.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: digits })}`;
}
export const count = (n: number) => n.toLocaleString('en');
export const many = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? '' : 's'}`;
export const time = (ms: number) => (ms < 995 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 9950 ? 1 : 0)} s`);
export const PERIOD: Record<Period, string> = { day: 'today', week: 'this week', month: 'this month' };
export const clock = (iso: string, seconds = false) =>
  new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), hour12: false });
export const day = (iso: string) => new Date(iso).toLocaleDateString('en', { day: 'numeric', month: 'short' });
export const isToday = (iso: string) => new Date(iso).toDateString() === new Date().toDateString();

export const price = (t: Pick<Target, 'input_price' | 'output_price'>) =>
  t.input_price + t.output_price === 0 ? 'Free' : `${rate(t.input_price)} in, ${rate(t.output_price)} out per million tokens`;
const rate = (usd: number) => `$${usd.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;

/** Each provider keeps its colour everywhere, in the order of the config file. There are six. */
export const colorOf = (provider: string, order: string[]) => `var(--p${Math.max(0, order.indexOf(provider)) % 6 + 1})`;
