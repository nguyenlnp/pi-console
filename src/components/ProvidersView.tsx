import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, money } from '../api';
import { Dialog, Icon, Menu, useAction, type MenuItem } from './ui';
import { EndpointsRegion } from './EndpointsRegion';

export type ProviderRow = {
  id: string;
  name: string;
  builtin: boolean;
  baseUrl: string | null;
  apiKey: { name: string; canEnter: boolean } | null;
  oauth: { name: string; label: string | null; subscription: boolean } | null;
  env: { name: string; inServer: boolean; inUser: boolean }[];
  files: string[];
  configured: boolean;
  source: string | null;
  sourceLabel: string | null;
  authType: 'api_key' | 'oauth' | null;
  stored: null | { type: 'oauth'; expires: number | null } | { type: 'api_key'; keyKind: 'literal' | 'command' | 'keychain' | 'none'; hint?: string; command?: string; store?: string; target?: string; envKeys: string[] };
  models: number;
  available: number;
  keyPage: string | null;
};
type ProvidersList = { providers: ProviderRow[]; authFile: string; modelsFile: string; platform: string; keychain: string | null; error: string | null };
type TestResult = { ok: boolean; model?: string; ms?: number; reply?: string; cost?: number; error?: string | null };

/** In plain words: where this provider's credential comes from right now. */
export function sourceText(p: ProviderRow): string {
  if (!p.configured) return 'Not connected';
  const s = p.stored;
  if (s?.type === 'oauth') return `Signed in${p.oauth?.subscription ? ' (subscription)' : ''}`;
  if (s?.type === 'api_key') {
    if (s.keyKind === 'keychain') return `Key in ${s.store}`;
    if (s.keyKind === 'command') return 'Key from a command';
    if (s.keyKind === 'literal') return `Stored key ${s.hint || ''}`.trim();
    return 'Stored settings';
  }
  if (p.source === 'environment') return `Environment: ${p.sourceLabel || 'variable'}`;
  if (p.source === 'models_json_key') return 'Key in models.json';
  if (p.source === 'models_json_command') return 'Command in models.json';
  if (p.source === 'fallback' || p.sourceLabel) return p.sourceLabel || 'Ambient credentials';
  return 'Connected';
}

