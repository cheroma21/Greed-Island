// Bundles src/main.ts into the single JS file Nakama loads (build/index.js).
//
// Nakama's JS runtime (goja) has two requirements that shape this build:
//  1. InitModule must be a global, top-level function.
//  2. Functions passed to initializer.register* are resolved by identifier, so they
//     must be top-level declarations too: no closures, no `module.fn` references.
// ESM output from esbuild keeps every bundled function at the top level with no
// wrapper, so both hold. We then strip the trailing `export {}` statement that
// goja would reject.
import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';

const outfile = 'build/index.js';
const { version } = JSON.parse(await readFile('package.json', 'utf8'));

await build({
  entryPoints: ['src/main.ts'],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2017',
  minify: false,
  treeShaking: true,
  legalComments: 'none',
  define: {
    __SERVER_VERSION__: JSON.stringify(version),
  },
  logLevel: 'info',
});

const code = await readFile(outfile, 'utf8');
const stripped = code.replace(/^export\s*\{[^}]*\};?\s*$/gm, '');
if (!/^function InitModule\(/m.test(stripped)) {
  throw new Error('build: InitModule is not a top-level function in the bundle');
}
await writeFile(outfile, stripped);
