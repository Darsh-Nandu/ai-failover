import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

/** Writes `dist`: one JavaScript file and one file of types for each source file. */
process.chdir(import.meta.dirname);
rmSync('dist', { recursive: true, force: true });
execFileSync('../../node_modules/.bin/tsc', ['-p', 'tsconfig.build.json'], { stdio: 'inherit' });
// TypeScript only rewrites the imports in the JavaScript, and older versions trip over .ts in types
for (const file of globSync('dist/**/*.d.ts')) {
  writeFileSync(file, readFileSync(file, 'utf8').replace(/(from '\.{1,2}\/[^']+)\.ts'/g, "$1.js'"));
}
