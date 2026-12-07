/**
 * Admin console: built-in tabs plus plugin `adminTabs` from the manifest.
 * Route: /admin/:tab
 */
import { useApp, usePluginSlot } from '../../AppContext.jsx';
import { Tabs } from '../../components/ui.jsx';
import { navigate, useLocation, matchPath } from '../../lib/router.js';
import Overview from './Overview.jsx';
import Users from './Users.jsx';
import Pcs from './Pcs.jsx';
import Sessions from './Sessions.jsx';
import Audit from './Audit.jsx';
import Modules from './Modules.jsx';
import System from './System.jsx';

const CORE_TABS = [
  { id: 'overview', label: 'Overview', icon: 'activity', order: 0, Component: Overview },
  { id: 'users', label: 'Users & Access', icon: 'users', order: 10, Component: Users },
  { id: 'pcs', label: 'PCs', icon: 'monitor', order: 20, Component: Pcs },
  { id: 'sessions', label: 'Sessions', icon: 'wifi', order: 25, Component: Sessions },
  { id: 'audit', label: 'Audit log', icon: 'list', order: 80, Component: Audit },
  { id: 'modules', label: 'Modules', icon: 'puzzle', order: 90, Component: Modules },
  { id: 'system', label: 'System', icon: 'server', order: 95, Component: System },
];

export default function AdminConsole() {
  const app = useApp();
  const { path } = useLocation();
  const pluginTabs = usePluginSlot('adminTabs', app.user ?? undefined);
  const tabId = matchPath('/admin/:tab', path)?.tab ?? 'overview';

  const tabs = [
    ...CORE_TABS,
    ...pluginTabs.map((t) => ({ id: `${t.pluginId}.${t.id}`, label: t.label, icon: t.icon ?? 'puzzle', order: t.order ?? 50, plugin: t })),
  ].sort((a, b) => a.order - b.order);

  const active = tabs.find((t) => t.id === tabId) ?? tabs[0];
  let content;
  if (active.Component) {
    const C = active.Component;
    content = <C />;
  } else {
    const P = active.plugin.component;
    const plugin = { id: active.plugin.pluginId, name: active.plugin.pluginName, apiBase: app.plugins.apiBase(active.plugin.pluginId) };
    content = <P plugin={plugin} api={app.api} user={app.user} />;
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Admin console</h1>
          <p>Family access, the PC fleet, live sessions and modules.</p>
        </div>
      </div>
      <Tabs tabs={tabs} active={active.id} onChange={(id) => navigate(id === 'overview' ? '/admin' : `/admin/${id}`)} label="Admin sections" />
      <div className="stack">{content}</div>
    </>
  );
}
