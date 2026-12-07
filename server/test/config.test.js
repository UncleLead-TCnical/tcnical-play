import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, ConfigError } from '../src/core/config.js';
import { validEnv } from './helpers.js';

test('defaults describe the shared 10.10.50.0/24 plan', () => {
  const c = loadConfig({ env: validEnv() });
  assert.equal(c.APP_URL, 'https://play.tcnical.com');
  assert.equal(c.GOOGLE_CALLBACK_URL, 'https://play.tcnical.com/auth/google/callback');
  assert.equal(c.WG_GATEWAY, '10.10.50.1');
  assert.equal(c.WG_LISTEN_PORT, 51821);
  assert.equal(c.derived.peerPoolSize, 151);
  assert.equal(c.derived.pcRangeSize, 90);
  assert.deepEqual(c.SESSION_WARNING_MINUTES, [10, 5, 1]);
  assert.ok(Object.isFrozen(c));
});

test('overlapping pools are rejected', () => {
  assert.throws(() => loadConfig({ env: validEnv({ PC_IP_RANGE_END: '10.10.50.120' }) }), /overlaps/);
});

test('tunnel address may not equal gateway or sit in the pool', () => {
  assert.throws(() => loadConfig({ env: validEnv({ WG_TUNNEL_ADDRESS: '10.10.50.1' }) }), ConfigError);
  assert.throws(() => loadConfig({ env: validEnv({ WG_TUNNEL_ADDRESS: '10.10.50.150' }) }), /peer pool/);
});

test('backend server must live outside the gaming subnet', () => {
  assert.throws(() => loadConfig({ env: validEnv({ BACKEND_SERVER_IP: '10.10.50.5' }) }), /separate server/);
});

test('production refuses placeholders', () => {
  const err = (() => {
    try {
      loadConfig({ env: validEnv({ NODE_ENV: 'production' }) });
    } catch (e) {
      return e;
    }
    return null;
  })();
  assert.ok(err instanceof ConfigError);
  assert.ok(err.problems.some((p) => p.startsWith('GOOGLE_CLIENT_ID')));
  assert.ok(err.problems.some((p) => p.startsWith('OPNSENSE_URL')));
  assert.ok(err.problems.some((p) => p.startsWith('AGENT_SHARED_SECRET')));
});

test('callback must share the app origin', () => {
  assert.throws(
    () => loadConfig({ env: validEnv({ GOOGLE_CALLBACK_URL: 'https://evil.example/auth/google/callback' }) }),
    /must match APP_URL/,
  );
});
