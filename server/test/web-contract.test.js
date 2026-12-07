/**
 * The web bundle may only call endpoints the backend really serves.
 *
 * Scans web/src for API paths (api.get/post/put/patch/del calls, hrefs and
 * module route tables), normalises `${...}` path segments to ":id", and
 * checks each one against the real Fastify app: an existing route answers
 * 401/403/400 to an anonymous request, a missing one hits the 404 handler.
 * Also checks that each core path is listed in docs/API.md.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTestApp } from './fakes.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const webSrc = path.join(root, 'web/src');

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.(js|jsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Normalise a literal into "/api/..." with ":id" params, or null. */
function normalise(raw, pluginId) {
  let s = raw;
  if (pluginId) s = s.replaceAll('${plugin.apiBase}', `/api/plugins/${pluginId}`);
  s = s.replace(/\$\{app\.plugins\.apiBase\('([a-z-]+)'\)\}/g, '/api/plugins/$1');
  s = s.replace(/\/\$\{[^}]+\}(?=\/|$|\?|\$)/g, '/:id');
  const cut = s.search(/\$\{|\?/);
  if (cut >= 0) s = s.slice(0, cut);
  s = s.replace(/\/$/, '');
  if (!/^\/(api|auth)\//.test(s)) return null;
  if (s === '/api/plugins/:id') return null; // the registry's apiBase fallback, not a call
  return s;
}

function collect() {
  const found = new Map(); // path -> Set(methods)
  const add = (p, method) => {
    if (!p) return;
    if (!found.has(p)) found.set(p, new Set());
    found.get(p).add(method);
  };
  for (const file of walk(webSrc)) {
    const text = fs.readFileSync(file, 'utf8');
    const pluginId = /web\/src\/plugins\/([a-z-]+)\//.exec(file.replaceAll('\\', '/'))?.[1];
    const re = /(['`])((?:\$\{[^}]*\}|(?!\1)[^\n\\])*?)\1/g;
    let m;
    while ((m = re.exec(text))) {
      const lit = m[2];
      const before = text.slice(Math.max(0, m.index - 30), m.index);
      const call = /api\.(get|post|put|patch|del)\(\s*$/.exec(before)?.[1];
      const method = call ? (call === 'del' ? 'DELETE' : call.toUpperCase()) : 'ANY';
      if (lit.includes('/api/') || lit.includes('/auth/') || lit.includes('${plugin.apiBase}') || lit.includes('${app.plugins.apiBase(')) {
        add(normalise(lit, pluginId), method);
      } else if (pluginId && /^\/[a-z][a-z0-9-]*(?:\/(?::[a-zA-Z]+|[a-z0-9-]+))*$/.test(lit) && text.includes('ROUTES')) {
        // Module route table entries, e.g. '/pcs/:pcId/wake'.
        add(`/api/plugins/${pluginId}${lit.replace(/:[a-zA-Z]+/g, ':id')}`, 'ANY');
      }
    }
  }
  return found;
}

test('every endpoint the web app uses exists on the backend', async () => {
  const t = await buildTestApp();
  try {
    const found = collect();
    assert.ok(found.size >= 30, `expected to find the web app's endpoints, got ${found.size}`);
    const missing = [];
    for (const [p, methods] of found) {
      const url = p.replace(/:id/g, '1');
      const tryMethods = methods.has('ANY') && methods.size === 1 ? ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] : [...methods].filter((x) => x !== 'ANY');
      let ok = false;
      for (const method of tryMethods) {
        const res = await t.app.inject({ method, url, payload: ['POST', 'PUT', 'PATCH'].includes(method) ? {} : undefined });
        const body = res.headers['content-type']?.includes('json') ? res.json() : {};
        const notFoundHandler = res.statusCode === 404 && body.message === 'Not found.';
        if (!notFoundHandler) {
          ok = true;
          if (methods.has('ANY')) break;
        } else if (!methods.has('ANY')) {
          missing.push(`${method} ${p}`);
        }
      }
      if (!ok && methods.has('ANY')) missing.push(`ANY ${p}`);
    }
    assert.deepEqual(missing, [], `web calls endpoints the server does not serve:\n${missing.join('\n')}`);
  } finally {
    await t.app.close();
  }
});

test('core endpoints used by the web app are documented in docs/API.md', () => {
  const doc = fs.readFileSync(path.join(root, 'docs/API.md'), 'utf8');
  const documented = [...doc.matchAll(/`((?:\/[A-Za-z0-9:_-]+)+)/g)].map((m) => m[1].replace(/:[A-Za-z]+/g, ':id'));
  const undocumented = [];
  for (const p of collect().keys()) {
    const rel = p.replace(/^\/api\/admin/, '').replace(/^\/api\/plugins\/[a-z-]+/, '');
    const candidates = [p, rel, p.replace(/^\/api/, '')].map((c) => new RegExp(`^${c.replace(/:id/g, '[^/]+')}$`));
    const hit = documented.some((d) => candidates.some((re) => re.test(d)));
    if (!hit) undocumented.push(p);
  }
  assert.deepEqual(undocumented, [], `endpoints missing from docs/API.md:\n${undocumented.join('\n')}`);
});
