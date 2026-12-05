import { useEffect, useMemo, useState } from 'react';
import type { Live, Meta, ModelsView, Session } from '../types';
import { api, shortPath } from '../api';
import { Dialog, useAction } from './ui';

export type NewSessionDefaults = {
  cwd?: string;
  name?: string;
  groupId?: string;
  parentSessionId?: string;
  /** A session started "in" something a plugin knows (its server adds the context): plugin id, its key, shown name. */
  context?: { plugin: string; key: string; label: string };
  prompt?: string;
};

const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function NewSessionDialog({
  sessions,
  meta,
  models,
  home,
  defaults,
  onClose,
  onCreated,
}: {
  sessions: Session[];
  meta: Meta;
  models: ModelsView | null;
  home: string;
  defaults: NewSessionDefaults;
  onClose: () => void;
  onCreated: (l: Live) => void;
}) {
  const recentCwds = useMemo(() => {
    const seen = new Map<string, number>();
    for (const s of sessions) if (s.cwd && !seen.has(s.cwd)) seen.set(s.cwd, s.updatedMs);
    return [...seen.keys()].slice(0, 30);
  }, [sessions]);
  const [cwd, setCwd] = useState(defaults.cwd || recentCwds[0] || home);
  const [name, setName] = useState(defaults.name || '');
  const [model, setModel] = useState(models?.defaultModel || '');
  const [thinking, setThinking] = useState(models?.defaultThinking || 'high');
  const [place, setPlace] = useState(defaults.parentSessionId ? `s:${defaults.parentSessionId}` : defaults.groupId ? `g:${defaults.groupId}` : '');
  const [prompt, setPrompt] = useState(defaults.prompt || '');
  const [noSkills, setNoSkills] = useState(false);
  const [noMcp, setNoMcp] = useState(false);
  const [noContextFiles, setNoContextFiles] = useState(false);
  const [extra, setExtra] = useState('');
  const [busy, setBusy] = useState(false);
  const [cwdCheck, setCwdCheck] = useState<{ absolute: boolean; exists: boolean; isDir: boolean } | null>(null);
  const run = useAction();

  useEffect(() => {
    let stop = false;
    const t = setTimeout(() => {
      const c = cwd.trim();
      if (!c) return setCwdCheck(null);
      api.get<{ absolute: boolean; exists: boolean; isDir: boolean }>(`/api/fs/check?path=${encodeURIComponent(c)}`).then((r) => !stop && setCwdCheck(r), () => !stop && setCwdCheck(null));
    }, 250);
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [cwd]);
  const cwdMissing = !!cwdCheck && cwdCheck.absolute && !cwdCheck.exists;
  const cwdBad = !!cwdCheck && (!cwdCheck.absolute || (cwdCheck.exists && !cwdCheck.isDir));

  const modelOptions = useMemo(() => {
    if (!models) return [];
    const all = models.models.map((m) => `${m.provider}/${m.id}`);
    const scoped = models.scoped.filter((s) => all.includes(s));
    return [...scoped, ...all.filter((x) => !scoped.includes(x))];
  }, [models]);

  const groupPath = (id: string): string => {
    const g = meta.groups.find((x) => x.id === id);
    if (!g) return '';
    return g.parentId ? `${groupPath(g.parentId)} / ${g.name}` : g.name;
  };
  const parentSession = place.startsWith('s:') ? sessions.find((s) => s.id === place.slice(2)) : undefined;

  const create = async () => {
    setBusy(true);
    const l = await run(() =>
      api.post<Live>('/api/live/create', {
        cwd: cwd.trim(),
        createFolder: cwdMissing,
        name: name.trim() || undefined,
        model: model || undefined,
        thinking: thinking || undefined,
        plugin: defaults.context?.plugin,
        contextKey: defaults.context?.key,
        groupId: place.startsWith('g:') ? place.slice(2) : undefined,
        parentSessionFile: parentSession?.file,
        prompt: prompt.trim() || undefined,
        appendSystemPrompt: extra.trim() || undefined,
        noSkills,
        noMcp,
        noContextFiles,
      }),
    );
    setBusy(false);
    if (l) onCreated(l);
  };

  return (
    <Dialog
      title={defaults.context ? `New session in ${defaults.context.label}` : 'New session'}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" onClick={create} disabled={busy || !cwd.trim() || cwdBad}>
            {busy ? <span className="spin" /> : null} {prompt.trim() ? 'Start and send' : 'Start'}
          </button>
        </>
      }
    >
      <div className="grid2">
        <label className="stack">
          <span className="label">Name</span>
          <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Fix the export bug" autoFocus />
        </label>
        <label className="stack">
          <span className="label">Working folder</span>
          <input className="field mono" list="pc-cwds" value={cwd} onChange={(e) => setCwd(e.target.value)} spellCheck={false} />
          <datalist id="pc-cwds">
            {recentCwds.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
          {cwdMissing && <span className="small accent-text">New folder: it will be created.</span>}
          {cwdBad && <span className="small crit-text">{cwdCheck?.absolute ? 'That is a file, not a folder.' : 'Give a full path, e.g. D:\\Projects\\app'}</span>}
        </label>
        <label className="stack">
          <span className="label">Model</span>
          <select className="field" value={model} onChange={(e) => setModel(e.target.value)}>
            <option value="">Default{models?.defaultModel ? ` (${models.defaultModel})` : ''}</option>
            {modelOptions.map((m, i) => (
              <option key={m} value={m}>
                {i < (models?.scoped.length || 0) ? '★ ' : ''}
                {m}
              </option>
            ))}
          </select>
        </label>
        <label className="stack">
          <span className="label">Thinking</span>
          <select className="field" value={thinking} onChange={(e) => setThinking(e.target.value)}>
            {LEVELS.map((l) => (
              <option key={l} value={l}>{l}</option>
            ))}
          </select>
        </label>
        <label className="stack" style={{ gridColumn: '1 / -1' }}>
          <span className="label">Put it in</span>
          <select className="field" value={place} onChange={(e) => setPlace(e.target.value)}>
            <option value="">Its folder ({shortPath(cwd, home) || 'working folder'})</option>
            {meta.groups.length > 0 && (
              <optgroup label="Groups">
                {meta.groups.map((g) => (
                  <option key={g.id} value={`g:${g.id}`}>{groupPath(g.id)}</option>
                ))}
              </optgroup>
            )}
            <optgroup label="Nest under a session">
              {sessions.filter((s) => !s.archived).slice(0, 60).map((s) => (
                <option key={s.id} value={`s:${s.id}`}>{s.title.slice(0, 80)}</option>
              ))}
            </optgroup>
          </select>
          {parentSession && <span className="muted small">Pi records the parent in the new session's header, so the nesting also holds in Pi's own picker data.</span>}
        </label>
      </div>
      <label className="stack">
        <span className="label">First message (optional)</span>
        <textarea className="field" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Leave empty to open the session and write later." />
      </label>
      <details>
        <summary className="label" style={{ cursor: 'pointer' }}>More options</summary>
        <div style={{ display: 'grid', gap: 12, marginTop: 12 }}>
          <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap' }}>
            <label className="check"><input type="checkbox" checked={noSkills} onChange={(e) => setNoSkills(e.target.checked)} /> No skills</label>
            <label className="check"><input type="checkbox" checked={noMcp} onChange={(e) => setNoMcp(e.target.checked)} /> No MCP servers</label>
            <label className="check"><input type="checkbox" checked={noContextFiles} onChange={(e) => setNoContextFiles(e.target.checked)} /> No AGENTS.md / CLAUDE.md</label>
          </div>
          <label className="stack">
            <span className="label">Add to the system prompt</span>
            <textarea className="field" rows={3} value={extra} onChange={(e) => setExtra(e.target.value)} placeholder={defaults.context ? `What ${defaults.context.label} is and where it lives is added already.` : ''} />
          </label>
        </div>
      </details>
    </Dialog>
  );
}
