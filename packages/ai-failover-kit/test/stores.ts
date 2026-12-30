import { PGlite } from '@electric-sql/pglite';
import { Redis } from 'ioredis';
import pg from 'pg';
import { createClient } from 'redis';
import type { Store } from '../src/stores/store.ts';
import { memoryStore } from '../src/stores/memory.ts';
import { postgresSchema, postgresStore } from '../src/stores/postgres.ts';
import { redisStore } from '../src/stores/redis.ts';

export interface Opened {
  name: string;
  store: (now?: () => number) => Store;
  close: () => Promise<void>;
}

/** Every store that can be reached. Set TEST_REDIS_URL and TEST_DATABASE_URL to include servers. They will be emptied. */
export async function openStores(): Promise<Opened[]> {
  const stores: Opened[] = [{ name: 'memory', store: (now) => memoryStore({ now }), close: async () => {} }];

  const lite = await PGlite.create();
  await lite.query(postgresSchema());
  const transaction = <T>(run: (query: (text: string, params?: any[]) => Promise<any[]>) => Promise<T>) =>
    lite.transaction((tx) => run(async (text, params) => (await tx.query(text, params)).rows)) as Promise<T>;
  stores.push({ name: 'pglite', store: (now) => postgresStore({ transaction }, { now }), close: () => lite.close() });

  if (process.env.TEST_DATABASE_URL) {
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10 });
    await pool.query('DROP TABLE IF EXISTS kit_limits');
    await pool.query(postgresSchema('kit_limits'));
    stores.push({ name: 'postgres', store: (now) => postgresStore(pool, { now, table: 'kit_limits' }), close: () => pool.end() });
  }
  if (process.env.TEST_REDIS_URL) {
    const node = createClient({ url: process.env.TEST_REDIS_URL });
    await node.connect();
    await node.sendCommand(['SCRIPT', 'FLUSH']); // so that the first call finds the script missing
    const io = new Redis(process.env.TEST_REDIS_URL);
    stores.push({ name: 'redis', store: (now) => redisStore(node as any, { now }), close: async () => void (await node.close()) });
    stores.push({ name: 'ioredis', store: (now) => redisStore(io, { now }), close: async () => void (await io.quit()) });
  }
  return stores;
}

/** The same random numbers every time, so a failure can be repeated. */
export function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
