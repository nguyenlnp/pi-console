import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ModelsView } from './types';
import { api, money, useConnected, useLive } from './api';
import { rangeFor, totals, useUsage } from './usage';
import { SessionsPage } from './components/SessionsPage';
import { McpView } from './components/McpView';
import { SkillsView } from './components/SkillsView';
import { UsageView } from './components/UsageView';
import { ProvidersView } from './components/ProvidersView';
import { SettingsView } from './components/SettingsView';
import type { NewSessionDefaults } from './components/NewSessionDialog';
import { Icon, ToastProvider, useAction } from './components/ui';
import { pluginTab, uiPlugins } from './plugins';

const CORE_TABS = ['sessions', 'usage', 'providers', 'settings', 'mcp', 'skills'] as const;
// a plugin tab ('plugin-<id>') is known only once /api/info says the plugin is loaded
type Tab = (typeof CORE_TABS)[number] | `plugin-${string}`;
const isTab = (t: string): t is Tab => (CORE_TABS as readonly string[]).includes(t) || /^plugin-[a-z][a-z0-9-]*$/.test(t);
type Info = {
  home: string;
  version: string;
  piCli: string | null;
  codeStamp?: string;
  stale?: boolean;
  canRestart?: boolean;
  plugins?: { id: string; name: string }[];
  pluginErrors?: { dir: string; error: string }[];
  dataDirWarning?: string | null;
};

