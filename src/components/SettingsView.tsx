import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ModelsView } from '../types';
import { api } from '../api';
import { Icon, Switch, useAction } from './ui';
import { PALETTES, currentPalette, setPalette, type Palette } from '../palette';

type Node = {
  $ref?: string;
  type?: string;
  enum?: unknown[];
  const?: unknown;
  anyOf?: Node[];
  items?: Node;
  properties?: Record<string, Node>;
  patternProperties?: Record<string, Node>;
  description?: string;
  default?: unknown;
  deprecated?: boolean;
  minimum?: number;
  maximum?: number;
};
type Schema = { properties: Record<string, Node>; $defs?: Record<string, Node> };
type SettingsData = {
  scope: 'user' | 'project';
  file: string;
  exists: boolean;
  values: Record<string, unknown>;
  schema: Schema | null;
  unknown: string[];
  deprecated: string[];
  internal: string[];
  elsewhere: Record<string, string>;
  globalOnly: string[];
};

/** Pi's settings, grouped the way its docs group them. Keys Pi adds later land in "Other". */
const SECTIONS: { title: string; keys: string[]; note?: string; closed?: boolean }[] = [
  { title: 'Models and thinking', keys: ['defaultModel', 'defaultThinkingLevel', 'enabledModels', 'modelThinkingLevels', 'thinkingBudgets', 'hideThinkingBlock'] },
  { title: 'Agent behaviour', keys: ['steeringMode', 'followUpMode', 'defaultTools', 'codemode', 'defaultProjectTrust', 'sessionDir', 'sessionShareDestination', 'doubleEscapeAction', 'treeFilterMode'] },
  { title: 'Context and compaction', keys: ['compaction', 'branchSummary'] },
  { title: 'Cost and caching', keys: ['cacheWarming', 'notices', 'warnings'] },
  { title: 'Network and retries', keys: ['transport', 'httpProxy', 'httpIdleTimeoutMs', 'websocketConnectTimeoutMs', 'retry'] },
  { title: 'Images', keys: ['images'] },
  { title: 'Resources', keys: ['packages', 'extensions', 'prompts', 'themes', 'enableSkillCommands'], note: 'Skills have their own page.' },
  { title: 'Shell and updates', keys: ['shellPath', 'shellCommandPrefix', 'npmCommand', 'selfUpdateCommand', 'collapseChangelog', 'enableAnalytics'] },
  {
    title: 'Terminal UI',
    note: 'Only affects Pi in a terminal.',
    closed: true,
    keys: ['theme', 'quietStartup', 'tuiMode', 'fullscreenExitOutput', 'fullscreenScrollbar', 'fullscreenCopyOnSelect', 'fullscreenWheelScrollLines', 'terminal', 'markdown', 'editorPaddingX', 'outputPad', 'autocompleteMaxVisible', 'showHardwareCursor', 'externalEditor'],
  },
];
const SPECIAL = new Set(['defaultProvider', 'defaultModel']);

const label = (k: string) =>
  k
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase())
    .replace(/\bms\b/, '(ms)')
    .replace(/\bhttp\b/i, 'HTTP')
    .replace(/\btui\b/i, 'TUI')
    .replace(/\bnpm\b/, 'npm');
const show = (v: unknown) => (v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v));

function resolve(n: Node, schema: Schema): Node {
  if (n.$ref) {
    const name = n.$ref.split('/').pop()!;
    return { ...(schema.$defs?.[name] || {}), ...n, $ref: undefined };
  }
  return n;
}

type Kind =
  | { kind: 'bool' }
  | { kind: 'number' }
  | { kind: 'text' }
  | { kind: 'list' }
  | { kind: 'choice'; options: unknown[]; number?: boolean }
  | { kind: 'group' }
  | { kind: 'json' };

function kindOf(n: Node): Kind {
  if (n.enum) return { kind: 'choice', options: n.enum };
  if (n.anyOf) {
    const consts = n.anyOf.filter((x) => 'const' in x).map((x) => x.const);
    const rest = n.anyOf.filter((x) => !('const' in x));
    if (!rest.length) return { kind: 'choice', options: consts };
    if (rest.every((x) => x.type === 'boolean')) return { kind: 'choice', options: [true, false, ...consts] };
    if (rest.every((x) => x.type === 'number' || x.type === 'integer')) return { kind: 'choice', options: consts, number: true };
    return { kind: 'json' };
  }
  if (n.type === 'boolean') return { kind: 'bool' };
  if (n.type === 'number' || n.type === 'integer') return { kind: 'number' };
  if (n.type === 'string') return { kind: 'text' };
  if (n.type === 'array' && n.items?.type === 'string') return { kind: 'list' };
  if (n.type === 'object' && n.properties && !n.patternProperties) return { kind: 'group' };
  return { kind: 'json' };
}

