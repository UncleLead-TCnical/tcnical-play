import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import Fastify from 'fastify';
import { PluginRegistry, PluginState } from '../src/core/plugins/registry.js';
import { definePlugin, PluginDefinitionError } from '../src/core/plugins/definePlugin.js';
import { HookVetoError } from '../src/core/plugins/hooks.js';
import { freshDb, PLUGIN_MIGRATIONS } from './helpers.js';

function makeRegistry(opts = {}) {
  const db = opts.db ?? freshDb({ plugins: false });
  return new PluginRegistry({ db, hookTimeoutMs: 200, ...opts });
}

test('definePlugin rejects bad definitions early', () => {
  assert.throws(() => definePlugin({ id: 'Bad_Id', name: 'x', version: '1.0.0' }), PluginDefinitionError);
  assert.throws(() => definePlugin({ id: 'ok', name: 'x', version: '1' }), /semver/);
  assert.throws(() => definePlugin({ id: 'ok', name: 'x', version: '1.0.0', hooks: { onSesionStart() {} } }), /unknown hook/);
  assert.throws(() => definePlugin({ id: 'ok', name: 'x', version: '1.0.0', jobs: [{ name: 'j', intervalMs: 10, run() {} }] }), /intervalMs/);
  const p = definePlugin({ id: 'playtime-quota', name: 'Q', version: '1.0.0' });
  assert.equal(p.envPrefix, 'PLUGIN_PLAYTIME_QUOTA_');
  assert.equal(p.tablePrefix, 'playtime_quota_');
});

test('plugins load in dependency order, then priority', async () => {
  const calls = [];
  const reg = makeRegistry();
  const mk = (id, extra = {}) =>
    reg.register({ id, name: id, version: '1.0.0', hooks: { onRegister: () => calls.push(id) }, ...extra });
  mk('zeta', { priority: 1 });
  mk('child', { dependsOn: ['base'] });
  mk('base', { priority: 50 });
  await reg.init();
  assert.deepEqual(calls, ['zeta', 'base', 'child']);
  assert.ok(reg.list().every((p) => p.state === PluginState.ACTIVE));
});

test('missing dependencies and cycles fail only the affected plugins', async () => {
  const reg = makeRegistry();
  reg.register({ id: 'needs-ghost', name: 'n', version: '1.0.0', dependsOn: ['ghost'] });
  reg.register({ id: 'a', name: 'a', version: '1.0.0', dependsOn: ['b'] });
  reg.register({ id: 'b', name: 'b', version: '1.0.0', dependsOn: ['a'] });
  reg.register({ id: 'fine', name: 'f', version: '1.0.0' });
  await reg.init();
  const byId = Object.fromEntries(reg.list().map((p) => [p.id, p]));
  assert.equal(byId['needs-ghost'].state, PluginState.FAILED);
  assert.equal(byId.a.state, PluginState.FAILED);
  assert.equal(byId.b.state, PluginState.FAILED);
  assert.equal(byId.fine.state, PluginState.ACTIVE);
  const audits = reg.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plugin.load_failed'").get().n;
  assert.ok(audits >= 3);
});

test('PLUGINS_ENABLED limits what loads', async () => {
  const reg = makeRegistry({ enabledIds: ['one'] });
  reg.register({ id: 'one', name: 'one', version: '1.0.0' });
  reg.register({ id: 'two', name: 'two', version: '1.0.0' });
  await reg.init();
  assert.equal(reg.isActive('one'), true);
  assert.equal(reg.list().find((p) => p.id === 'two').state, PluginState.NOT_LOADED);
});

