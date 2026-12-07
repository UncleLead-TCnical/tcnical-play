import test from 'node:test';
import assert from 'node:assert/strict';
import { WebPluginRegistry } from '../../web/src/core/pluginRegistry.js';

const manifest = [
  {
    id: 'wol-power', name: 'Power', apiBase: '/api/plugins/wol-power',
    adminTabs: [{ id: 'power', label: 'Power Controls', order: 30, roles: ['admin'] }],
    fleetCardActions: [{ id: 'wake', label: 'Wake PC', order: 10, roles: ['admin', 'member'] }],
    sessionPanels: [], userMenuItems: [],
  },
  {
    id: 'playtime-quota', name: 'Playtime', apiBase: '/api/plugins/playtime-quota',
    adminTabs: [{ id: 'quotas', label: 'Quotas', order: 20, roles: ['admin'] }],
    fleetCardActions: [], sessionPanels: [{ id: 'remaining', label: 'Time left today', roles: ['member', 'admin'] }], userMenuItems: [],
  },
];

test('slots resolve only when server and web agree, in order', () => {
  const reg = new WebPluginRegistry();
  const PowerTab = () => null;
  const QuotaTab = () => null;
  reg.register({
    id: 'wol-power',
    slots: {
      adminTabs: { power: { component: PowerTab } },
      fleetCardActions: { wake: { handler: () => 'woke', isVisible: (pc) => pc.status === 'sleeping' } },
    },
  });
  reg.register({ id: 'playtime-quota', slots: { adminTabs: { quotas: { component: QuotaTab } } } });
  reg.setManifest(manifest);
  assert.deepEqual(reg.slot('adminTabs').map((t) => t.key), ['playtime-quota:quotas', 'wol-power:power']);
  assert.equal(reg.slot('fleetCardActions', { status: 'sleeping' }).length, 1);
  assert.equal(reg.slot('fleetCardActions', { status: 'available' }).length, 0);
  assert.deepEqual(reg.missingImplementations(), ['playtime-quota:sessionPanels.remaining']);
  reg.setManifest(manifest.slice(1));
  assert.equal(reg.isActive('wol-power'), false);
  assert.deepEqual(reg.slot('adminTabs').map((t) => t.key), ['playtime-quota:quotas']);
});

test('register validates ids and slot names', () => {
  const reg = new WebPluginRegistry();
  assert.throws(() => reg.register({ id: 'Bad' }), /kebab-case/);
  assert.throws(() => reg.register({ id: 'x', slots: { sidebar: {} } }), /unknown slot/);
  assert.throws(() => reg.register({ id: 'y', slots: { adminTabs: { t: {} } } }), /component or handler/);
});

test('subscribers hear manifest changes', () => {
  const reg = new WebPluginRegistry();
  let calls = 0;
  const off = reg.subscribe(() => { calls += 1; });
  reg.setManifest([]);
  off();
  reg.setManifest([]);
  assert.equal(calls, 1);
});