export function SettingsView({ models }: { models: ModelsView | null }) {
  const [scope, setScope] = useState<'user' | 'project'>(() => (localStorage.getItem('pc-settings-scope') as 'user' | 'project') || 'user');
  const [cwd, setCwd] = useState(() => localStorage.getItem('pc-settings-cwd') || '');
  const [data, setData] = useState<SettingsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const run = useAction();

  const load = useCallback(() => {
    if (scope === 'project' && !cwd.trim()) {
      setData(null);
      setError('Enter a project folder.');
      return;
    }
    api.get<SettingsData>(`/api/settings?scope=${scope}${scope === 'project' ? `&cwd=${encodeURIComponent(cwd.trim())}` : ''}`).then(
      (d) => {
        setData(d);
        setError(null);
      },
      (e) => setError(e.message),
    );
  }, [scope, cwd]);
  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);

  const patch = (body: { set?: Record<string, unknown>; unset?: string[]; rename?: { from: string; to: string } }) =>
    run(() => api.post<SettingsData>('/api/settings/patch', { scope, cwd: scope === 'project' ? cwd.trim() : undefined, ...body }).then(setData), 'Saved');
  const setVal = (path: string, v: unknown) => patch({ set: { [path]: v } });
  const unset = (path: string) => patch({ unset: [path] });

  const schema = data?.schema;
  const props = schema?.properties || {};
  const placed = new Set(SECTIONS.flatMap((s) => s.keys).concat([...SPECIAL]));
  const other = Object.keys(props).filter((k) => !placed.has(k) && !props[k].deprecated && !data?.internal.includes(k) && !(k in (data?.elsewhere || {})));
  const sections = [...SECTIONS, ...(other.length ? [{ title: 'Other', keys: other }] : [])];
  const query = q.trim().toLowerCase();
  const matches = (k: string) => !query || `${k} ${label(k)} ${resolve(props[k] || {}, schema || { properties: {} }).description || ''}`.toLowerCase().includes(query);
  const setCount = Object.keys(data?.values || {}).filter((k) => !data?.internal.includes(k)).length;

  return (
    <div className="page">
      <div className="page-inner">
        <div className="page-head">
          <h1 className="display">Settings</h1>
          <p>
            Pi's <span className="mono">settings.json</span>, built from Pi's own settings schema. Only what you change is written (with a backup first); everything else keeps Pi's default. Project settings override user settings in that project once it is trusted. Sessions already open read changes after a restart or <span className="mono">/reload</span>.
          </p>
        </div>
        <div className="toolbar">
          <div className="filters">
            {(['user', 'project'] as const).map((s) => (
              <button
                key={s}
                className={`chip${scope === s ? ' active' : ''}`}
                onClick={() => {
                  setScope(s);
                  localStorage.setItem('pc-settings-scope', s);
                }}
              >
                {s === 'user' ? 'Your settings' : 'A project'}
              </button>
            ))}
          </div>
          {scope === 'project' && (
            <input
              className="field sm mono"
              style={{ width: 360 }}
              placeholder="D:\\path\\to\\project"
              value={cwd}
              onChange={(e) => {
                setCwd(e.target.value);
                localStorage.setItem('pc-settings-cwd', e.target.value);
              }}
            />
          )}
          <span className="grow" />
          <input className="field sm" style={{ width: 240 }} placeholder="Find a setting" value={q} onChange={(e) => setQ(e.target.value)} />
          {data?.exists && (
            <button className="btn ghost sm" onClick={() => run(() => api.post('/api/open', { path: data.file }))} title={data.file}>
              <Icon.external /> File
            </button>
          )}
        </div>

        {error && <div className="note warn">{error}</div>}
        {data && !schema && <div className="note crit">Pi's settings schema was not found next to the Pi CLI, so the form cannot be built.</div>}
        {data && (
          <p className="small muted" style={{ margin: '4px 0 0' }}>
            <span className="mono">{data.file}</span> · {data.exists ? `${setCount} setting${setCount === 1 ? '' : 's'} set` : 'does not exist yet; it is created on the first change'}
          </p>
        )}

        {data && (data.unknown.length > 0 || data.deprecated.length > 0) && (
          <div className="note warn" style={{ marginTop: 16, display: 'grid', gap: 6 }}>
            {data.unknown.map((k) => (
              <div key={k}>
                <span className="mono">{k}</span>: Pi does not read this key.
                {k === 'models' && Array.isArray(data.values.models) && !data.values.enabledModels ? (
                  <>
                    {' '}It looks like the old name of <span className="mono">enabledModels</span> (the models Ctrl+P cycles through).{' '}
                    <button className="linkish" onClick={() => patch({ rename: { from: 'models', to: 'enabledModels' } })}>Rename it</button>
                  </>
                ) : (
                  <>
                    {' '}
                    <button className="linkish" onClick={() => confirm(`Remove ${k} from settings.json?`) && unset(k)}>Remove it</button>
                  </>
                )}
              </div>
            ))}
            {data.deprecated.map((k) => (
              <div key={k}>
                <span className="mono">{k}</span>: {props[k]?.description || 'deprecated'}
              </div>
            ))}
          </div>
        )}

        {data &&
          schema &&
          sections.map((sec) => {
            const keys = sec.keys.filter((k) => (props[k] || SPECIAL.has(k)) && matches(k));
            if (!keys.length) return null;
            const body = (
              <div className="lines">
                {keys.map((k) =>
                  k === 'defaultModel' ? (
                    <DefaultModel key={k} values={data.values} models={models} onSet={(prov, model) => patch(prov ? { set: { defaultProvider: prov, defaultModel: model } } : { unset: ['defaultProvider', 'defaultModel'] })} />
                  ) : k === 'enabledModels' ? (
                    <EnabledModels key={k} value={data.values.enabledModels as string[] | undefined} models={models} node={props[k]} onSet={(v) => (v ? setVal(k, v) : unset(k))} />
                  ) : (
                    <Field key={k} path={k} node={props[k]} schema={schema} value={data.values[k]} disabled={scope === 'project' && data.globalOnly.includes(k)} onSet={setVal} onUnset={unset} />
                  ),
                )}
              </div>
            );
            return (
              <div key={sec.title} className="region">
                {sec.closed && !query ? (
                  <details>
                    <summary className="region-head" style={{ cursor: 'pointer', listStyle: 'none' }}>
                      <span className="label grow">{sec.title}</span>
                      <span className="th">{sec.note}</span>
                    </summary>
                    {body}
                  </details>
                ) : (
                  <>
                    <div className="region-head">
                      <span className="label grow">{sec.title}</span>
                      {sec.note && <span className="th">{sec.note}</span>}
                    </div>
                    {body}
                  </>
                )}
              </div>
            );
          })}

        {(!query || 'theme colours look pi console'.includes(query)) && <ConsoleLook />}
      </div>
    </div>
  );
}

