import type { State } from '../limits/algorithms.ts';
import { amendAll, decideAll, type Write } from './decide.ts';
import type { Store } from './store.ts';

export interface MemoryOptions {
  /** The oldest keys are dropped above this many, so strangers cannot fill the memory. */
  maxKeys?: number;
  now?: () => number;
}

/** Counts inside this process. Several servers each count for themselves, so they need Redis or PostgreSQL instead. */
export function memoryStore({ maxKeys = 100_000, now = Date.now }: MemoryOptions = {}): Store & { readonly size: number } {
  const entries = new Map<string, { state: State; until: number }>();
  let sweepAt = 0;

  const read = (keys: string[], at: number) => {
    const states = new Map<string, State>();
    for (const key of keys) {
      const entry = entries.get(key);
      if (entry && entry.until > at) states.set(key, entry.state);
    }
    return states;
  };
  const write = (writes: Write[], at: number) => {
    for (const { key, state, ttlMs } of writes) {
      entries.delete(key); // moves it to the end, so the front holds the longest unused
      if (ttlMs > 0) entries.set(key, { state, until: at + ttlMs });
    }
    if (at >= sweepAt) {
      sweepAt = at + 30_000;
      for (const [key, entry] of entries) if (entry.until <= at) entries.delete(key);
    }
    for (const key of entries.keys()) {
      if (entries.size <= maxKeys) break;
      entries.delete(key);
    }
  };

  return {
    async take(asks, dry) {
      const at = now();
      const { writes, ...taken } = decideAll(asks, read(asks.map((a) => a.key), at), at, dry);
      write(writes, at);
      return taken;
    },
    async amend(changes) {
      const at = now();
      write(amendAll(changes, read(changes.map((c) => c.key), at), at), at);
    },
    async reset(keys) {
      for (const key of keys) entries.delete(key);
    },
    get size() {
      return entries.size;
    },
  };
}