test('plugin config is read from PLUGIN_<ID>_* and validated', async () => {
  const schema = z.object({
    DEFAULT_DAILY_MINUTES: z.coerce.number().int().default(180),
    WEEK_STARTS_ON: z.enum(['monday', 'sunday']).default('monday'),
  });
  let seen;
  const reg = makeRegistry({ env: { PLUGIN_PLAYTIME_QUOTA_DEFAULT_DAILY_MINUTES: '90', OTHER: 'x' } });
  reg.register({
    id: 'playtime-quota', name: 'Q', version: '1.0.0', configSchema: schema,
    hooks: { onRegister: (ctx) => { seen = ctx.config; } },
  });
  reg.register({ id: 'broken', name: 'B', version: '1.0.0', configSchema: z.object({ REQUIRED: z.string() }) });
  await reg.init();
  assert.deepEqual(seen, { DEFAULT_DAILY_MINUTES: 90, WEEK_STARTS_ON: 'monday' });
  const broken = reg.list().find((p) => p.id === 'broken');
  assert.equal(broken.state, PluginState.FAILED);
  assert.match(broken.error, /PLUGIN_BROKEN_REQUIRED/);
});

test('built-in plugin migrations run through the registry', async () => {
  const reg = makeRegistry();
  reg.register({ id: 'wol-power', name: 'WoL', version: '1.0.0', migrationsDir: PLUGIN_MIGRATIONS['wol-power'] });
  reg.register({ id: 'playtime-quota', name: 'Quota', version: '1.0.0', migrationsDir: PLUGIN_MIGRATIONS['playtime-quota'] });
  await reg.init();
  const tables = reg.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  assert.ok(tables.includes('wol_power_actions'));
  assert.ok(tables.includes('playtime_quota_daily'));
});

test('a plugin migration outside its prefix fails the plugin, not the app', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcn-mig-'));
  fs.writeFileSync(path.join(dir, '001_bad.sql'), 'CREATE TABLE sessions_shadow (id INTEGER);');
  const reg = makeRegistry();
  reg.register({ id: 'sneaky', name: 'S', version: '1.0.0', migrationsDir: dir });
  await reg.init();
  const p = reg.list()[0];
  assert.equal(p.state, PluginState.FAILED);
  assert.match(p.error, /must start with "sneaky_"/);
});

test('notify hooks are isolated: a throwing or slow plugin does not affect others', async () => {
  const got = [];
  const reg = makeRegistry();
  reg.register({ id: 'good', name: 'g', version: '1.0.0', hooks: { onSessionStart: (_ctx, p) => got.push(p.session.id) } });
  reg.register({ id: 'bad', name: 'b', version: '1.0.0', hooks: { onSessionStart: () => { throw new Error('boom'); } } });
  reg.register({ id: 'slow', name: 's', version: '1.0.0', hooks: { onSessionStart: () => new Promise((r) => setTimeout(r, 1000)) } });
  await reg.init();
  const results = await reg.emit('onSessionStart', { session: { id: 7 } });
  assert.deepEqual(got, [7]);
  const byId = Object.fromEntries(results.map((r) => [r.pluginId, r]));
  assert.equal(byId.good.ok, true);
  assert.equal(byId.bad.ok, false);
  assert.match(byId.slow.error, /timed out/);
  const failures = reg.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plugin.hook_failed'").get().n;
  assert.equal(failures, 2);
});

test('payloads are frozen copies', async () => {
  const reg = makeRegistry();
  let mutationError;
  reg.register({
    id: 'mutator', name: 'm', version: '1.0.0',
    hooks: { onSessionEnd: (_ctx, p) => { try { p.session.id = 99; } catch (e) { mutationError = e; } } },
  });
  await reg.init();
  const payload = { session: { id: 1 } };
  await reg.emit('onSessionEnd', payload);
  assert.equal(payload.session.id, 1);
  assert.ok(mutationError instanceof TypeError);
});

test('guard hooks veto in order and stop at the first veto', async () => {
  const ran = [];
  const reg = makeRegistry();
  reg.register({
    id: 'quota', name: 'q', version: '1.0.0', priority: 10,
    hooks: { beforeSessionStart: (ctx) => { ran.push('quota'); ctx.veto('Daily limit reached', { code: 'QUOTA_DAILY' }); } },
  });
  reg.register({ id: 'later', name: 'l', version: '1.0.0', priority: 20, hooks: { beforeSessionStart: () => ran.push('later') } });
  await reg.init();
  await assert.rejects(reg.guard('beforeSessionStart', {}), (err) => {
    assert.ok(err instanceof HookVetoError);
    assert.equal(err.code, 'QUOTA_DAILY');
    assert.equal(err.pluginId, 'quota');
    return true;
  });
  assert.deepEqual(ran, ['quota']);
});