/** The console's own look: kept in this browser, not in Pi's settings. */
function ConsoleLook() {
  const [palette, setCurrent] = useState<Palette>(currentPalette);
  return (
    <div className="region">
      <div className="region-head">
        <span className="label grow">Pi Console</span>
        <span className="th">kept in this browser, not in settings.json</span>
      </div>
      <div className="lines">
        <div className="line setting">
          <div style={{ minWidth: 0 }}>
            <div id="console-theme-label">Theme</div>
            <div className="small muted">Colours and type of this console. Night mode is the moon button at the top.</div>
          </div>
          <div className="setting-control filters" role="radiogroup" aria-labelledby="console-theme-label">
            {PALETTES.map((p) => (
              <button
                key={p.id}
                className={`chip${palette === p.id ? ' active' : ''}`}
                role="radio"
                aria-checked={palette === p.id}
                onClick={() => {
                  setPalette(p.id);
                  setCurrent(p.id);
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="setting-reset" />
        </div>
      </div>
    </div>
  );
}

/* ---------------- one setting ---------------- */

function Field({ path, node: raw, schema, value, disabled, onSet, onUnset, depth = 0 }: { path: string; node: Node; schema: Schema; value: unknown; disabled?: boolean; onSet: (p: string, v: unknown) => void; onUnset: (p: string) => void; depth?: number }) {
  const node = resolve(raw, schema);
  const k = kindOf(node);
  const key = path.split('.').pop()!;
  const isSet = value !== undefined;

  if (k.kind === 'group') {
    return (
      <div className="setting-group" style={{ ['--depth' as string]: depth }}>
        <div className="setting-head">
          <b>{label(key)}</b>
          {node.description && <span className="small muted"> {node.description}</span>}
        </div>
        <div className="lines">
          {Object.entries(node.properties || {}).map(([sub, n]) => (
            <Field key={sub} path={`${path}.${sub}`} node={n} schema={schema} value={(value as Record<string, unknown> | undefined)?.[sub]} disabled={disabled} onSet={onSet} onUnset={onUnset} depth={depth + 1} />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className={`line setting${isSet ? ' is-set' : ''}`}>
      <div style={{ minWidth: 0 }}>
        <div>
          {label(key)} <span className="mono small muted">{path}</span>
        </div>
        {node.description && <div className="small muted">{node.description}</div>}
        {disabled && <div className="small warn-text">Read only from your user settings.</div>}
      </div>
      <div className="setting-control">
        <Control k={k} node={node} value={value} disabled={disabled} onSet={(v) => onSet(path, v)} />
      </div>
      <div className="setting-reset">
        {isSet ? (
          <button className="linkish small" onClick={() => onUnset(path)} title={`Remove from the file; Pi uses ${node.default !== undefined ? show(node.default) : 'its default'}`}>
            reset
          </button>
        ) : (
          <span className="small muted" title={`Not set: Pi uses its default${node.default !== undefined ? ` (${show(node.default) || '""'})` : ''}`}>default</span>
        )}
      </div>
    </div>
  );
}

function Control({ k, node, value, disabled, onSet }: { k: Kind; node: Node; value: unknown; disabled?: boolean; onSet: (v: unknown) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const commitText = (parse: (s: string) => unknown) => {
    if (draft === null) return;
    try {
      const v = parse(draft);
      setBad(false);
      setDraft(null);
      if (JSON.stringify(v) !== JSON.stringify(value)) onSet(v);
    } catch {
      setBad(true);
    }
  };

  if (k.kind === 'bool') {
    const on = value === undefined ? node.default === true : value === true;
    return <Switch on={on} label="toggle" disabled={disabled} onChange={(v) => onSet(v)} />;
  }
  if (k.kind === 'choice') {
    const custom = k.number && typeof value === 'number';
    return (
      <span style={{ display: 'inline-flex', gap: 6 }}>
        <select
          className="field sm"
          disabled={disabled}
          value={value === undefined ? '' : custom ? '__number' : JSON.stringify(value)}
          onChange={(e) => {
            const v = e.target.value;
            if (v === '') return;
            if (v === '__number') return onSet(typeof node.default === 'number' ? node.default : 0);
            onSet(JSON.parse(v));
          }}
        >
          <option value="">{value === undefined ? `default${node.default !== undefined ? ` (${show(node.default)})` : ''}` : 'choose…'}</option>
          {k.options.map((o) => (
            <option key={JSON.stringify(o)} value={JSON.stringify(o)}>{String(o)}</option>
          ))}
          {k.number && <option value="__number">a number…</option>}
        </select>
        {custom && <input className="field sm" type="number" style={{ width: 110 }} disabled={disabled} value={draft ?? String(value)} onChange={(e) => setDraft(e.target.value)} onBlur={() => commitText((s) => Number(s))} />}
      </span>
    );
  }
  if (k.kind === 'number')
    return (
      <input
        className={`field sm${bad ? ' bad' : ''}`}
        type="number"
        style={{ width: 150 }}
        disabled={disabled}
        min={node.minimum}
        max={node.maximum && node.maximum < 1e12 ? node.maximum : undefined}
        placeholder={node.default !== undefined ? String(node.default) : ''}
        value={draft ?? (value === undefined ? '' : String(value))}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => commitText((s) => {
          if (s.trim() === '') throw new Error('empty');
          const n = Number(s);
          if (!Number.isFinite(n)) throw new Error('nan');
          return n;
        })}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
    );
  if (k.kind === 'text')
    return (
      <input
        className="field sm mono"
        style={{ width: 280 }}
        disabled={disabled}
        placeholder={node.default !== undefined ? String(node.default) : ''}
        value={draft ?? (typeof value === 'string' ? value : '')}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => commitText((s) => s)}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        spellCheck={false}
      />
    );
  if (k.kind === 'list')
    return (
      <textarea
        className="field sm mono"
        rows={Math.min(8, Math.max(2, (Array.isArray(value) ? value.length : 0) + 1))}
        style={{ width: 320 }}
        disabled={disabled}
        placeholder="one per line"
        value={draft ?? (Array.isArray(value) ? value.join('\n') : '')}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => commitText((s) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean))}
        spellCheck={false}
      />
    );
  return (
    <textarea
      className={`field sm mono${bad ? ' bad' : ''}`}
      rows={4}
      style={{ width: 320 }}
      disabled={disabled}
      placeholder="JSON"
      value={draft ?? (value === undefined ? '' : JSON.stringify(value, null, 2))}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => commitText((s) => JSON.parse(s))}
      spellCheck={false}
      title={bad ? 'Not valid JSON' : ''}
    />
  );
}

/* ---------------- models ---------------- */

function DefaultModel({ values, models, onSet }: { values: Record<string, unknown>; models: ModelsView | null; onSet: (provider: string | null, model?: string) => void }) {
  const cur = values.defaultProvider && values.defaultModel ? `${values.defaultProvider}/${values.defaultModel}` : '';
  const list = useMemo(() => (models?.models || []).map((m) => `${m.provider}/${m.id}`), [models]);
  return (
    <div className={`line setting${cur ? ' is-set' : ''}`}>
      <div>
        <div>
          Default model <span className="mono small muted">defaultProvider · defaultModel</span>
        </div>
        <div className="small muted">The model new sessions start with (Ctrl+S in Pi's model picker).</div>
      </div>
      <div className="setting-control">
        <select className="field sm" value={cur} onChange={(e) => e.target.value && onSet(e.target.value.split('/')[0], e.target.value.split('/').slice(1).join('/'))} style={{ maxWidth: 320 }}>
          <option value="">{cur ? 'choose…' : 'automatic'}</option>
          {cur && !list.includes(cur) && <option value={cur}>{cur} (not available now)</option>}
          {list.map((m) => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>
      </div>
      <div className="setting-reset">{cur ? <button className="linkish small" onClick={() => onSet(null)}>reset</button> : <span className="small muted">default</span>}</div>
    </div>
  );
}

function EnabledModels({ value, models, node, onSet }: { value: string[] | undefined; models: ModelsView | null; node: Node; onSet: (v: string[] | null) => void }) {
  const [add, setAdd] = useState('');
  const list = value || [];
  const all = useMemo(() => (models?.models || []).map((m) => `${m.provider}/${m.id}`), [models]);
  return (
    <div className={`line setting${value ? ' is-set' : ''}`}>
      <div style={{ minWidth: 0 }}>
        <div>
          Models to cycle <span className="mono small muted">enabledModels</span>
        </div>
        <div className="small muted">{node.description} Exact names, globs such as anthropic/*, and an optional :thinking suffix all work.</div>
        <div className="filters" style={{ marginTop: 8 }}>
          {list.map((m) => (
            <span key={m} className="chip active" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              {m}
              <button className="icon-btn sm" style={{ width: 16, height: 16, color: 'inherit' }} aria-label={`Remove ${m}`} onClick={() => onSet(list.filter((x) => x !== m).length ? list.filter((x) => x !== m) : null)}>
                <Icon.close />
              </button>
            </span>
          ))}
          {!list.length && <span className="small muted">All available models.</span>}
        </div>
      </div>
      <div className="setting-control">
        <form
          style={{ display: 'flex', gap: 6 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (add.trim() && !list.includes(add.trim())) onSet([...list, add.trim()]);
            setAdd('');
          }}
        >
          <input className="field sm mono" list="pc-all-models" style={{ width: 240 }} value={add} onChange={(e) => setAdd(e.target.value)} placeholder="provider/model or pattern" />
          <datalist id="pc-all-models">
            {all.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <button className="btn ghost sm" disabled={!add.trim()}>Add</button>
        </form>
      </div>
      <div className="setting-reset">{value ? <button className="linkish small" onClick={() => onSet(null)}>reset</button> : <span className="small muted">all</span>}</div>
    </div>
  );
}
