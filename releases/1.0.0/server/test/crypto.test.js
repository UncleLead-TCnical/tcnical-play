import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decryptSecret, encryptSecret, generatePresharedKey, generateWireGuardKeyPair, signAgentRequest, verifyAgentSignature, wireGuardPublicKey,
} from '../src/core/crypto.js';

const KEY = Buffer.alloc(32, 9).toString('base64');

test('AES-GCM round trip bound to purpose', () => {
  const enc = encryptSecret('hunter2', KEY, 'pcs.sunshine_password');
  assert.match(enc, /^v1:/);
  assert.equal(decryptSecret(enc, KEY, 'pcs.sunshine_password'), 'hunter2');
  assert.throws(() => decryptSecret(enc, KEY, 'pcs.agent_token'));
});

test('WireGuard keys look like wg genkey output and derive correctly', () => {
  const { privateKey, publicKey } = generateWireGuardKeyPair();
  assert.equal(Buffer.from(privateKey, 'base64').length, 32);
  assert.equal(privateKey.length, 44);
  assert.equal(wireGuardPublicKey(privateKey), publicKey);
  assert.equal(Buffer.from(generatePresharedKey(), 'base64').length, 32);
});

test('agent HMAC signatures verify and expire', () => {
  const headers = signAgentRequest({ secret: 's3cret', method: 'POST', path: '/session/start', body: '{"a":1}' });
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  assert.ok(verifyAgentSignature({ secret: 's3cret', method: 'POST', path: '/session/start', body: '{"a":1}', headers: lower }));
  assert.ok(!verifyAgentSignature({ secret: 's3cret', method: 'POST', path: '/session/start', body: '{"a":2}', headers: lower }));
  assert.ok(!verifyAgentSignature({ secret: 'other', method: 'POST', path: '/session/start', body: '{"a":1}', headers: lower }));
  assert.ok(
    !verifyAgentSignature({ secret: 's3cret', method: 'POST', path: '/session/start', body: '{"a":1}', headers: lower, now: Date.now() + 120_000 }),
  );
});