test('guard failures are fail-open by default and fail-closed on request', async () => {
  const reg = makeRegistry();
  reg.register({ id: 'flaky-open', name: 'o', version: '1.0.0', hooks: { beforeBookingCreate: () => { throw new Error('db down'); } } });
  await reg.init();
  await reg.guard('beforeBookingCreate', {});

  const reg2 = makeRegistry();
  reg2.register({
    id: 'flaky-closed', name: 'c', version: '1.0.0', guardFailureMode: 'closed',
    hooks: { beforeBookingCreate: () => { throw new Error('db down'); } },
  });
  await reg2.init();
  await assert.rejects(reg2.guard('beforeBookingCreate', {}), (err) => err.code === 'PLUGIN_GUARD_ERROR');
});

test('emit/guard refuse the wrong hook kind', async () => {
  const reg = makeRegistry();
  await reg.init();
  await assert.rejects(reg.emit('beforeSessionStart', {}), /guard hook/);
  await assert.rejects(reg.guard('onSessionStart', {}), /notify hook/);
  await assert.rejects(reg.emit('onNothing', {}), /Unknown hook/);
});

test('admin disable stops hooks, cascades to dependents, and persists', async () => {
  const hits = [];
  const db = freshDb({ plugins: false });
  const reg = makeRegistry({ db });
  reg.register({ id: 'base', name: 'b', version: '1.0.0', hooks: { onPcStatusChange: () => hits.push('base') } });
  reg.register({ id: 'child', name: 'c', version: '1.0.0', dependsOn: ['base'], hooks: { onPcStatusChange: () => hits.push('child') } });
  await reg.init();
  reg.setEnabled('base', false, null);
  await reg.emit('onPcStatusChange', {});
  assert.deepEqual(hits, []);
  assert.equal(reg.isActive('child'), false);

  const reg2 = makeRegistry({ db });
  reg2.register({ id: 'base', name: 'b', version: '1.0.0' });
  reg2.register({ id: 'child', name: 'c', version: '1.0.0', dependsOn: ['base'] });
  await reg2.init();
  assert.equal(reg2.list().find((p) => p.id === 'base').state, PluginState.DISABLED);
  reg2.setEnabled('base', true, null);
  assert.equal(reg2.isActive('child'), true);
});

test('services: core and plugins provide, owners are protected', async () => {
  const reg = makeRegistry();
  reg.provideService('wireguard', { name: 'wg' });
  reg.register({
    id: 'playtime-quota', name: 'q', version: '1.0.0',
    hooks: { onRegister: (ctx) => { ctx.services.provide('quota', { remaining: () => 60 }); } },
  });
  let fromOther;
  reg.register({
    id: 'reader', name: 'r', version: '1.0.0', dependsOn: ['playtime-quota'],
    hooks: { onRegister: (ctx) => { fromOther = ctx.services.get('quota').remaining(); } },
  });
  await reg.init();
  assert.equal(fromOther, 60);
  assert.equal(reg.getService('wireguard').name, 'wg');
  assert.throws(() => reg.provideService('quota', {}, 'reader'), /already provided/);
  reg.setEnabled('playtime-quota', false);
  assert.throws(() => reg.getService('quota'), /not active/);
  assert.equal(reg.tryService('quota'), null);
});

test('kv store is namespaced per plugin', async () => {
  const reg = makeRegistry();
  let a;
  let b;
  reg.register({ id: 'a', name: 'a', version: '1.0.0', hooks: { onRegister: (ctx) => { a = ctx; } } });
  reg.register({ id: 'b', name: 'b', version: '1.0.0', hooks: { onRegister: (ctx) => { b = ctx; } } });
  await reg.init();
  a.kv.set('last_run', { at: 1 });
  a.kv.set('last_wake', 2);
  assert.deepEqual(a.kv.get('last_run'), { at: 1 });
  assert.equal(b.kv.get('last_run'), null);
  assert.deepEqual(a.kv.list('last_').map((r) => r.key), ['last_run', 'last_wake']);
  assert.equal(a.kv.delete('last_run'), true);
});

