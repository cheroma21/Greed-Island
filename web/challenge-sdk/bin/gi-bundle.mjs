#!/usr/bin/env node
// Usage: gi-bundle <page.html> [--out bundle.html] [--mock]
//   --mock  adds the development bridge so the bundle runs in a desktop browser.
//           Never upload a --mock build.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { buildBundle } from './bundler.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { out: { type: 'string' }, mock: { type: 'boolean', default: false } },
});
const entry = positionals[0];
if (!entry) {
  console.error('usage: gi-bundle <page.html> [--out bundle.html] [--mock]');
  process.exit(2);
}
try {
  const out =
    values.out ?? entry.replace(/\.html?$/i, '') + (values.mock ? '.dev.html' : '.bundle.html');
  const result = await buildBundle(entry, { mock: values.mock });
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, result.html);
  console.log(
    `${out}: ${result.bytes} bytes, sha256 ${result.sha256}${values.mock ? ' (mock build: do not upload)' : ''}`,
  );
} catch (e) {
  console.error(`gi-bundle: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
