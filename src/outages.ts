import { UpstreamError } from '#kit/failover/errors';

/** Ways a provider can pretend to fail, and what a real one would send. */
export const OUTAGES = {
  down: { ms: 150, status: 503, reason: 'server_error' },
  limited: { ms: 100, status: 429, reason: 'rate_limited' },
  slow: { ms: 2500, status: undefined, reason: 'timeout' },
} as const;

export type Outage = keyof typeof OUTAGES;

/** Provider name to the way it fails. Providers that are not listed work as usual. */
export type Outages = Record<string, Outage>;

/** Takes as long as the real failure would, then fails without asking the provider. */
export async function failOnPurpose(outage: Outage, signal: AbortSignal): Promise<never> {
  const { ms, status, reason } = OUTAGES[outage];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true });
    if (signal.aborted) reject(signal.reason);
  });
  throw new UpstreamError('Practice outage', { status, reason, retryable: true });
}