test('UI manifest exposes only active plugins and role-filtered items', async () => {
  const reg = makeRegistry();
  reg.register({
    id: 'wol-power', name: 'Power', version: '1.0.0', bookingLeadMinutes: 3,
    ui: {
      adminTabs: [{ id: 'power', label: 'Power Controls', order: 30 }],
      fleetCardActions: [{ id: 'wake', label: 'Wake PC', roles: ['admin', 'member'], endpoint: '/pcs/:pcId/wake' }],
    },
  });
  reg.register({ id: 'off', name: 'Off', version: '1.0.0', ui: { adminTabs: [{ id: 'x', label: 'X' }] } });
  await reg.init();
  reg.setEnabled('off', false);
  const member = reg.manifest('member');
  assert.equal(member.length, 1);
  assert.equal(member[0].adminTabs.length, 0);
  assert.equal(member[0].fleetCardActions[0].id, 'wake');
  assert.equal(reg.manifest('admin')[0].adminTabs[0].label, 'Power Controls');
  assert.equal(member[0].apiBase, '/api/plugins/wol-power');
  assert.equal(reg.bookingLeadMinutes(), 3);
});

test('routes mount under /api/plugins/<id> and go dark when disabled', async () => {
  const reg = makeRegistry();
  reg.register({
    id: 'hello', name: 'h', version: '1.0.0',
    routes(app) {
      app.get('/ping', async () => ({ pong: true }));
    },
  });
  await reg.init();
  const app = Fastify();
  await app.register(async (api) => reg.mountRoutes(api), { prefix: '/api' });
  await app.ready();
  let res = await app.inject({ method: 'GET', url: '/api/plugins/hello/ping' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { pong: true });
  reg.setEnabled('hello', false);
  res = await app.inject({ method: 'GET', url: '/api/plugins/hello/ping' });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().error, 'PLUGIN_INACTIVE');
  await app.close();
});

test('jobs run on the shared scheduler, never overlap, and skip when inactive', async () => {
  let runs = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  const reg = makeRegistry();
  reg.register({
    id: 'ticker', name: 't', version: '1.0.0',
    jobs: [{
      name: 'tick', intervalMs: 1000, runOnStart: true, timeoutMs: 5000,
      run: async () => {
        runs += 1;
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 30));
        concurrent -= 1;
      },
    }],
  });
  await reg.init();
  reg.startJobs();
  await Promise.all([reg.scheduler.runNow('ticker:tick'), reg.scheduler.runNow('ticker:tick')]);
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(runs >= 1);
  assert.equal(maxConcurrent, 1);
  reg.setEnabled('ticker', false);
  const before = runs;
  await reg.scheduler.runNow('ticker:tick');
  assert.equal(runs, before);
  await reg.shutdown('test');
});

test('plugin events are namespaced and handler errors are contained', async () => {
  const reg = makeRegistry();
  let received;
  reg.register({ id: 'emitter', name: 'e', version: '1.0.0', hooks: { onSessionStart: (ctx) => ctx.events.emit('woke', { pc: 1 }) } });
  reg.register({
    id: 'listener', name: 'l', version: '1.0.0',
    hooks: {
      onRegister: (ctx) => {
        ctx.events.on('emitter:woke', (p) => { received = p; });
        ctx.events.on('emitter:woke', () => { throw new Error('ignored'); });
      },
    },
  });
  await reg.init();
  await reg.emit('onSessionStart', {});
  assert.deepEqual(received, { pc: 1 });
});

test('register after init and duplicate ids are refused', async () => {
  const reg = makeRegistry();
  reg.register({ id: 'one', name: 'one', version: '1.0.0' });
  assert.throws(() => reg.register({ id: 'one', name: 'one', version: '1.0.0' }), /already registered/);
  await reg.init();
  assert.throws(() => reg.register({ id: 'two', name: 'two', version: '1.0.0' }), /before init/);
});
