// Turns a challenge page (HTML plus local scripts, styles and images) into the single
// self-contained HTML file the admin console encrypts and uploads.
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const SDK_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

/** The server refuses bundles above this (server/src/rpc/adminChallenges.ts). */
export const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;

const ASSET_LOADERS = /** @type {const} */ ({
  '.png': 'dataurl',
  '.jpg': 'dataurl',
  '.jpeg': 'dataurl',
  '.gif': 'dataurl',
  '.webp': 'dataurl',
  '.svg': 'dataurl',
  '.mp3': 'dataurl',
  '.m4a': 'dataurl',
  '.wav': 'dataurl',
  '.woff2': 'dataurl',
  '.json': 'json',
  '.txt': 'text',
});

/** @param {string} entry @param {'js' | 'css'} kind */
async function bundle(entry, kind) {
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    outfile: `bundle.${kind}`,
    minify: true,
    format: kind === 'js' ? 'iife' : undefined,
    target: ['safari17'],
    loader: ASSET_LOADERS,
    alias: { '@greed-island/challenge-sdk': resolve(SDK_DIR, 'index.ts') },
    logLevel: 'silent',
  });
  const file = result.outputFiles.find((f) => f.path.endsWith(kind === 'js' ? '.js' : '.css'));
  return file ? file.text : '';
}

/** Keeps inlined code from closing its own tag. @param {string} code @param {string} tag */
function escapeClose(code, tag) {
  return code.replace(new RegExp(`</(${tag})`, 'gi'), '<\\/$1');
}

const isRemote = (/** @type {string} */ url) => /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(url);
const isInline = (/** @type {string} */ url) => /^(?:data|blob):/i.test(url) || url.startsWith('#');

/**
 * @param {string} htmlPath
 * @param {{ mock?: boolean }} [options]
 * @returns {Promise<{ html: string, bytes: number, sha256: string }>}
 */
export async function buildBundle(htmlPath, options = {}) {
  const dir = dirname(resolve(htmlPath));
  let html = await readFile(htmlPath, 'utf8');

  const scripts = [
    ...html.matchAll(/<script\b([^>]*)\bsrc=["']([^"']+)["']([^>]*)>\s*<\/script>/gi),
  ];
  for (const m of scripts) {
    const src = m[2] ?? '';
    if (isRemote(src))
      throw new Error(`remote script ${src}: bundles run offline, include it locally`);
    const code = await bundle(resolve(dir, src), 'js');
    html = html.replace(m[0], () => `<script>${escapeClose(code, 'script')}</script>`);
  }

  const links = [...html.matchAll(/<link\b[^>]*\brel=["']stylesheet["'][^>]*>/gi)];
  for (const m of links) {
    const href = /\bhref=["']([^"']+)["']/i.exec(m[0])?.[1] ?? '';
    if (isRemote(href)) throw new Error(`remote stylesheet ${href}: bundles run offline`);
    const css = await bundle(resolve(dir, href), 'css');
    html = html.replace(m[0], () => `<style>${escapeClose(css, 'style')}</style>`);
  }

  // Images and media referenced straight from the HTML.
  const assets = [...html.matchAll(/\b(src|poster)=["']([^"']+)["']/gi)];
  for (const m of assets) {
    const url = m[2] ?? '';
    if (isInline(url)) continue;
    if (isRemote(url)) throw new Error(`remote asset ${url}: bundles run offline`);
    const path = resolve(dir, url);
    const ext = /** @type {keyof typeof ASSET_LOADERS} */ (
      path.slice(path.lastIndexOf('.')).toLowerCase()
    );
    if (ASSET_LOADERS[ext] !== 'dataurl') throw new Error(`cannot inline ${url}`);
    const data = await readFile(path);
    const mime = MIME[ext] ?? 'application/octet-stream';
    html = html.replace(m[0], () => `${m[1]}="data:${mime};base64,${data.toString('base64')}"`);
  }

  if (options.mock) {
    const mock = await bundle(resolve(SDK_DIR, 'mock-entry.ts'), 'js');
    const tag = `<script>${escapeClose(mock, 'script')}</script>`;
    html = /<head[^>]*>/i.test(html)
      ? html.replace(/<head[^>]*>/i, (h) => `${h}${tag}`)
      : tag + html;
  }

  const buf = Buffer.from(html, 'utf8');
  if (buf.length > MAX_BUNDLE_BYTES) {
    throw new Error(`bundle is ${buf.length} bytes; the limit is ${MAX_BUNDLE_BYTES}`);
  }
  return { html, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
}

/** @type {Record<string, string>} */
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.woff2': 'font/woff2',
};
