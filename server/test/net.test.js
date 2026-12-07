import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cidrContains, firstFreeIp, intToIp, ipInRange, ipToInt, isIPv4, normalizeMac, parseCidr, rangeToCidrs, rangesOverlap,
} from '../src/core/net.js';

test('ipv4 parsing round-trips', () => {
  assert.equal(isIPv4('10.10.50.10'), true);
  assert.equal(isIPv4('10.10.50.256'), false);
  assert.equal(isIPv4('010.10.50.1'), false);
  assert.equal(intToIp(ipToInt('10.10.50.250')), '10.10.50.250');
});

test('shared /24 layout', () => {
  const s = parseCidr('10.10.50.0/24');
  assert.equal(s.networkIp, '10.10.50.0');
  assert.equal(s.broadcastIp, '10.10.50.255');
  assert.ok(cidrContains('10.10.50.0/24', '10.10.50.100'));
  assert.ok(!cidrContains('10.10.50.0/24', '10.10.51.1'));
  assert.ok(ipInRange('10.10.50.150', '10.10.50.100', '10.10.50.250'));
  assert.ok(!rangesOverlap('10.10.50.10', '10.10.50.99', '10.10.50.100', '10.10.50.250'));
});

test('peer pool splits into the Proxy ARP CIDR blocks', () => {
  assert.deepEqual(rangeToCidrs('10.10.50.100', '10.10.50.250'), [
    '10.10.50.100/30', '10.10.50.104/29', '10.10.50.112/28', '10.10.50.128/26',
    '10.10.50.192/27', '10.10.50.224/28', '10.10.50.240/29', '10.10.50.248/31', '10.10.50.250/32',
  ]);
  assert.deepEqual(rangeToCidrs('10.10.50.0', '10.10.50.255'), ['10.10.50.0/24']);
});

test('firstFreeIp skips used addresses', () => {
  assert.equal(firstFreeIp('10.10.50.100', '10.10.50.102', ['10.10.50.100']), '10.10.50.101');
  assert.equal(firstFreeIp('10.10.50.100', '10.10.50.100', ['10.10.50.100']), null);
});

test('MAC normalisation', () => {
  assert.equal(normalizeMac('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
  assert.equal(normalizeMac('aabbccddeeff'), 'AA:BB:CC:DD:EE:FF');
  assert.throws(() => normalizeMac('aa:bb:cc'));
});
