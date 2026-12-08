/**
 * Phase 5 deployment files: runbook coverage, systemd paths, env generator.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { trustProxySetting } from '../src/app.js';
import { loadConfig } from '../src/core/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const envExample = read('.env.example');
const runbook = read('docs/RUNBOOK.md');

test('TRUST_PROXY accepts booleans, hop counts and address lists', () => {
  assert.equal(trustProxySetting('true'), true);
  assert.equal(trustProxySetting('false'), false);
  assert.equal(trustProxySetting('2'), 2);
  assert.equal(trustProxySetting('loopback'), 'loopback');
  assert.equal(trustProxySetting('127.0.0.1,10.0.0.5'), '127.0.0.1,10.0.0.5');
});

test('the runbook explains every placeholder', () => {
  const placeholders = new Set([
    ...envExample.matchAll(/YOUR_[A-Z0-9_]+/g),
    ...read('agent/agent.config.example.json').matchAll(/YOUR_[A-Z0-9_]+/g),
    ...read('deploy/newt.service').matchAll(/YOUR_[A-Z0-9_]+/g),
  ].map((m) => m[0]));
  assert.ok(placeholders.size >= 15);
  for (const p of placeholders) assert.ok(runbook.includes(p), `${p} is not covered in docs/RUNBOOK.md`);
});

test('the runbook covers the four required parts', () => {
  for (const s of ['Part 1. OPNsense', 'Part 2. Linux portal server', 'Part 3. Windows 11 gaming PCs', 'Part 4. End-to-end verification']) {
    assert.ok(runbook.includes(`## ${s}`), s);
  }
  for (const needle of ['10.10.50.254/32', 'Proxy ARP', 'os-wol', 'Services: Wake on LAN', 'powercfg -h off', 'install-agent.ps1', 'setup-firewall.ps1',
    '-Mode SelfTest', '/auth/google/callback', 'Full (strict)', 'BOOKING_OVERLAP', 'pfctl -t tcn_pc_pc10 -T show']) {
    assert.ok(runbook.includes(needle), needle);
  }
  // Every Proxy ARP block printed by config:check is in the runbook.
  for (const b of loadConfigFromExample().derived.peerPoolCidrs) assert.ok(runbook.includes(b), b);
});

function loadConfigFromExample(overrides = {}) {
  const env = {};
  for (const line of envExample.split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  return loadConfig({
    env: {
      ...env,
      NODE_ENV: 'test',
      APP_TIMEZONE: 'Europe/Berlin',
      SESSION_SECRET: 'x'.repeat(64),
      APP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      AGENT_SHARED_SECRET: 'a'.repeat(64),
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
      BOOTSTRAP_ADMIN_EMAILS: 'admin@example.com',
      OPNSENSE_URL: 'https://192.0.2.1',
      OPNSENSE_API_KEY: 'k',
      OPNSENSE_API_SECRET: 's',
      OPNSENSE_CA_FILE: '',
      OPNSENSE_WG_SERVER_UUID: '11111111-2222-3333-4444-555555555555',
      WG_ENDPOINT_HOST: 'vpn.example.com',
      WG_SERVER_PUBLIC_KEY: Buffer.alloc(32, 1).toString('base64'),
      BACKEND_SERVER_IP: '192.168.10.5',
      SUNSHINE_DEFAULT_USERNAME: 'sun',
      SUNSHINE_DEFAULT_PASSWORD: 'pw',
      PLUGIN_WOL_POWER_OPNSENSE_WOL_INTERFACE: 'opt2',
      DATABASE_PATH: ':memory:',
      ...overrides,
    },
  });
}

test('systemd unit matches the env template paths', () => {
  const unit = read('deploy/systemd/tcnical-play.service');
  const dbDir = path.dirname(envExample.match(/^DATABASE_PATH=(.*)$/m)[1]);
  const backupDir = envExample.match(/^DATABASE_BACKUP_DIR=(.*)$/m)[1];
  assert.match(unit, new RegExp(`ReadWritePaths=.*${dbDir}`));
  assert.match(unit, new RegExp(`ReadWritePaths=.*${backupDir}`));
  assert.match(unit, /EnvironmentFile=\/etc\/tcnical-play\/tcnical-play\.env/);
  assert.match(unit, /WorkingDirectory=\/opt\/tcnical-play\/current\/server/);
  assert.match(unit, /RestartPreventExitStatus=78/);
  assert.match(envExample, /^WEB_DIST_DIR=\.\.\/web\/dist$/m);
  assert.match(envExample, /^HOST=127\.0\.0\.1$/m);
});

test('deploy files contain no secrets', () => {
  for (const f of ['deploy/systemd/tcnical-play.service', 'deploy/newt.service', 'deploy/generate-env.sh', 'deploy/install-portal.sh', 'scripts/package-release.sh']) {
    const src = read(f);
    assert.ok(!/^(NEWT_SECRET|SESSION_SECRET|APP_ENCRYPTION_KEY|AGENT_SHARED_SECRET|GOOGLE_CLIENT_SECRET|OPNSENSE_API_SECRET)=(?!YOUR_)/m.test(src), f);
  }
});

test('generate-env.sh fills generated secrets and keeps the rest as placeholders', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcnical-env-'));
  const target = path.join(dir, 'tcnical-play.env');
  try {
    execFileSync('bash', [path.join(root, 'deploy/generate-env.sh'), target], { stdio: 'pipe' });
    const out = fs.readFileSync(target, 'utf8');
    const get = (k) => out.match(new RegExp(`^${k}=(.*)$`, 'm'))[1];
    assert.equal(Buffer.from(get('APP_ENCRYPTION_KEY'), 'base64').length, 32);
    assert.match(get('AGENT_SHARED_SECRET'), /^[0-9a-f]{64}$/);
    assert.ok(get('SESSION_SECRET').length >= 60);
    assert.equal(get('GOOGLE_CLIENT_SECRET'), 'YOUR_GOOGLE_CLIENT_SECRET');
    // 0600, or 0640 root:tcnical when run as root on a host with the tcnical group.
    assert.equal((fs.statSync(target).mode & 0o027), 0, 'not writable by group, no access for others');
    // Same line count as the template: nothing dropped.
    assert.equal(out.split('\n').length, envExample.split('\n').length);
    // A second run never overwrites.
    const again = execFileSync('bash', [path.join(root, 'deploy/generate-env.sh'), target], { encoding: 'utf8' });
    assert.match(again, /already exists/);
    assert.equal(fs.readFileSync(target, 'utf8'), out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
