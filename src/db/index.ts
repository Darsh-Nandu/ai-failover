import { migrations } from './migrations.ts';

export interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Sql {
  readonly kind: 'postgres' | 'pglite';
  transaction<T>(fn: (sql: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Applies missing migrations. The lock keeps two starting servers from racing. */
export async function migrate(db: Db): Promise<number> {
  return db.transaction(async (sql) => {
    await sql.query('SELECT pg_advisory_xact_lock(727001)');
    await sql.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (id int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set((await sql.query<{ id: number }>('SELECT id FROM schema_migrations')).map((r) => r.id));
    let applied = 0;
    for (const [index, statements] of migrations.entries()) {
      const id = index + 1;
      if (done.has(id)) continue;
      for (const statement of statements) await sql.query(statement);
      await sql.query('INSERT INTO schema_migrations (id) VALUES ($1)', [id]);
      applied += 1;
    }
    return applied;
  });
}
