import { useCallback, useEffect, useMemo, useState } from 'react';
import type { McpServer } from '../types';
import { api, ago } from '../api';
import type { McpHealth } from '../plugins';
import { Dialog, Icon, Switch, useAction } from './ui';

type McpList = { userFile: string; projectFile: string | null; servers: McpServer[] };
type ClaudeMcp = { name: string; type: string; command: string | null; args: string[]; url: string | null; env?: Record<string, string>; supported: boolean; alreadyInPi: boolean };
const EXPOSURES = [
  ['codemode', 'codemode: scripts find and call tools (default)'],
  ['deferred', 'deferred: loaded by tool search when needed'],
  ['direct', 'direct: declared to the model like a built-in tool'],
  ['hidden', 'hidden: registered but unreachable'],
];

/** `mcpHealth`: from a loaded plugin, another tool's last health check of Claude Code's servers. */
export function McpView({ mcpHealth }: { mcpHealth?: () => Promise<McpHealth | null> }) {
  const [cwd, setCwd] = useState(() => localStorage.getItem('pc-mcp-cwd') || '');
  const [data, setData] = useState<McpList | null>(null);
  const [claude, setClaude] = useState<ClaudeMcp[]>([]);
  const [healthReport, setHealthReport] = useState<McpHealth | null>(null);
  const [edit, setEdit] = useState<{ server?: McpServer; scope: 'user' | 'project' } | null>(null);
  const [status, setStatus] = useState<{ text: string; ok: boolean; at: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const run = useAction();

  const load = useCallback(() => {
    api.get<McpList>(`/api/mcp${cwd.trim() ? `?cwd=${encodeURIComponent(cwd.trim())}` : ''}`).then(setData, () => {});
    api.get<ClaudeMcp[]>('/api/mcp/claude').then(setClaude, () => {});
  }, [cwd]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    mcpHealth?.().then(setHealthReport, () => {});
  }, [mcpHealth]);

  const health = useMemo(() => new Map(Object.entries(healthReport?.byName || {})), [healthReport]);

  const patch = (s: McpServer, body: Record<string, unknown>) => run(() => api.post('/api/mcp/patch', { scope: s.scope, cwd: cwd || undefined, name: s.name, ...body }).then(load));

  const check = async () => {
    setChecking(true);
    const r = await run(() => api.post<{ text: string; ok: boolean; at: string }>('/api/mcp/status', { cwd: cwd || undefined }));
    setChecking(false);
    if (r) setStatus(r);
  };

  const importable = claude.filter((c) => c.supported && !c.alreadyInPi);

  return (
    <div className="page">
      <div className="page-inner">
        <div className="page-head">
          <h1 className="display">MCP servers</h1>
          <p>
            Pi reads user servers from <span className="mono">{data?.userFile || '~/.pi/agent/mcp.json'}</span> and project servers from <span className="mono">.pi/mcp.json</span> in a trusted project. Every change is backed up first. Running sessions pick changes up after they restart (or <span className="mono">/reload</span>).
          </p>
        </div>

        <div className="toolbar">
          <button className="btn" onClick={() => setEdit({ scope: 'user' })}>
            <Icon.plus /> Add server
          </button>
          <button className="btn ghost" onClick={check} disabled={checking}>
            {checking ? <span className="spin" /> : <Icon.refresh />} Check connections
          </button>
          <span className="grow" />
          <label className="stack" style={{ minWidth: 340 }}>
            <span className="label">Also show a project</span>
            <input
              className="field sm mono"
              placeholder="D:\\path\\to\\project"
              value={cwd}
              onChange={(e) => {
                setCwd(e.target.value);
                localStorage.setItem('pc-mcp-cwd', e.target.value);
              }}
            />
          </label>
        </div>

        {status && (
          <div className="region">
            <div className="region-head">
              <span className="label">pi mcp list</span>
              <span className={`chip ${status.ok ? 'accent' : 'warn'}`}>{status.ok ? 'all connected' : 'needs attention'}</span>
              <span className="grow" />
              <span className="th">{ago(status.at)}</span>
            </div>
            <pre className="output mono">{status.text || '(no output)'}</pre>
          </div>
        )}

        <div className="region">
          <div className="region-head">
            <span className="label">Servers Pi uses</span>
            <span className="th">{data?.servers.length ?? '…'}</span>
          </div>
          <div className="lines">
            {data && !data.servers.length && <div className="line muted">No servers yet. Add one, or bring them over from Claude Code below.</div>}
            {data?.servers.map((s) => (
              <div key={`${s.scope}:${s.name}`} className="line" style={{ gridTemplateColumns: 'auto minmax(160px, 1.1fr) minmax(200px, 2fr) 220px auto' }}>
                <Switch on={s.enabled} label={`${s.name} enabled`} onChange={(v) => patch(s, { enabled: v })} />
                <div>
                  <div className="title">{s.name}</div>
                  <div className="small muted">
                    {s.kind} · {s.scope}
                    {health.get(s.name) ? ` · Claude Code: ${health.get(s.name)}` : ''}
                  </div>
                </div>
                <div className="small" style={{ minWidth: 0 }}>
                  <div className="mono ellipsis" title={s.command ? `${s.command} ${s.args.join(' ')}` : s.url || ''}>{s.command ? `${s.command} ${s.args.join(' ')}` : s.url || '(override of a user server)'}</div>
                  {s.description && <div className="muted ellipsis">{s.description}</div>}
                  {s.env && Object.keys(s.env).length > 0 && <div className="muted ellipsis">env: {Object.keys(s.env).join(', ')}</div>}
                </div>
                <select className="field sm" value={s.exposure === 'codemode-deferred' ? 'codemode' : s.exposure} onChange={(e) => patch(s, { exposure: e.target.value })} aria-label="Exposure">
                  {EXPOSURES.map(([v, l]) => (
                    <option key={v} value={v}>{l.split(':')[0]}</option>
                  ))}
                </select>
                <div style={{ display: 'flex', gap: 4 }}>
                  <button className="btn ghost sm" onClick={() => setEdit({ server: s, scope: s.scope })}>Edit</button>
                  <button className="icon-btn" aria-label={`Remove ${s.name}`} onClick={() => confirm(`Remove ${s.name} from ${s.scope} mcp.json?`) && run(() => api.post('/api/mcp/remove', { scope: s.scope, cwd: cwd || undefined, name: s.name }).then(load), 'Removed (backup kept)')}>
                    <Icon.trash />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="region">
          <div className="region-head">
            <span className="label">Bring over from Claude Code</span>
            <span className="th">{importable.length} not in Pi yet</span>
            <span className="grow" />
            <button className="btn sm" disabled={!picked.size} onClick={() => run(() => api.post<{ imported: string[]; skipped: { name: string; why: string }[] }>('/api/mcp/import-claude', { names: [...picked] }).then((r) => { setPicked(new Set()); load(); return r; }), 'Imported (env values copied server-side, never shown)')}>
              Import {picked.size || ''}
            </button>
          </div>
          <p className="muted small" style={{ margin: '8px 0' }}>
            From <span className="mono">~/.claude.json</span> (user scope). {healthReport ? `Health is ${healthReport.source}'s last check${healthReport.checkedAt ? `, ${ago(healthReport.checkedAt)}` : ''}.` : ''} Secrets are copied file to file and never reach this page.
          </p>
          <div className="lines">
            {claude.map((c) => (
              <div key={c.name} className="line" style={{ gridTemplateColumns: 'auto minmax(160px, 1fr) minmax(200px, 2fr) auto' }}>
                <input
                  type="checkbox"
                  className="check"
                  aria-label={`Import ${c.name}`}
                  disabled={!c.supported || c.alreadyInPi}
                  checked={picked.has(c.name)}
                  onChange={(e) =>
                    setPicked((p) => {
                      const n = new Set(p);
                      if (e.target.checked) n.add(c.name);
                      else n.delete(c.name);
                      return n;
                    })
                  }
                  style={{ accentColor: 'var(--accent)', width: 15, height: 15 }}
                />
                <div>
                  <div className="title">{c.name}</div>
                  <div className="small muted">{c.type}</div>
                </div>
                <div className="mono small ellipsis muted">{c.command ? `${c.command} ${c.args.join(' ')}` : c.url}</div>
                <div>
                  {c.alreadyInPi ? (
                    <span className="chip accent">in Pi</span>
                  ) : !c.supported ? (
                    <span className="chip warn">SSE: not supported</span>
                  ) : health.get(c.name) ? (
                    <span className={`chip ${/ok|connected|healthy/i.test(health.get(c.name)!) ? '' : 'warn'}`}>{health.get(c.name)}</span>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      {edit && <McpDialog server={edit.server} scope={edit.scope} cwd={cwd} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); load(); }} />}
    </div>
  );
}

const recToText = (r?: Record<string, string>) => Object.entries(r || {}).map(([k, v]) => `${k}=${v}`).join('\n');
function textToRec(t: string) {
  const out: Record<string, string> = {};
  for (const line of t.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return out;
}

function McpDialog({ server, scope: initialScope, cwd, onClose, onSaved }: { server?: McpServer; scope: 'user' | 'project'; cwd: string; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(server?.name || '');
  const [scope, setScope] = useState<'user' | 'project'>(initialScope);
  const [kind, setKind] = useState<'stdio' | 'http'>(server?.kind === 'http' ? 'http' : 'stdio');
  const [command, setCommand] = useState(server?.command || '');
  const [args, setArgs] = useState((server?.args || []).join('\n'));
  const [env, setEnv] = useState(recToText(server?.env));
  const [url, setUrl] = useState(server?.url || '');
  const [headers, setHeaders] = useState(recToText(server?.headers));
  const [exposure, setExposure] = useState(server?.exposure || 'codemode');
  const [description, setDescription] = useState(server?.description || '');
  const [timeout, setTimeout_] = useState(server?.timeout ? String(server.timeout) : '');
  const run = useAction();

  const save = async () => {
    const config =
      kind === 'stdio'
        ? { command, args: args.split('\n').map((a) => a.trim()).filter(Boolean), env: textToRec(env) }
        : { url, headers: textToRec(headers) };
    const r = await run(() =>
      api.post('/api/mcp/save', {
        scope,
        cwd: cwd || undefined,
        name: name.trim(),
        originalName: server?.name,
        config: { ...config, exposure, description, timeout: timeout ? Number(timeout) : undefined, enabled: server?.enabled ?? true },
      }),
      'Saved (backup kept)',
    );
    if (r) onSaved();
  };

  return (
    <Dialog
      title={server ? `Edit ${server.name}` : 'Add MCP server'}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" onClick={save} disabled={!name.trim() || (kind === 'stdio' ? !command.trim() : !url.trim())}>Save</button>
        </>
      }
    >
      <div className="grid2">
        <label className="stack">
          <span className="label">Name</span>
          <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="letters, digits, _ and -" autoFocus={!server} />
        </label>
        <label className="stack">
          <span className="label">Where</span>
          <select className="field" value={scope} disabled={!!server} onChange={(e) => setScope(e.target.value as 'user' | 'project')}>
            <option value="user">User: every session</option>
            <option value="project" disabled={!cwd}>Project: {cwd || 'set a project folder first'}</option>
          </select>
        </label>
        <label className="stack">
          <span className="label">Transport</span>
          <select className="field" value={kind} onChange={(e) => setKind(e.target.value as 'stdio' | 'http')}>
            <option value="stdio">Local program (stdio)</option>
            <option value="http">Remote URL (streamable HTTP)</option>
          </select>
        </label>
        <label className="stack">
          <span className="label">Exposure</span>
          <select className="field" value={exposure} onChange={(e) => setExposure(e.target.value)}>
            {EXPOSURES.map(([v, l]) => (
              <option key={v} value={v}>{l}</option>
            ))}
          </select>
        </label>
      </div>
      {kind === 'stdio' ? (
        <div className="grid2">
          <label className="stack">
            <span className="label">Command</span>
            <input className="field mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" />
          </label>
          <label className="stack">
            <span className="label">Request timeout, seconds</span>
            <input className="field" value={timeout} onChange={(e) => setTimeout_(e.target.value.replace(/\D/g, ''))} placeholder="60" />
          </label>
          <label className="stack">
            <span className="label">Arguments, one per line</span>
            <textarea className="field mono" rows={4} value={args} onChange={(e) => setArgs(e.target.value)} placeholder={'-y\n@modelcontextprotocol/server-filesystem\n.'} />
          </label>
          <label className="stack">
            <span className="label">Environment, NAME=value per line</span>
            <textarea className="field mono" rows={4} value={env} onChange={(e) => setEnv(e.target.value)} placeholder={'API_KEY=${MY_API_KEY}'} />
            <span className="muted small">•••• keeps the stored value. Prefer {'${VAR}'} references over pasted secrets.</span>
          </label>
        </div>
      ) : (
        <div className="grid2">
          <label className="stack">
            <span className="label">URL</span>
            <input className="field mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" />
          </label>
          <label className="stack">
            <span className="label">Request timeout, seconds</span>
            <input className="field" value={timeout} onChange={(e) => setTimeout_(e.target.value.replace(/\D/g, ''))} placeholder="60" />
          </label>
          <label className="stack" style={{ gridColumn: '1 / -1' }}>
            <span className="label">Headers, Name=value per line</span>
            <textarea className="field mono" rows={3} value={headers} onChange={(e) => setHeaders(e.target.value)} placeholder={'Authorization=Bearer ${DOCS_TOKEN}'} />
            <span className="muted small">Leave empty for OAuth servers; sign in with <span className="mono">pi mcp login {name || '<name>'}</span>.</span>
          </label>
        </div>
      )}
      <label className="stack">
        <span className="label">Description: one sentence the model sees</span>
        <input className="field" value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
    </Dialog>
  );
}
