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
