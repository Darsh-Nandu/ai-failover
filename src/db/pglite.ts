import type { PGlite, Transaction } from '@electric-sql/pglite';
import type { Db, Sql } from './index.ts';

/** PostgreSQL compiled to WebAssembly. Runs inside this process, or inside a browser tab. */
export function wrapPglite(lite: PGlite): Db {
  const wrap = (client: PGlite | Transaction): Sql => ({
    async query<T>(text: string, params: unknown[] = []) {
      return (await client.query<T>(text, params)).rows;
    },
  });
  return {
    kind: 'pglite',
    ...wrap(lite),
    transaction: (fn) => lite.transaction((tx) => fn(wrap(tx))),
    close: () => lite.close(),
  };
}
