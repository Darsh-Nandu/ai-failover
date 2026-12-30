import pg from 'pg';
import type { Db, Sql } from './index.ts';

export function openPostgres(connectionString: string, onError: (err: Error) => void, max = 20): Db {
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis: 5000, statement_timeout: 15_000 });
  pool.on('error', onError); // an idle connection dropped, the pool replaces it

  const wrap = (client: pg.Pool | pg.PoolClient): Sql => ({
    async query<T>(text: string, params: unknown[] = []) {
      return (await client.query(text, params)).rows as T[];
    },
  });

  return {
    kind: 'postgres',
    ...wrap(pool),
    async transaction(fn) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch((e: Error) => (broken = e));
        throw err;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}
