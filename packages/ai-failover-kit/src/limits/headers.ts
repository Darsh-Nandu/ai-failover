import type { LimitResult, RuleResult } from './limiter.ts';

const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

/** The rule with the least left, which is the one a client has to watch. */
function tightest(rules: RuleResult[]): RuleResult | undefined {
  return rules.filter((r) => r.unit !== 'usd').reduce<RuleResult | undefined>((a, b) => (a && a.remaining / a.limit <= b.remaining / b.limit ? a : b), undefined);
}

/**
 * `RateLimit-Policy` and `RateLimit` follow the IETF draft "RateLimit header fields for HTTP", version 12.
 * `X-RateLimit-*` is what most clients read today, and its reset is a time in seconds since 1970, as at GitHub.
 * Budgets in dollars stay out of the headers, since they are nobody's business but yours.
 */
export function rateLimitHeaders(result: LimitResult): Record<string, string> {
  const headers: Record<string, string> = {};
  const shown = result.rules.filter((r) => r.unit !== 'usd');
  if (shown.length > 0) {
    const unit = (r: RuleResult) => (r.unit === 'requests' ? '' : `;qu="${r.unit === 'concurrent' ? 'concurrent-requests' : r.unit === 'bytes' ? 'content-bytes' : r.unit}"`);
    headers['ratelimit-policy'] = shown.map((r) => `"${r.name}";q=${Math.floor(r.limit)}${unit(r)}${r.windowMs === null ? '' : `;w=${seconds(r.windowMs)}`}`).join(', ');
    headers.ratelimit = shown
      .map((r) => {
        // While nothing is left, what counts is when the next request can pass
        const window = r.ok ? r.resetMs : r.retryAfterMs;
        return `"${r.name}";a=${Math.floor(r.remaining)}${window === null ? '' : `;w=${Math.ceil(window / 1000)}`}`;
      })
      .join(', ');
    const main = tightest(shown)!;
    headers['x-ratelimit-limit'] = String(Math.floor(main.limit));
    headers['x-ratelimit-remaining'] = String(Math.floor(main.remaining));
    if (main.resetMs !== null) headers['x-ratelimit-reset'] = String(Math.ceil((Date.now() + main.resetMs) / 1000));
  }
  if (!result.ok && result.retryAfterMs !== null) headers['retry-after'] = String(seconds(result.retryAfterMs));
  return headers;
}

/** The body for a refused request, as `application/problem+json` with the type from the same draft. */
export function problem(result: LimitResult, detail: string): Record<string, unknown> {
  return {
    type: 'https://iana.org/assignments/http-problem-types#quota-exceeded',
    title: 'Too many requests',
    status: 429,
    detail,
    'violated-policies': result.rules.filter((r) => !r.ok).map((r) => r.name),
  };
}
