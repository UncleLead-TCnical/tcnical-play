/**
 * Web-side plugin registry (framework-agnostic; the Phase 3 React app wraps it).
 *
 * The server is the source of truth for WHICH plugins are active and which
 * UI slots each one fills (GET /api/plugins/manifest, already filtered by the
 * signed-in user's role). The web bundle supplies the CODE for those slots:
 * each front-end module registers components and action handlers under the
 * same plugin id and slot ids the server plugin declared in its `ui` block.
 *
 * A slot renders only when BOTH sides agree:
 *   server manifest says plugin X is active and declares slot S
 *   AND the web bundle registered a component/handler for X:S
 * so disabling a plugin in the admin console hides its UI on the next
 * manifest refresh, with no rebuild.
 *
 * Slots
 *   adminTabs         tab in the Admin Console           component({ plugin, api, user })
 *   fleetCardActions  button on a PC Fleet card          handler({ pc, plugin, api, user }) + optional isVisible(pc, user)
 *   sessionPanels     panel in the Active Session modal  component({ session, plugin, api, user })
 *   userMenuItems     entry in the header user menu      component or handler
 *
 * Usage (Phase 3):
 *   import { webPlugins } from './core/pluginRegistry.js';
 *   import './plugins/wol-power/index.js';      // calls webPlugins.register({...})
 *   import './plugins/playtime-quota/index.js';
 *   await webPlugins.load(fetchJson);           // pulls the manifest
 *   webPlugins.slot('adminTabs')                // -> ordered, resolved items
 */

export const SLOT_NAMES = Object.freeze(['adminTabs', 'fleetCardActions', 'sessionPanels', 'userMenuItems']);
const ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export class WebPluginRegistry {
  constructor() {
    /** @type {Map<string, {id: string, slots: Record<string, Record<string, object>>}>} */
    this.modules = new Map();
    /** @type {Array<object>} server manifest */
    this.manifest = [];
    this.loaded = false;
    /** @type {Set<() => void>} */
    this.listeners = new Set();
  }

  /**
   * Register the web half of a plugin.
   * @param {object} mod
   * @param {string} mod.id same id as the server plugin
   * @param {Record<string, Record<string, object>>} [mod.slots]
   *   e.g. { adminTabs: { power: { component: PowerTab } },
   *          fleetCardActions: { wake: { handler: wakePc, isVisible: (pc) => pc.status === 'sleeping' } } }
   */
  register(mod) {
    if (!mod || typeof mod.id !== 'string' || !ID_RE.test(mod.id)) {
      throw new Error(`Web plugin id must be kebab-case, got "${mod?.id}"`);
    }
    if (this.modules.has(mod.id)) throw new Error(`Web plugin "${mod.id}" is already registered`);
    const slots = {};
    for (const [slot, items] of Object.entries(mod.slots ?? {})) {
      if (!SLOT_NAMES.includes(slot)) throw new Error(`Web plugin "${mod.id}": unknown slot "${slot}"`);
      for (const [itemId, impl] of Object.entries(items)) {
        if (!impl || (typeof impl.component !== 'function' && typeof impl.handler !== 'function')) {
          throw new Error(`Web plugin "${mod.id}" ${slot}.${itemId} needs a component or handler function`);
        }
      }
      slots[slot] = { ...items };
    }
    this.modules.set(mod.id, { id: mod.id, slots });
    this.#notify();
    return this;
  }

  /**
   * Fetch the server manifest. `fetchJson(url)` must return parsed JSON
   * (the app's API client adds credentials and CSRF headers).
   */
  async load(fetchJson) {
    const data = await fetchJson('/api/plugins/manifest');
    this.setManifest(Array.isArray(data?.plugins) ? data.plugins : []);
    return this.manifest;
  }

  /** Replace the manifest (also used by tests and SSE "plugins-changed" events). */
  setManifest(plugins) {
    this.manifest = plugins;
    this.loaded = true;
    this.#notify();
  }

  isActive(pluginId) {
    return this.manifest.some((p) => p.id === pluginId);
  }

  /** API base for a plugin, e.g. "/api/plugins/wol-power". */
  apiBase(pluginId) {
    return this.manifest.find((p) => p.id === pluginId)?.apiBase ?? `/api/plugins/${pluginId}`;
  }

  /**
   * Resolve a slot into renderable items, ordered by `order` then label.
   * Each item = server metadata (id, label, icon, order, roles, endpoint...)
   * merged with the web implementation (component / handler / isVisible),
   * plus `pluginId` and `key` ("<pluginId>:<itemId>").
   * @param {string} slot
   * @param {object} [context] passed to isVisible(context) when present
   */
  slot(slot, context) {
    if (!SLOT_NAMES.includes(slot)) throw new Error(`Unknown slot "${slot}"`);
    const out = [];
    for (const plugin of this.manifest) {
      const impls = this.modules.get(plugin.id)?.slots?.[slot] ?? {};
      for (const meta of plugin[slot] ?? []) {
        const impl = impls[meta.id];
        if (!impl) continue;
        if (context !== undefined && typeof impl.isVisible === 'function' && !impl.isVisible(context)) continue;
        out.push({ ...meta, ...impl, pluginId: plugin.id, pluginName: plugin.name, key: `${plugin.id}:${meta.id}` });
      }
    }
    return out.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || String(a.label).localeCompare(String(b.label)));
  }

  /** Subscribe to changes (React: useSyncExternalStore). Returns an unsubscribe fn. */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Items the server declared but the web bundle does not implement (shown in admin diagnostics). */
  missingImplementations() {
    const missing = [];
    for (const plugin of this.manifest) {
      for (const slot of SLOT_NAMES) {
        for (const meta of plugin[slot] ?? []) {
          if (!this.modules.get(plugin.id)?.slots?.[slot]?.[meta.id]) missing.push(`${plugin.id}:${slot}.${meta.id}`);
        }
      }
    }
    return missing;
  }

  #notify() {
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        /* a broken listener must not break the registry */
      }
    }
  }
}

/** Shared singleton used by the app. */
export const webPlugins = new WebPluginRegistry();
