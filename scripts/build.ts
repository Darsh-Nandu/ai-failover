import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { build, type BuildOptions } from 'esbuild';

/**
 * node scripts/build.ts web      the dashboard, into dist/web
 * node scripts/build.ts server   the gateway as one file, into dist/server.js
 * node scripts/build.ts demo     the demo that runs in a browser tab, into dist/demo
 */
const what = process.argv.slice(2);
const wants = (name: string) => what.length === 0 || what.includes(name);

const common = { bundle: true, minify: true, logLevel: 'warning', metafile: true } satisfies BuildOptions;

/** Bundles a page. Files get a hash in their name, so browsers can keep them for ever. */
async function page(entry: string, out: string, external: string[] = []) {
  rmSync(out, { recursive: true, force: true });
  const { metafile } = await build({
    ...common,
    entryPoints: { app: entry, style: 'web/src/style.css', theme: 'web/src/theme.ts' },
    outdir: `${out}/assets`,
    entryNames: '[name]-[hash]',
    assetNames: '[name]-[hash]',
    format: 'esm',
    target: ['es2023', 'chrome120', 'firefox121', 'safari17.4'],
    loader: { '.woff2': 'file' },
    define: { 'process.env.NODE_ENV': '"production"' },
    external,
  });
  const file = (name: string) => `assets/${basename(Object.keys(metafile.outputs).find((o) => basename(o).startsWith(name))!)}`;
  const html = readFileSync('web/index.html', 'utf8')
    .replace('<!-- styles -->', `<link rel="preload" as="font" type="font/woff2" crossorigin href="${file('literata')}">\n<link rel="stylesheet" href="${file('style-')}">`)
    .replace('<!-- scripts -->', `<script src="${file('theme-')}"></script>\n<script type="module" src="${file('app-')}"></script>`);
  writeFileSync(`${out}/index.html`, html);
}

if (wants('web')) await page('web/src/main.tsx', 'dist/web');

if (wants('server')) {
  mkdirSync('dist', { recursive: true });
  await build({
    ...common,
    entryPoints: ['src/server.ts'],
    outfile: 'dist/server.js',
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: false,
    sourcemap: true, // error messages point to the source
    // PGlite brings files of its own, and pg only looks for the native driver
    external: ['@electric-sql/pglite', 'pg-native'],
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  });
}

if (wants('demo')) {
  await page('demo/main.tsx', 'dist/demo', ['node:*']);
  // PGlite looks for these next to the script
  const pglite = 'node_modules/@electric-sql/pglite/dist';
  for (const file of ['pglite.wasm', 'pglite.data', 'initdb.wasm']) copyFileSync(`${pglite}/${file}`, `dist/demo/assets/${file}`);
}
