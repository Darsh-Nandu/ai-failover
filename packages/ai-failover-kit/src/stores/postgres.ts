import type { State } from '../limits/algorithms.ts';
import { amendAll, decideAll, type Write } from './decide.ts';
import type { Store } from './store.ts';

interface Client {
  query(text: string, params?: any[]): Promise<{ rows: any[] }>;
  release(broken?: Error): void;
}

/** A `Pool` from the package `pg`, or anything that runs a function in a transaction. */
export type PostgresLike =
  | { connect(): Promise<Client> }
  | { transaction<T>(run: (query: (text: string, params?: any[]) => Promise<any[]>) => Promise<T>): Promise<T> };

export interface PostgresOptions {
  table?: string;
  /** For tests. Otherwise the clock of the database counts, which all servers share. */
  now?: () => number;
}

type Query = (text: string, params?: any[]) => Promise<any[]>;

/** The table that `postgresStore` needs. Run it once, for example in a migration. */
export const postgresSchema = (table = 'rate_limits') =>
  `CREATE TABLE IF NOT EXISTS ${name(table)} (key text PRIMARY KEY, state jsonb NOT NULL, expires_at double precision NOT NULL)`;

function name(table: string): string {
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/i.test(table)) throw new TypeError(`${JSON.stringify(table)} is not a table name`);
  return table;
}

/** Counts in PostgreSQL, for apps that have one and no Redis. */
export function postgresStore(db: PostgresLike, options: PostgresOptions = {}): Store & { cleanUp(): Promise<void> } {
  const table = name(options.table ?? 'rate_limits');

  async function transaction<T>(run: (query: Query) => Promise<T>): Promise<T> {
    if ('transaction' in db) return db.transaction(run);
    const client = await db.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await run(async (text, params) => (await client.query(text, params)).rows);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch((e: Error) => (broken = e));
      throw err;
    } finally {
      client.release(broken);
    }
  }

  /** Locks the keys, always in the same order, so two requests never wait for each other. */
  async function open(query: Query, keys: string[]) {
    await query('SELECT pg_advisory_xact_lock(h) FROM (SELECT DISTINCT hashtextextended(k, 727) AS h FROM unnest($1::text[]) AS k ORDER BY h) AS locks', [keys]);
    const rows = await query(
      `SELECT extract(epoch FROM clock_timestamp())::float8 * 1000 AS now, l.key, l.state, l.expires_at
       FROM (SELECT 1) AS one LEFT JOIN ${table} AS l ON l.key = ANY($1::text[])`, [keys]);
    const at = options.now?.() ?? Math.floor(Number(rows[0].now));
    const states = new Map<string, State>();
    for (const row of rows) if (row.key !== null && Number(row.expires_at) > at) states.set(row.key, row.state);
    return { at, states };
  }

  async function write(query: Query, writes: Write[], at: number) {
    if (writes.length === 0) return;
    await query(
      `INSERT INTO ${table} (key, state, expires_at) SELECT * FROM unnest($1::text[], $2::jsonb[], $3::float8[])
       ON CONFLICT (key) DO UPDATE SET state = EXCLUDED.state, expires_at = EXCLUDED.expires_at`,
      [writes.map((w) => w.key), writes.map((w) => JSON.stringify(w.state)), writes.map((w) => at + w.ttlMs)],
    );
  }

  return {
    take: (asks, dry) => transaction(async (query) => {
      const { at, states } = await open(query, asks.map((a) => a.key));
      const { writes, ...taken } = decideAll(asks, states, at, dry);
      await write(query, writes, at);
      return taken;
    }),
    amend: (changes) => transaction(async (query) => {
      const { at, states } = await open(query, changes.map((c) => c.key));
      await write(query, amendAll(changes, states, at), at);
    }),
    reset: (keys) => transaction(async (query) => void (await query(`DELETE FROM ${table} WHERE key = ANY($1::text[])`, [keys]))),
    /** Deletes counters that no longer matter. Call it now and then, for example once an hour. */
    cleanUp: () => transaction(async (query) => void (await query(`DELETE FROM ${table} WHERE expires_at < $1`, [options.now?.() ?? Date.now()]))),
  };
}
