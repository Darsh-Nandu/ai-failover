import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { build } from 'esbuild';

/** Builds the browser demo into dist/, ready for any static host. */
const pglite = 'node_modules/@electric-sql/pglite/dist';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist');
for (const file of ['index.html', 'style.css']) cpSync(`web/${file}`, `dist/${file}`);
// PGlite looks for these next to the script
for (const file of ['pglite.wasm', 'pglite.data', 'initdb.wasm']) cpSync(`${pglite}/${file}`, `dist/${file}`);

await build({
  entryPoints: ['demo/main.ts'],
  outfile: 'dist/main.js',
  bundle: true,
  format: 'esm',
  minify: true,
  target: 'es2023',
  external: ['node:*'],
  logLevel: 'warning',
});
