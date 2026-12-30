/**
 * The part of an address that stands for one visitor. Homes get a whole /64 of IPv6 addresses,
 * so those count as one.
 */
export function networkOf(address: string): string {
  const plain = address.trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, '').replace(/%.*$/, '');
  if (!plain.includes(':')) return plain;
  const [head = '', tail] = plain.split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const groups = tail === undefined ? start : [...start, ...Array(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** Counts events per key in memory. Used against guessing keys, where forgetting on a restart is fine. */
export function createThrottle(limit: number, windowMs: number, now: () => number) {
  const seen = new Map<string, { count: number; until: number }>();
  const current = (key: string) => {
    const entry = seen.get(key);
    return entry && entry.until > now() ? entry : undefined;
  };
  return {
    /** Milliseconds until this key may try again, or 0. */
    blockedMs(key: string): number {
      const entry = current(key);
      return entry && entry.count >= limit ? entry.until - now() : 0;
    },
    add(key: string) {
      const entry = current(key);
      if (entry) return void (entry.count += 1);
      if (seen.size >= 10_000) for (const [k, e] of seen) if (e.until <= now() || seen.size >= 10_000) seen.delete(k);
      seen.set(key, { count: 1, until: now() + windowMs });
    },
    clear: (key: string) => void seen.delete(key),
  };
}
