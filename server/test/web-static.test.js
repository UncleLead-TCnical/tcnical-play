/**
 * Web app delivery: pre-compressed files, cache headers, and no index.html
 * in place of a missing asset.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { buildTestApp } from './fakes.js';

const JS = 'console.log("tcnical");'.repeat(50);
const HTML = '<!doctype html><title>tcnical Play</title>';

async function setup(tc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcn-web-'));
  fs.mkdirSync(path.join(dir, 'assets'));
  for (const [rel, body] of [['index.html', HTML], ['assets/index-abc123.js', JS], ['favicon.svg', '<svg/>']]) {
    fs.writeFileSync(path.join(dir, rel), body);
    fs.writeFileSync(path.join(dir, `${rel}.br`), zlib.brotliCompressSync(body));
    fs.writeFileSync(path.join(dir, `${rel}.gz`), zlib.gzipSync(body));
  }
  const t = await buildTestApp({ env: { WEB_DIST_DIR: dir } });
  tc.after(async () => {
    await t.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return (url, encoding) => t.app.inject({ method: 'GET', url, headers: encoding ? { 'accept-encoding': encoding } : {} });
}

test('assets are served compressed, cached for good, and vary by encoding', async (tc) => {
  const get = await setup(tc);
  const br = await get('/assets/index-abc123.js', 'gzip, deflate, br');
  assert.equal(br.statusCode, 200);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.match(br.headers['content-type'], /javascript/);
  assert.match(br.headers.vary, /accept-encoding/i);
  assert.equal(br.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(zlib.brotliDecompressSync(br.rawPayload).toString(), JS);
  const gz = await get('/assets/index-abc123.js', 'gzip');
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(gz.rawPayload).toString(), JS);
  const plain = await get('/assets/index-abc123.js');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.body, JS);
});

test('HTML is reused only briefly, on / and on deep links', async (tc) => {
  const get = await setup(tc);
  for (const url of ['/', '/book', '/admin/pcs']) {
    const res = await get(url, 'br');
    assert.equal(res.statusCode, 200, url);
    assert.match(res.headers['content-type'], /text\/html/, url);
    assert.equal(res.headers['cache-control'], 'public, max-age=300, stale-while-revalidate=3300', url);
    assert.equal(zlib.brotliDecompressSync(res.rawPayload).toString(), HTML, url);
  }
});

test('a missing asset is a 404, never index.html; API 404s stay JSON', async (tc) => {
  const get = await setup(tc);
  for (const url of ['/assets/index-old999.js', '/api/nope']) {
    const res = await get(url, 'br');
    assert.equal(res.statusCode, 404, url);
    assert.equal(res.json().error, 'NOT_FOUND', url);
    assert.doesNotMatch(String(res.headers['cache-control'] ?? ''), /immutable/, url);
  }
});
