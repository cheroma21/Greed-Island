import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildBundle } from '../bin/bundler.mjs';

async function page(files: Record<string, string | Buffer>) {
  const dir = await mkdtemp(join(tmpdir(), 'gi-bundle-'));
  for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
  return join(dir, 'index.html');
}

describe('buildBundle', () => {
  it('inlines scripts, styles and images into one file', async () => {
    const entry = await page({
      'index.html':
        '<html><head><link rel="stylesheet" href="a.css"></head><body>' +
        '<img src="dot.png"><script type="module" src="main.ts"></script></body></html>',
      'a.css': 'body { color: red }',
      'main.ts':
        "import { GI } from '@greed-island/challenge-sdk';\nconst s: string = '</script>';\nconsole.log(s, GI.isAvailable());",
      'dot.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    const out = await buildBundle(entry);
    expect(out.html).not.toMatch(/src="main\.ts"|href="a\.css"|src="dot\.png"/);
    expect(out.html).toContain('<style>body{color:red}');
    expect(out.html).toContain('src="data:image/png;base64,');
    expect(out.html).toContain('<\\/script>');
    expect(out.html.match(/<\/script>/g)).toHaveLength(1);
    expect(out.sha256).toBe(createHash('sha256').update(out.html).digest('hex'));
    expect(out.bytes).toBe(Buffer.byteLength(out.html));
  });

  it('refuses remote resources, since bundles run offline', async () => {
    const entry = await page({
      'index.html': '<script src="https://example.com/x.js"></script>',
    });
    await expect(buildBundle(entry)).rejects.toThrow(/offline/);
  });

  it('adds the development bridge only when asked', async () => {
    const entry = await page({ 'index.html': '<html><head></head><body></body></html>' });
    expect((await buildBundle(entry)).html).not.toContain('__giMock');
    expect((await buildBundle(entry, { mock: true })).html).toContain('__giMock');
  });
});