export default function App() {
  const [tab, setTab] = useState<Tab>(() => (isTab(location.hash.slice(1)) ? (location.hash.slice(1) as Tab) : 'sessions'));
  const [info, setInfo] = useState<Info | null>(null);
  const [models, setModels] = useState<ModelsView | null>(null);
  const [newSession, setNewSession] = useState<NewSessionDefaults | null>(null);
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === 'dark');
  const live = useLive();
  const connected = useConnected();

  const loadInfo = useCallback(() => api.get<Info>('/api/info').then(setInfo, () => {}), []);
  useEffect(() => {
    loadInfo();
    const t = setInterval(loadInfo, 60_000);
    return () => clearInterval(t);
  }, [loadInfo]);
  // models and the default model can change on the Providers and Settings pages
  useEffect(() => {
    api.get<ModelsView>('/api/models').then(setModels, () => {});
  }, [tab]);
  useEffect(() => {
    if (location.hash.slice(1) !== tab) history.pushState(null, '', `#${tab}`);
  }, [tab]);
  useEffect(() => {
    const onHash = () => {
      const t = location.hash.slice(1);
      if (isTab(t)) setTab(t);
    };
    window.addEventListener('hashchange', onHash);
    window.addEventListener('popstate', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('popstate', onHash);
    };
  }, []);
  useEffect(() => {
    if (dark) document.documentElement.dataset.theme = 'dark';
    else delete document.documentElement.dataset.theme;
    localStorage.setItem('pc-theme', dark ? 'dark' : 'light');
  }, [dark]);

  // a server from before the update has no codeStamp; one whose files changed since it started reports stale
  const outdated = !!info && (!info.codeStamp || !!info.stale);
  const { usage } = useUsage();
  const spend = useMemo(() => (usage ? { today: totals(usage, rangeFor('today')).cost, month: totals(usage, rangeFor('30d')).cost } : null), [usage]);

  const openCount = live.filter((l) => l.status !== 'exited').length;
  const working = live.filter((l) => l.status === 'streaming' || l.status === 'compacting').length;
  const home = info?.home || '';

  const activePlugins = uiPlugins.filter((p) => info?.plugins?.some((x) => x.id === p.id));
  const loadedPlugins = activePlugins.filter((p) => p.tab);
  const PluginView = loadedPlugins.find((p) => pluginTab(p.id) === tab)?.tab?.View;
  const pluginMissing = !!info && tab.startsWith('plugin-') && !PluginView;
  // a link or bookmark to the tab of a plugin this server does not have
  useEffect(() => {
    if (!pluginMissing) return;
    history.replaceState(null, '', '#sessions'); // replace, so Back does not lead here again
    setTab('sessions');
  }, [pluginMissing]);
  const tabs: [Tab, string, React.ReactNode?][] = [
    ['sessions', 'Sessions', openCount ? <span className="count">{openCount}</span> : null],
    ['usage', 'Usage'],
    ['providers', 'Providers'],
    ['settings', 'Settings'],
    ['mcp', 'MCP'],
    ['skills', 'Skills'],
    ...loadedPlugins.map((p) => [pluginTab(p.id), p.tab!.label] as [Tab, string]),
  ];

  return (
    <ToastProvider>
      <div className="shell">
        <header className="topbar">
          <div className="logo" aria-label="Pi Console">
            <b>Pi</b> <span>Console</span>
          </div>
          <nav className="tabs" aria-label="Sections">
            {tabs.map(([id, label, extra]) => (
              <button key={id} className={`tab${tab === id ? ' current' : ''}`} aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>
                {label}
                {extra}
              </button>
            ))}
          </nav>
          <span className="spacer" />
          {!connected && <span className="chip crit">Server not reachable</span>}
          {!!info?.pluginErrors?.length && (
            <span className="chip crit" title={info.pluginErrors.map((e) => `${e.dir}: ${e.error}`).join('\n')}>
              {info.pluginErrors.length === 1 ? 'A plugin' : `${info.pluginErrors.length} plugins`} did not load
            </span>
          )}
          {info?.dataDirWarning && (
            <span className="chip warn" title={info.dataDirWarning}>
              Data folder not private
            </span>
          )}
          {working > 0 && (
            <span className="small" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span className="dot busy" /> {working} working
            </span>
          )}
          {spend && (
            <button className="topbar-spend" onClick={() => setTab('usage')} title="API cost of all Pi sessions on this PC. Open Usage for any date range.">
              <span>Today <b>{money(spend.today)}</b></span>
              <span>30 days <b>{money(spend.month)}</b></span>
            </button>
          )}
          {info && <span className="th" title={info.piCli || ''}>pi {info.version}</span>}
          <button className="icon-btn" onClick={() => setDark(!dark)} aria-label={dark ? 'Light mode' : 'Night mode'} title={dark ? 'Light mode' : 'Night mode'}>
            {dark ? <Icon.sun /> : <Icon.moon />}
          </button>
        </header>
        {outdated && <RestartBanner canRestart={!!info?.canRestart} working={working} onDone={loadInfo} />}

        {tab === 'sessions' && <SessionsPage home={home} models={models} newSession={newSession} setNewSession={setNewSession} onOpenUsage={() => setTab('usage')} />}
        {tab === 'usage' && (
          <UsageView
            home={home}
            onOpenSession={(id) => {
              sessionStorage.setItem('pc-current', id);
              setTab('sessions');
            }}
          />
        )}
        {tab === 'providers' && <ProvidersView />}
        {tab === 'settings' && <SettingsView models={models} />}
        {tab === 'mcp' && <McpView mcpHealth={activePlugins.find((p) => p.mcpHealth)?.mcpHealth} />}
        {tab === 'skills' && <SkillsView home={home} />}
        {PluginView && (
          <PluginView
            home={home}
            onNewSession={(d) => {
              setNewSession(d);
              setTab('sessions');
            }}
          />
        )}
      </div>
    </ToastProvider>
  );
}

function RestartBanner({ canRestart, working, onDone }: { canRestart: boolean; working: number; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const run = useAction();
  const restart = async () => {
    setBusy(true);
    const ok = await run(() => api.post('/api/restart', {}));
    if (!ok) return setBusy(false);
    // wait for the new server, then load the page fresh
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 1500));
    while (Date.now() - t0 < 30_000) {
      try {
        const i = await api.get<Info>('/api/info');
        if (i.codeStamp && !i.stale) return location.reload();
      } catch {}
      await new Promise((r) => setTimeout(r, 700));
    }
    setBusy(false);
    onDone();
  };
  return (
    <div className="banner warn">
      <span className="grow">
        <b>Pi Console was updated, but its server still runs the old code</b>, so new things (archiving, folders, usage) answer "not found".{' '}
        {canRestart
          ? working
            ? `Restart once the ${working} working session${working === 1 ? ' is' : 's are'} done. `
            : 'Restarting closes the Pi processes open here; their sessions stay and reopen with a click. '
          : 'Quit Pi Console while no session is working and open it again. '}
      </span>
      {canRestart && (
        <button className="btn sm" onClick={restart} disabled={busy || working > 0}>
          {busy ? <span className="spin" /> : null} Restart server
        </button>
      )}
    </div>
  );
}