export function ProvidersView() {
  const [data, setData] = useState<ProvidersList | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [filter, setFilter] = useState<'connected' | 'all' | 'subscriptions'>('all');
  const [q, setQ] = useState('');
  const [connect, setConnect] = useState<ProviderRow | null>(null);
  const [envFor, setEnvFor] = useState<ProviderRow | null>(null);
  const [tests, setTests] = useState<Record<string, TestResult | 'running'>>({});
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const run = useAction();

  const load = useCallback(() => {
    api.get<ProvidersList>('/api/providers').then(
      (d) => {
        setData(d);
        setFailed(null);
      },
      (e) => setFailed(e.message),
    );
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const test = async (p: ProviderRow) => {
    setTests((t) => ({ ...t, [p.id]: 'running' }));
    const r = await run(() => api.post<TestResult>('/api/providers/test', { providerId: p.id }));
    setTests((t) => ({ ...t, [p.id]: r || { ok: false, error: 'failed' } }));
  };

  const list = useMemo(() => {
    let l = data?.providers || [];
    if (filter === 'connected') l = l.filter((p) => p.configured);
    if (filter === 'subscriptions') l = l.filter((p) => p.oauth?.subscription);
    const s = q.trim().toLowerCase();
    if (s) l = l.filter((p) => `${p.name} ${p.id} ${p.env.map((e) => e.name).join(' ')}`.toLowerCase().includes(s));
    return l;
  }, [data, filter, q]);
  const connected = data?.providers.filter((p) => p.configured).length || 0;

  const rowMenu = (e: React.MouseEvent, p: ProviderRow) => {
    const items: MenuItem[] = [
      { label: p.configured ? 'Change credentials…' : 'Connect…', onClick: () => setConnect(p) },
      { label: 'Environment variables…', onClick: () => setEnvFor(p) },
      ...(p.keyPage ? [{ label: 'Open the key page', onClick: () => run(() => api.post('/api/open', { url: p.keyPage })) }] : []),
      ...(p.configured ? [{ label: 'Send a test message', onClick: () => test(p) }] : []),
      ...(p.stored
        ? (['sep', { label: p.stored.type === 'oauth' ? 'Sign out' : 'Remove the stored key', danger: true, onClick: () => confirm(`Remove ${p.name}'s stored credential from auth.json?${p.stored?.type === 'api_key' && p.stored.keyKind === 'keychain' ? ` Its ${p.stored.store} entry is deleted too, if it is on this computer.` : ''}`) && run(() => api.post('/api/providers/logout', { providerId: p.id }).then(load), 'Removed') }] as MenuItem[])
        : []),
    ];
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  return (
    <div className="page">
      <div className="page-inner">
        <div className="page-head">
          <h1 className="display">Providers</h1>
          <p>
            Every provider Pi knows, and where its credentials come from. Sign-in and keys go through Pi's own login code and land in{' '}
            <span className="mono">{data?.authFile || 'auth.json'}</span>, exactly like <span className="mono">/login</span>. When several are set, Pi uses a stored key or sign-in first, then a key in models.json, then environment variables.
          </p>
        </div>

        <div className="toolbar">
          <div className="filters">
            {(['all', 'connected', 'subscriptions'] as const).map((f) => (
              <button key={f} className={`chip${filter === f ? ' active' : ''}`} onClick={() => setFilter(f)}>
                {f === 'connected' ? `connected ${connected}` : f}
              </button>
            ))}
          </div>
          <span className="grow" />
          <input className="field sm" style={{ width: 260 }} placeholder="Search providers or variables" value={q} onChange={(e) => setQ(e.target.value)} />
          <button className="btn ghost sm" onClick={load} title="Read auth.json, models.json and the environment again">
            <Icon.refresh /> Refresh
          </button>
        </div>

        {failed && !data && <div className="note crit">{failed}</div>}
        {!data && !failed && (
          <div className="note">
            <span className="spin" /> Asking Pi…
          </div>
        )}
        {data?.error && <div className="note warn">Pi reported: {data.error}</div>}

        {data && (
          <div className="region">
            <div className="region-head">
              <span className="label grow">{filter === 'connected' ? 'Connected' : filter === 'subscriptions' ? 'Usable with a subscription' : 'All providers'}</span>
              <span className="th">{list.length}</span>
            </div>
            <div className="lines">
              {list.map((p) => {
                const t = tests[p.id];
                return (
                  <div key={p.id} className="line provider-line" onContextMenu={(e) => (e.preventDefault(), rowMenu(e, p))}>
                    <span className={`dot ${p.configured ? 'live' : ''}`} />
                    <div style={{ minWidth: 0 }}>
                      <div className="title">
                        {p.name} {!p.builtin && <span className="chip">custom</span>} {p.oauth?.subscription && <span className="chip" title={p.oauth.name}>plan sign-in</span>}
                      </div>
                      <div className="small muted mono ellipsis">{p.id}</div>
                    </div>
                    <div className="small" style={{ minWidth: 0 }}>
                      <div className={p.configured ? '' : 'muted'}>{sourceText(p)}</div>
                      {p.stored?.type === 'api_key' && p.stored.keyKind === 'command' && <div className="mono muted ellipsis" title={p.stored.command}>{p.stored.command}</div>}
                      {p.stored?.type === 'oauth' && p.stored.expires && <div className="muted">token renews automatically · expires {new Date(p.stored.expires).toLocaleString()}</div>}
                      {p.stored && p.env.some((e) => e.inServer) && <div className="warn-text">Also set: {p.env.filter((e) => e.inServer).map((e) => e.name).join(', ')} (the stored credential wins)</div>}
                      {t && t !== 'running' && (
                        <div className={t.ok ? 'accent-text' : 'crit-text'}>
                          {t.ok ? `Works: ${t.model} answered "${t.reply}" in ${((t.ms || 0) / 1000).toFixed(1)} s (${money(t.cost)})` : `Test failed${t.model ? ` (${t.model})` : ''}: ${t.error}`}
                        </div>
                      )}
                    </div>
                    <span className="th nowrap" title="chat models usable with these credentials / in the catalog">
                      {p.configured ? `${p.available} / ${p.models}` : p.models} models
                    </span>
                    <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end' }}>
                      {p.configured && (
                        <button className="btn ghost sm" onClick={() => test(p)} disabled={t === 'running'} title="One tiny request with the cheapest model">
                          {t === 'running' ? <span className="spin" /> : null} Test
                        </button>
                      )}
                      <button className={`btn sm${p.configured ? ' ghost' : ''}`} onClick={() => setConnect(p)}>
                        {p.configured ? 'Change' : 'Connect'}
                      </button>
                      <button className="icon-btn sm" aria-label={`${p.name} actions`} onClick={(e) => rowMenu(e, p)}>
                        <Icon.dots />
                      </button>
                    </div>
                  </div>
                );
              })}
              {!list.length && <div className="line muted small">Nothing matches.</div>}
            </div>
          </div>
        )}

        <EndpointsRegion onChanged={load} builtinIds={(data?.providers || []).filter((p) => p.builtin).map((p) => p.id)} />
      </div>
      {menu && <Menu {...menu} onClose={() => setMenu(null)} />}
      {connect && data && (
        <ConnectDialog
          p={connect}
          platform={data.platform}
          keychain={data.keychain}
          onClose={() => setConnect(null)}
          onDone={() => {
            load();
          }}
          onEnv={() => {
            setEnvFor(connect);
            setConnect(null);
          }}
        />
      )}
      {envFor && data && <EnvDialog p={envFor} platform={data.platform} onClose={() => setEnvFor(null)} onDone={load} />}
    </div>
  );
}

/* ---------------- sign-in / key flow ---------------- */

type Flow = {
  id: string;
  providerId: string;
  type: 'api_key' | 'oauth';
  status: 'running' | 'done' | 'error' | 'cancelled';
  prompt: null | { id: string; type: 'text' | 'secret' | 'select' | 'manual_code'; message: string; placeholder: string | null; options: { id: string; label: string; description?: string }[] | null };
  events: ({ type: 'info'; message: string; links?: { url: string; label?: string }[] } | { type: 'auth_url'; url: string; instructions?: string } | { type: 'device_code'; userCode: string; verificationUri: string } | { type: 'progress'; message: string })[];
  error: string | null;
  result: ProviderRow['stored'];
};

const COMMANDS: { label: string; cmd: string; os?: string }[] = [
  { label: '1Password', cmd: 'op read "op://Private/PROVIDER/credential"' },
  { label: 'Bitwarden', cmd: 'bw get password "PROVIDER API key"' },
  { label: 'Azure Key Vault', cmd: 'az keyvault secret show --vault-name MY-VAULT --name PROVIDER-key --query value -o tsv' },
  { label: 'AWS Secrets Manager', cmd: 'aws secretsmanager get-secret-value --secret-id PROVIDER --query SecretString --output text' },
  { label: 'Google Secret Manager', cmd: 'gcloud secrets versions access latest --secret=PROVIDER-key' },
  { label: 'HashiCorp Vault', cmd: 'vault kv get -field=key secret/PROVIDER' },
  { label: 'Doppler', cmd: 'doppler secrets get ENV_NAME --plain' },
  { label: 'Infisical', cmd: 'infisical secrets get ENV_NAME --plain' },
  { label: 'pass', cmd: 'pass show api/PROVIDER', os: 'unix' },
  { label: 'macOS Keychain', cmd: 'security find-generic-password -ws "PROVIDER"', os: 'darwin' },
];

function ConnectDialog({ p, platform, keychain, onClose, onDone, onEnv }: { p: ProviderRow; platform: string; keychain: string | null; onClose: () => void; onDone: () => void; onEnv: () => void }) {
  const [flow, setFlow] = useState<Flow | null>(null);
  const [busy, setBusy] = useState(false);
  const opened = useRef<string | null>(null);
  const run = useAction();

  const start = async (type: 'api_key' | 'oauth') => {
    setBusy(true);
    const f = await run(() => api.post<Flow>('/api/providers/login', { providerId: p.id, type }));
    setBusy(false);
    if (f) setFlow(f);
  };

  // follow the flow while it runs
  useEffect(() => {
    if (!flow || flow.status !== 'running') return;
    const t = setInterval(() => {
      api.get<Flow>(`/api/providers/flows/${flow.id}`).then((f) => {
        setFlow(f);
        if (f.status === 'done') onDone();
      }, () => {});
    }, 700);
    return () => clearInterval(t);
  }, [flow?.id, flow?.status, onDone]);

  // open the sign-in page once, as Pi's /login does
  useEffect(() => {
    const u = flow?.events.find((e) => e.type === 'auth_url') as { url: string } | undefined;
    if (u && opened.current !== u.url) {
      opened.current = u.url;
      api.post('/api/open', { url: u.url }).catch(() => {});
    }
  }, [flow?.events]);

  const close = () => {
    if (flow?.status === 'running') api.post(`/api/providers/flows/${flow.id}/cancel`).catch(() => {});
    onClose();
  };

  const answer = async (value: string, source?: string) => {
    if (!flow?.prompt) return;
    const f = await run(() => api.post<Flow>(`/api/providers/flows/${flow.id}/answer`, { promptId: flow.prompt!.id, value, source }));
    if (f) setFlow(f);
  };

  const replaces = p.stored ? ' This replaces the stored credential.' : '';
  return (
    <Dialog title={`${p.configured ? 'Change' : 'Connect'} ${p.name}`} onClose={close} wide>
      {!flow && (
        <>
          <p className="muted" style={{ margin: 0 }}>
            Now: <b>{sourceText(p)}</b>.{replaces}
          </p>
          <div className="choices">
            {p.oauth && (
              <button className="choice" onClick={() => start('oauth')} disabled={busy}>
                <b>{p.oauth.label || `Sign in with ${p.oauth.name}`}</b>
                <span>{p.oauth.subscription ? 'Uses a plan you already pay for; usage counts against its limits. ' : ''}Opens the provider in your browser. Pi renews the sign-in by itself.</span>
              </button>
            )}
            {p.apiKey?.canEnter && (
              <button className="choice" onClick={() => start('api_key')} disabled={busy}>
                <b>Use an API key</b>
                <span>Paste it, keep it in {keychain || 'your secret manager'}, or read it with a command. {p.apiKey.name}.</span>
              </button>
            )}
            {p.env.length > 0 && (
              <button className="choice" onClick={onEnv}>
                <b>Use an environment variable</b>
                <span className="mono">{p.env.slice(0, 3).map((e) => e.name).join(', ')}{p.env.length > 3 ? '…' : ''}</span>
              </button>
            )}
          </div>
          {p.keyPage && (
            <p className="small muted" style={{ margin: 0 }}>
              No key yet?{' '}
              <button className="linkish" onClick={() => api.post('/api/open', { url: p.keyPage })}>
                Create one at {new URL(p.keyPage).host}
              </button>
            </p>
          )}
        </>
      )}

      {flow && (
        <div style={{ display: 'grid', gap: 14 }}>
          {flow.events.map((e, i) =>
            e.type === 'auth_url' ? (
              <div key={i} className="note">
                {e.instructions || 'Finish signing in in your browser.'}{' '}
                <button className="linkish" onClick={() => api.post('/api/open', { url: e.url })}>Open the sign-in page again</button>
              </div>
            ) : e.type === 'device_code' ? (
              <div key={i} className="note" style={{ display: 'grid', gap: 8 }}>
                <span>Enter this code at {e.verificationUri}:</span>
                <span className="device-code mono">{e.userCode}</span>
                <span style={{ display: 'flex', gap: 8 }}>
                  <button className="btn sm" onClick={() => api.post('/api/open', { url: e.verificationUri })}>Open the page</button>
                  <button className="btn ghost sm" onClick={() => navigator.clipboard?.writeText(e.userCode)}>Copy code</button>
                </span>
              </div>
            ) : e.type === 'progress' ? (
              i === flow.events.length - 1 || !flow.events.slice(i + 1).some((x) => x.type === 'progress') ? (
                <div key={i} className="small muted">{e.message}</div>
              ) : null
            ) : (
              <div key={i} className="note small">
                {e.message}{' '}
                {e.links?.map((l) => (
                  <button key={l.url} className="linkish" onClick={() => api.post('/api/open', { url: l.url })}>{l.label || l.url}</button>
                ))}
              </div>
            ),
          )}

          {flow.status === 'running' && flow.prompt && <PromptForm key={flow.prompt.id} prompt={flow.prompt} providerName={p.name} envName={p.env.find((e) => /KEY|TOKEN/.test(e.name))?.name || p.env[0]?.name || 'API_KEY'} platform={platform} keychain={keychain} onAnswer={answer} />}
          {flow.status === 'running' && !flow.prompt && (
            <div className="small muted">
              <span className="spin" /> Waiting{flow.type === 'oauth' ? ' for the browser' : ''}…
            </div>
          )}
          {flow.status === 'done' && (
            <div className="note accent">
              <b>{p.name} is connected.</b> {flow.result?.type === 'api_key' && flow.result.keyKind === 'keychain' ? `The key is in ${flow.result.store}; auth.json only holds the command that reads it.` : ''} New sessions use it; sessions already open pick it up after a restart.
            </div>
          )}
          {(flow.status === 'error' || flow.status === 'cancelled') && <div className="note crit">{flow.status === 'cancelled' ? 'Cancelled.' : flow.error}</div>}
          <div className="actions">
            {flow.status === 'running' ? (
              <button className="btn ghost" onClick={close}>Cancel</button>
            ) : (
              <>
                {flow.status !== 'done' && <button className="btn ghost" onClick={() => setFlow(null)}>Back</button>}
                <button className="btn" onClick={onClose}>Done</button>
              </>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}

function PromptForm({ prompt, providerName, envName, platform, keychain, onAnswer }: { prompt: NonNullable<Flow['prompt']>; providerName: string; envName: string; platform: string; keychain: string | null; onAnswer: (v: string, source?: string) => void }) {
  const [value, setValue] = useState('');
  const [source, setSource] = useState<'paste' | 'keychain' | 'command'>(keychain ? 'keychain' : 'paste');
  const [cmdTest, setCmdTest] = useState<{ ok: boolean; length?: number; preview?: string; error?: string | null; ms?: number } | 'running' | null>(null);
  const run = useAction();
  const slug = providerName.toLowerCase().replace(/[^a-z0-9]+/g, '-');

  if (prompt.type === 'select')
    return (
      <div style={{ display: 'grid', gap: 8 }}>
        <span>{prompt.message}</span>
        <div className="choices">
          {prompt.options?.map((o) => (
            <button key={o.id} className="choice" onClick={() => onAnswer(o.id)}>
              <b>{o.label}</b>
              {o.description && <span>{o.description}</span>}
            </button>
          ))}
        </div>
      </div>
    );

  if (prompt.type !== 'secret')
    return (
      <form
        style={{ display: 'grid', gap: 8 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) onAnswer(value.trim());
        }}
      >
        <span>{prompt.message}</span>
        <input className="field" autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder={prompt.placeholder || ''} spellCheck={false} />
        <button className="btn" style={{ justifySelf: 'start' }} disabled={!value.trim()}>Continue</button>
      </form>
    );

  const testCmd = async () => {
    setCmdTest('running');
    const r = await run(() => api.post<{ ok: boolean; length: number; preview: string; error: string | null; ms: number }>('/api/providers/test-command', { command: value }));
    setCmdTest(r || null);
  };

  return (
    <form
      style={{ display: 'grid', gap: 10 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim()) onAnswer(value, source);
      }}
    >
      <span>{prompt.message}</span>
      <div className="filters">
        {keychain && (
          <button type="button" className={`chip${source === 'keychain' ? ' active' : ''}`} onClick={() => setSource('keychain')}>{keychain}</button>
        )}
        <button type="button" className={`chip${source === 'paste' ? ' active' : ''}`} onClick={() => setSource('paste')}>Save in auth.json</button>
        <button type="button" className={`chip${source === 'command' ? ' active' : ''}`} onClick={() => setSource('command')}>Read with a command</button>
      </div>
      {source !== 'command' ? (
        <>
          <input className="field mono" type="password" autoFocus autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} placeholder={prompt.placeholder || 'Paste the key'} />
          <span className="small muted">
            {source === 'keychain'
              ? `The key is kept encrypted for your account in ${keychain}. auth.json only gets a command that reads it, so the key is never written to a file.`
              : 'Saved as plain text in auth.json in your Pi folder, like /login does. Keep that file private.'}
          </span>
        </>
      ) : (
        <>
          <input className="field mono" autoFocus value={value} onChange={(e) => (setValue(e.target.value), setCmdTest(null))} placeholder='op read "op://Private/Anthropic/credential"' spellCheck={false} />
          <div className="filters">
            {COMMANDS.filter((c) => !c.os || (c.os === 'darwin' ? platform === 'darwin' : platform !== 'win32')).map((c) => (
              <button key={c.label} type="button" className="chip" onClick={() => (setValue(c.cmd.replace(/PROVIDER/g, slug).replace(/ENV_NAME/g, envName)), setCmdTest(null))}>{c.label}</button>
            ))}
          </div>
          <span className="small muted">Pi runs the command when it first needs the key and keeps the output in memory only. Edit the example to point at your secret.</span>
          <span style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <button type="button" className="btn ghost sm" onClick={testCmd} disabled={!value.trim() || cmdTest === 'running'}>
              {cmdTest === 'running' ? <span className="spin" /> : null} Test the command
            </button>
            {cmdTest && cmdTest !== 'running' && (
              <span className={`small ${cmdTest.ok ? 'accent-text' : 'crit-text'}`}>
                {cmdTest.ok ? `Printed ${cmdTest.length} characters (${cmdTest.preview}) in ${((cmdTest.ms || 0) / 1000).toFixed(1)} s` : cmdTest.error}
              </span>
            )}
          </span>
        </>
      )}
      <button className="btn" style={{ justifySelf: 'start' }} disabled={!value.trim()}>Save</button>
    </form>
  );
}

/* ---------------- environment variables ---------------- */

function EnvDialog({ p, platform, onClose, onDone }: { p: ProviderRow; platform: string; onClose: () => void; onDone: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [value, setValue] = useState('');
  const run = useAction();
  const save = async (name: string, v: string | null) => {
    const r = await run(() => api.post('/api/providers/env', { name, value: v }), v === null ? `${name} removed` : `${name} saved for your Windows user`);
    if (r) {
      setEditing(null);
      setValue('');
      onDone();
    }
  };
  return (
    <Dialog title={`${p.name}: environment variables`} onClose={onClose} wide>
      <p className="muted" style={{ margin: 0 }}>
        Pi reads these when nothing is stored for {p.name}.
        {p.stored ? ' Right now a stored credential exists and wins; remove it from the provider menu to use these.' : ''}
        {p.files.length ? ` It also looks for ${p.files.join(', ')}.` : ''}
      </p>
      <div className="lines">
        {p.env.map((e) => (
          <div key={e.name} className="line" style={{ gridTemplateColumns: 'minmax(0,1fr) auto auto' }}>
            <div>
              <div className="mono">{e.name}</div>
              <div className="small muted">
                {e.inServer ? 'set for Pi sessions started here' : 'not set here'}
                {platform === 'win32' ? ` · ${e.inUser ? 'saved for your Windows user' : 'not saved for your Windows user'}` : ''}
              </div>
            </div>
            {platform === 'win32' ? (
              <>
                <button className="btn ghost sm" onClick={() => (setEditing(e.name), setValue(''))}>{e.inUser ? 'Change' : 'Set'}</button>
                {e.inUser ? <button className="btn ghost sm" onClick={() => confirm(`Remove ${e.name} from your Windows user environment?`) && save(e.name, null)}>Remove</button> : <span />}
              </>
            ) : (
              <>
                <span className="mono small muted">export {e.name}=…</span>
                <span />
              </>
            )}
          </div>
        ))}
      </div>
      {editing && (
        <form
          style={{ display: 'grid', gap: 8 }}
          onSubmit={(ev) => {
            ev.preventDefault();
            if (value.trim()) save(editing, value);
          }}
        >
          <span className="label">{editing}</span>
          <input className="field mono" type={/KEY|TOKEN|SECRET/.test(editing) ? 'password' : 'text'} autoFocus autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} />
          <span className="small muted">Saved in your Windows user environment (plain text in the registry, readable by your programs). New Pi sessions from this console get it at once; terminals see it after they reopen.</span>
          <span style={{ display: 'flex', gap: 8 }}>
            <button className="btn sm" disabled={!value.trim()}>Save</button>
            <button type="button" className="btn ghost sm" onClick={() => setEditing(null)}>Cancel</button>
          </span>
        </form>
      )}
    </Dialog>
  );
}
