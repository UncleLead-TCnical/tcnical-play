# Writing a tcnical Play module

Every feature that is not core plumbing (auth, fleet, bookings, sessions,
revocation) is a **module** built with the plugin registry. The built-in
modules (Wake-on-LAN & Power Control, Playtime & Quota, Devices Profile) use
exactly the same contract as anything you add later.

## Folder layout

```
server/src/plugins/<id>/
  index.js            export default definePlugin({...})
  migrations/         001_*.sql (tables prefixed <id with - replaced by _>_)
  lib/                anything else the module needs
web/src/plugins/<id>/
  index.jsx           webPlugins.register({ id, slots: {...} }) + its components
```

Register the module in `server/src/plugins/index.js` (Phase 2) and import its
web half in `web/src/plugins/index.js` (Phase 3). Add its id to
`PLUGINS_ENABLED` and its settings as `PLUGIN_<ID>_*` in the env file.

## Server contract: `definePlugin({...})`

| Field | Required | Meaning |
|-------|----------|---------|
| `id` | yes | kebab-case, ≤ 32 chars, never changes (URLs, env prefix, table prefix, DB state) |
| `name`, `version`, `description` | name + semver version | shown in Admin > Plugins |
| `dependsOn` | no | ids that must be active and register first |
| `priority` | no | lower runs earlier when no dependency decides (default 100) |
| `configSchema` | no | zod object fed with `PLUGIN_<ID>_*` (prefix stripped); invalid config fails only this module |
| `migrationsDir` | no | SQL files; may only create/alter objects named `<prefix>*` |
| `hooks` | no | `{ hookName: async (ctx, payload) => {} }`, see below |
| `routes(app, ctx)` | no | Fastify routes mounted at `/api/plugins/<id>/…`, behind login |
| `jobs` | no | `[{ name, intervalMs, runOnStart?, timeoutMs?, run(ctx) }]` |
| `ui` | no | metadata for the web app: `adminTabs`, `fleetCardActions`, `sessionPanels`, `userMenuItems` (each `{ id, label, order?, icon?, roles? }`; `roles` defaults to `['admin']`) |
| `bookingLeadMinutes` | no | when `onBookingUpcoming` should fire for this module (0–120) |
| `guardFailureMode` | no | `'open'` (default) or `'closed'`: whether an unexpected error inside a guard blocks the action |

## Hooks

| Hook | Kind | When |
|------|------|------|
| `onRegister` | notify | once at start-up, after config + migrations |
| `onShutdown` | notify | server stopping |
| `onUserApproved` | notify | account approved |
| `beforeBookingCreate` | **guard** | before a booking is stored |
| `onBookingCreated` | notify | booking stored |
| `onBookingCancelled` | notify | cancelled or no-show |
| `onBookingUpcoming` | notify | `bookingLeadMinutes` before start |
| `beforeSessionStart` | **guard** | before network access is provisioned |
| `onSessionStart` | notify | session active (peer, firewall, agent ready) |
| `beforeSessionExtend` | guard | a player adds time to a live session |
| `onSessionExtended` | notify | time was added |
| `onSessionWarning` | notify | each `SESSION_WARNING_MINUTES` threshold |
| `onSessionExpire` | notify | time ran out (or quota cut it), before revocation |
| `onSessionEnd` | notify | revocation finished, any reason |
| `onPcStatusChange` | notify | status or power state changed |
| `onPcAdded`, `onPcRemoved` | notify | fleet changes |

Notify hooks run concurrently, each with `PLUGIN_HOOK_TIMEOUT_MS`; an error
or timeout is logged and written to the audit log, and never affects the core
or other modules. Guard hooks run one at a time; block with
`ctx.veto('message for the user', { code: 'MY_CODE' })`. Payloads are frozen
copies: modules cannot change core objects by mutating them.

## The `ctx` object

| Member | Use |
|--------|-----|
| `ctx.config` | parsed, frozen `PLUGIN_<ID>_*` settings |
| `ctx.app` | read-only application config |
| `ctx.logger` | pino child logger tagged with the plugin id |
| `ctx.db` | better-sqlite3 handle; write only to your prefixed tables |
| `ctx.kv.get/set/delete/list` | small JSON state, namespaced to your module |
| `ctx.services.get(name)` | core services (Phase 2: `bookings`, `sessions`, `pcs`, `users`, `wireguard`, `firewall`, `sunshine`, `agent`, `notify`, `power`) or services other modules provide |
| `ctx.services.provide(name, impl)` | expose your own service (e.g. `quota`) |
| `ctx.events.emit(name, payload)` / `ctx.events.on('other-id:name', fn)` | module-to-module events; core hooks are also emitted as `core:<hookName>` |
| `ctx.audit(action, { details, targetType, targetId, severity })` | write to the audit log as `<id>.<action>` |
| `ctx.veto(message, opts)` | block from a guard hook |
| `ctx.http.requireRole('admin')` | Fastify `preHandler` for admin-only routes |
| `ctx.isActive()` | is this module currently enabled |

## Admin toggle

Admin > Plugins can disable any loaded module at runtime. Its hooks stop,
its jobs skip their ticks, its routes answer `404 PLUGIN_INACTIVE`, its UI
disappears from the manifest, and modules that depend on it become inactive
too. The choice is stored in `plugin_state` and survives restarts.

## Web contract

The server sends `GET /api/plugins/manifest` (active modules only, items
filtered by the viewer's role). The web half registers implementations for
the same ids:

```js
import { webPlugins } from '../../core/pluginRegistry.js';
import PowerTab from './PowerTab.jsx';

webPlugins.register({
  id: 'wol-power',
  slots: {
    adminTabs: { power: { component: PowerTab } },
    fleetCardActions: {
      wake: {
        isVisible: (pc) => pc.status === 'sleeping',
        handler: ({ pc, api }) => api.post(`/api/plugins/wol-power/pcs/${pc.id}/wake`),
      },
    },
  },
});
```

A slot renders only when the server declares it **and** the web bundle
implements it; `webPlugins.missingImplementations()` lists any gaps, and the
admin console shows them under **Modules**.

What each slot receives from the app:

| Slot | Implementation | Props / arguments |
|------|----------------|-------------------|
| `adminTabs` | `component` | `{ plugin, api, user }` |
| `fleetCardActions` | `handler` (+ optional `isVisible(pc)`) | `{ pc, plugin, api, user, toast, confirm }`; return `{ message }` to show a toast. `confirm(text, { title, danger, confirmLabel })` resolves to `true`/`false`. |
| `sessionPanels` | `component` | `{ session, plugin, api, user }` |
| `userMenuItems` | `component` (opened in a dialog) or `handler` | `{ plugin, api, user, close }` / `{ plugin, api, user, toast }` |

`plugin` is `{ id, name, apiBase }`; `api` is the app's client (adds the CSRF
header and maps errors to `ApiError` with `code` and a user-facing `message`).
Two contract tests keep both halves honest: `web/test/plugins.test.js` fails
when a server `ui` item has no web implementation (or the reverse), and
`server/test/web-contract.test.js` fails when the web bundle calls an
endpoint the backend does not serve.

## Checklist for a new module

1. `server/src/plugins/<id>/index.js` with `definePlugin`.
2. Migrations prefixed with the module's table prefix.
3. `PLUGIN_<ID>_*` lines added to `.env.example` with comments.
4. Tests in `server/test/plugins/<id>.test.js` using an in-memory DB and a
   `PluginRegistry` (see `server/test/registry.test.js`).
5. Web slots registered under the same ids in `web/src/plugins/<id>/index.jsx`,
   imported from `web/src/plugins/index.js`.
