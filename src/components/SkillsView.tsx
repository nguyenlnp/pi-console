import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Skill, SkillsView as SV } from '../types';
import { api, compact, shortPath } from '../api';
import { Dialog, Markdown, Switch, useAction } from './ui';

const PAGE = 150;
type Show = 'all' | 'on' | 'off' | 'problems';

function globToRegex(glob: string) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

export function SkillsView({ home }: { home: string }) {
  const [data, setData] = useState<SV | null>(null);
  const [q, setQ] = useState('');
  const [show, setShow] = useState<Show>('all');
  const [root, setRoot] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pattern, setPattern] = useState('');
  const [reading, setReading] = useState<(Skill & { text: string; files: string[] }) | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useAction();

  const load = useCallback(() => api.get<SV>('/api/skills').then(setData, () => {}), []);
  useEffect(() => {
    load();
  }, [load]);

  const list = useMemo(() => {
    if (!data) return [];
    const s = q.trim().toLowerCase();
    return data.skills.filter(
      (k) =>
        (!root || k.root === root) &&
        (show === 'all' || (show === 'on' && k.loaded) || (show === 'off' && !k.enabled) || (show === 'problems' && (!k.valid || k.duplicateOf))) &&
        (!s || k.name.toLowerCase().includes(s) || k.description.toLowerCase().includes(s)),
    );
  }, [data, q, show, root]);

  // families of names that are easy to switch off together
  const families = useMemo(() => {
    if (!data) return [];
    const counts = new Map<string, number>();
    for (const k of data.skills) {
      const m = /-([a-z0-9]+)$/.exec(k.name);
      if (m) counts.set(m[1], (counts.get(m[1]) || 0) + (k.loaded ? 1 : 0));
    }
    return [...counts.entries()].filter(([, n]) => n >= 15).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([suffix, n]) => ({ pattern: `!**/*-${suffix}`, n }));
  }, [data]);

  const patternMatches = useMemo(() => {
    if (!data || !/^!.+/.test(pattern.trim())) return null;
    const re = globToRegex(pattern.trim().slice(1));
    return data.skills.filter((k) => re.test(k.dir.replace(/\\/g, '/'))).length;
  }, [pattern, data]);

  const toggle = async (dirs: string[], enabled: boolean) => {
    setBusy(true);
    await run(() => api.post('/api/skills/enable', { dirs, enabled }).then(load), enabled ? 'Turned on' : 'Turned off');
    setSelected(new Set());
    setBusy(false);
  };
  const setPat = async (p: string, on: boolean) => {
    setBusy(true);
    await run(() => api.post('/api/skills/pattern', { pattern: p, on }).then(load), on ? 'Pattern added' : 'Pattern removed');
    setBusy(false);
  };

  const heavy = (data?.estPromptTokens || 0) > 30_000;
  const visibleDirs = list.map((k) => k.dir);

  return (
    <div className="page">
      <div className="page-inner">
        <div className="page-head">
          <h1 className="display">Skills</h1>
          <p>
            Pi lists every loaded skill (name, description, location) in the system prompt of <b>every request</b> and reads the full instructions only when a task calls for them. Switches write <span className="mono">-path</span> and <span className="mono">!pattern</span> entries to <span className="mono">skills</span> in Pi's settings.json (backed up first); new sessions use them.
          </p>
        </div>

        {data ? (
          <>
            <div className="kpis">
              <div className="kpi">
                <div className="num">{data.loaded.toLocaleString()}</div>
                <div className="label">loaded of {data.total.toLocaleString()}</div>
              </div>
              <div className="kpi">
                <div className={`num${heavy ? ' warn-text' : ''}`}>≈{compact(data.estPromptTokens)}</div>
                <div className="label">tokens per request</div>
              </div>
              {data.roots.map((r) => (
                <div key={r.id} className="kpi">
                  <div className="num">{r.enabled.toLocaleString()}</div>
                  <div className="label" title={r.dir}>{r.label.length > 34 ? shortPath(r.dir, home) : r.label}</div>
                </div>
              ))}
            </div>
            {heavy && (
              <div className="note warn">
                <b>Heavy:</b> about {compact(data.estPromptTokens)} tokens of skill listings go out with every message, before you type a word. That costs money on each turn, and models with a 200k context (Haiku 4.5, Opus 4.5) overflow on the first request. Turn off families you do not use below; skills stay on disk and <span className="mono">/skill:name</span> still works for any skill you keep.
              </div>
            )}

            <div className="region">
              <div className="region-head">
                <span className="label">Turn off by pattern</span>
                <span className="grow" />
              </div>
              <div className="lines">
                {data.patterns.map((p) => (
                  <div key={p} className="line" style={{ gridTemplateColumns: '1fr auto' }}>
                    <span className="mono">{p}</span>
                    <button className="btn ghost sm" disabled={busy} onClick={() => setPat(p, false)}>Remove</button>
                  </div>
                ))}
                {families
                  .filter((f) => !data.patterns.includes(f.pattern))
                  .map((f) => (
                    <div key={f.pattern} className="line" style={{ gridTemplateColumns: '1fr auto' }}>
                      <span>
                        <span className="mono">{f.pattern}</span> <span className="muted small">· suggestion · {f.n} loaded skills end in this word</span>
                      </span>
                      <button className="btn sm" disabled={busy} onClick={() => setPat(f.pattern, true)}>Turn off {f.n}</button>
                    </div>
                  ))}
                <div className="line" style={{ gridTemplateColumns: '1fr auto' }}>
                  <span style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                    <input className="field sm mono" style={{ maxWidth: 360 }} placeholder="!**/*-automation" value={pattern} onChange={(e) => setPattern(e.target.value)} />
                    {patternMatches !== null && <span className="muted small">matches {patternMatches}</span>}
                  </span>
                  <button className="btn ghost sm" disabled={busy || !/^!.+/.test(pattern.trim())} onClick={() => setPat(pattern.trim(), true).then(() => setPattern(''))}>Add pattern</button>
                </div>
              </div>
            </div>

            <div className="region">
              <div className="region-head">
                <span className="label">Where skills come from</span>
              </div>
              <div className="lines">
                {data.roots.map((r) => (
                  <div key={r.id} className="line" style={{ gridTemplateColumns: '1fr auto auto' }}>
                    <span>
                      {r.label} <span className="mono small muted">{shortPath(r.dir, home)}</span>
                    </span>
                    <span className="small muted">{r.enabled} of {r.count} loaded</span>
                    {r.source === 'settings' ? (
                      <button className="btn ghost sm" onClick={() => run(() => api.post('/api/skills/root', { dir: r.entry, on: false }).then(load), 'Folder removed')}>Remove folder</button>
                    ) : (
                      <span className="th">auto</span>
                    )}
                  </div>
                ))}
                {!data.claudeSkillsAdded && (
                  <div className="line" style={{ gridTemplateColumns: '1fr auto' }}>
                    <span>
                      Claude Code skills <span className="mono small muted">{shortPath(data.claudeSkillsDir, home)}</span>{' '}
                      <span className="muted small">· adding it raises the prompt size further</span>
                    </span>
                    <button className="btn ghost sm" onClick={() => run(() => api.post('/api/skills/root', { dir: data.claudeSkillsDir, on: true }).then(load), 'Folder added')}>Add folder</button>
                  </div>
                )}
              </div>
            </div>

            <div className="region">
              <div className="region-head">
                <span className="label">All skills</span>
                <span className="th">{list.length.toLocaleString()}</span>
              </div>
              <div className="toolbar">
                <input className="field sm" style={{ maxWidth: 320 }} placeholder="Search names and descriptions" value={q} onChange={(e) => { setQ(e.target.value); setLimit(PAGE); }} />
                <div className="filters">
                  {(['all', 'on', 'off', 'problems'] as Show[]).map((s) => (
                    <button key={s} className={`chip${show === s ? ' active' : ''}`} onClick={() => { setShow(s); setLimit(PAGE); }}>{s}</button>
                  ))}
                </div>
                <select className="field sm" style={{ width: 'auto' }} value={root} onChange={(e) => setRoot(e.target.value)}>
                  <option value="">Every folder</option>
                  {data.roots.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                </select>
                <span className="grow" />
                {selected.size > 0 ? (
                  <>
                    <span className="small muted">{selected.size} selected</span>
                    <button className="btn ghost sm" disabled={busy} onClick={() => toggle([...selected], true)}>Turn on</button>
                    <button className="btn sm" disabled={busy} onClick={() => toggle([...selected], false)}>Turn off</button>
                  </>
                ) : (
                  list.length > 0 && list.length < data.total && (
                    <>
                      <button className="btn ghost sm" disabled={busy} onClick={() => toggle(visibleDirs, true)}>All {list.length} on</button>
                      <button className="btn ghost sm" disabled={busy} onClick={() => toggle(visibleDirs, false)}>All {list.length} off</button>
                    </>
                  )
                )}
              </div>
              <div className="lines">
                {list.slice(0, limit).map((k) => (
                  <div key={k.dir} className="line" style={{ gridTemplateColumns: 'auto auto minmax(160px, 1fr) minmax(240px, 3fr) auto' }}>
                    <input
                      type="checkbox"
                      aria-label={`Select ${k.name}`}
                      checked={selected.has(k.dir)}
                      onChange={(e) => setSelected((s) => { const n = new Set(s); if (e.target.checked) n.add(k.dir); else n.delete(k.dir); return n; })}
                      style={{ accentColor: 'var(--accent)', width: 15, height: 15 }}
                    />
                    <Switch on={k.enabled} label={`${k.name} on`} disabled={busy} onChange={(v) => toggle([k.dir], v)} />
                    <button className="linkish title" style={{ textAlign: 'left', color: 'var(--ink)', textDecoration: 'none' }} onClick={() => run(() => api.get<Skill & { text: string; files: string[] }>(`/api/skills/read?dir=${encodeURIComponent(k.dir)}`)).then((r) => r && setReading(r))}>
                      {k.name}
                    </button>
                    <span className="small muted ellipsis" title={k.description}>{k.description || 'No description: Pi will not load it'}</span>
                    <span style={{ display: 'flex', gap: 4 }}>
                      {k.why?.startsWith('!') && <span className="chip" title={k.why}>pattern</span>}
                      {!k.valid && <span className="chip crit">invalid</span>}
                      {k.duplicateOf && <span className="chip warn" title={k.duplicateOf}>duplicate name</span>}
                      {k.manualOnly && <span className="chip">manual</span>}
                    </span>
                  </div>
                ))}
              </div>
              {list.length > limit && (
                <div className="toolbar">
                  <button className="btn ghost" onClick={() => setLimit(limit + PAGE * 2)}>Show more ({(list.length - limit).toLocaleString()} left)</button>
                </div>
              )}
            </div>
          </>
        ) : (
          <span className="spin" />
        )}
      </div>
      {reading && (
        <Dialog title={reading.name} onClose={() => setReading(null)} wide>
          <div className="small muted mono">{reading.dir}</div>
          <div className="small muted">Files: {reading.files.join(', ')}</div>
          <div style={{ maxHeight: '60vh', overflow: 'auto', borderTop: '1px solid var(--line)', paddingTop: 12 }}>
            <Markdown text={reading.text.replace(/^---[\s\S]*?---\s*/, '')} />
          </div>
          <div className="actions">
            <button className="btn ghost" onClick={() => run(() => api.post('/api/open', { path: reading.dir }))}>Open folder</button>
            <button className="btn" onClick={() => toggle([reading.dir], !reading.enabled).then(() => setReading(null))}>{reading.enabled ? 'Turn off' : 'Turn on'}</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
