/**
 * Contract between the server plugins' `ui` blocks and the web halves:
 * every slot a built-in server module declares must have a web implementation,
 * and every web implementation must match a declared slot.
 */
import { expect, test } from 'vitest';
import { webPlugins, SLOT_NAMES } from '../src/core/pluginRegistry.js';
import '../src/plugins/index.js';
import { builtInPlugins } from '../../server/src/plugins/index.js';

test('every server-declared UI slot has a web implementation and vice versa', () => {
  const declared = new Set();
  for (const p of builtInPlugins) {
    for (const slot of SLOT_NAMES) {
      for (const item of p.ui?.[slot] ?? []) declared.add(`${p.id}:${slot}.${item.id}`);
    }
  }
  const implemented = new Set();
  for (const [id, mod] of webPlugins.modules) {
    for (const [slot, items] of Object.entries(mod.slots)) {
      for (const itemId of Object.keys(items)) implemented.add(`${id}:${slot}.${itemId}`);
    }
  }
  expect([...declared].filter((k) => !implemented.has(k))).toEqual([]);
  expect([...implemented].filter((k) => !declared.has(k))).toEqual([]);
  expect(declared.size).toBeGreaterThan(0);
});
