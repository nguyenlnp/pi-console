import { useCallback, useEffect, useMemo, useState, type MouseEvent } from 'react';
import type { ArchiveRule, Group, Live, ModelsView, Session, SessionsView } from '../types';
import { api, ago, money, onSessionsChanged, shortPath, useLive } from '../api';
import { rangeFor, refreshUsage, totals, useUsage } from '../usage';
import { SessionTree, type DragItem, type DropTarget, type Filter } from './SessionTree';
import { ChatView } from './ChatView';
import { NewSessionDialog, type NewSessionDefaults } from './NewSessionDialog';
import { Dialog, Icon, Menu, Ring, useAction, useToast, type MenuItem } from './ui';

const normPath = (p: string | null | undefined) => String(p || '').toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');

type Current = { kind: 'session'; id: string } | { kind: 'live'; liveId: string } | null;

export function SessionsPage({
  home,
  models,
  newSession,
  setNewSession,
  onOpenUsage,
}: {
  home: string;
  models: ModelsView | null;
  newSession: NewSessionDefaults | null;
  setNewSession: (d: NewSessionDefaults | null) => void;
  onOpenUsage: () => void;
}) {
  const [view, setView] = useState<SessionsView | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [cur, setCur] = useState<Current>(() => {
    const id = sessionStorage.getItem('pc-current');
    return id ? { kind: 'session', id } : null;
  });
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [groupDialog, setGroupDialog] = useState<{ mode: 'new' | 'rename'; group?: Group; parentId?: string | null } | null>(null);
  const [moveDialog, setMoveDialog] = useState<Session | null>(null);
  const [deleteDialog, setDeleteDialog] = useState<Session | null>(null);
  const [folderDialog, setFolderDialog] = useState(false);
  const [cleanupDialog, setCleanupDialog] = useState(false);
  const [trash, setTrash] = useState<{ folder: string; count: number; bytes: number } | null>(null);
  const openTrash = () => run(() => api.get<{ folder: string; count: number; bytes: number }>('/api/sessions/trash')).then((t) => t && setTrash(t));
  const live = useLive();
  const run = useAction();
  const toast = useToast();
  const { usage, refreshing } = useUsage();
  const spend = useMemo(() => (usage ? { today: totals(usage, rangeFor('today')).cost, week: totals(usage, rangeFor('7d')).cost, month: totals(usage, rangeFor('30d')).cost } : null), [usage]);

  const load = useCallback(() => api.get<SessionsView>('/api/sessions').then(setView).catch(() => {}), []);
  useEffect(() => {
    load();
    const off = onSessionsChanged(load);
    const t = setInterval(load, 30_000); // picks up sessions written by terminals
    return () => {
      off();
      clearInterval(t);
    };
  }, [load]);
  // live list changes (open/close/status) are cheap to merge; refetch to keep flags right
  const liveKey = live.map((l) => `${l.liveId}:${l.status}:${l.sessionFile}`).join('|');
  useEffect(() => {
    load();
  }, [liveKey, load]);

  useEffect(() => {
    if (cur?.kind === 'session') sessionStorage.setItem('pc-current', cur.id);
  }, [cur]);

  // a new process gets its session file once something is sent: follow it into the list
  useEffect(() => {
    if (cur?.kind !== 'live' || !view) return;
    const s = view.sessions.find((x) => x.liveId === cur.liveId);
    if (s) setCur({ kind: 'session', id: s.id });
  }, [cur, view]);

  const sessions = view?.sessions || [];
  const session = cur?.kind === 'session' ? sessions.find((s) => s.id === cur.id) || null : null;
  const liveId = cur?.kind === 'live' ? cur.liveId : session?.liveId || null;
  const liveExists = !liveId || live.some((l) => l.liveId === liveId);

  const select = (s: Session) => setCur({ kind: 'session', id: s.id });
  const opened = (l: Live) => {
    const s = l.sessionFile ? sessions.find((x) => x.file.toLowerCase() === l.sessionFile!.toLowerCase()) : undefined;
    setCur(s ? { kind: 'session', id: s.id } : { kind: 'live', liveId: l.liveId });
    load();
  };

  // ---- placement
  const place = (sessionId: string, p: { groupId?: string; parentSessionId?: string } | null, msg?: string) =>
    run(() => api.post('/api/sessions/place', { sessionId, place: p }).then(load), msg);

  const onDrop = (item: DragItem, target: DropTarget) => {
    if (item.kind === 'session') {
      const s = sessions.find((x) => x.id === item.id);
      if (target.kind === 'group') place(item.id, { groupId: target.id }, `Moved to ${view?.meta.groups.find((g) => g.id === target.id)?.name || 'the group'}`);
      else if (target.kind === 'session') place(item.id, { parentSessionId: target.id }, 'Nested');
      else if (target.kind === 'folders-root') place(item.id, null, 'Back in its folder');
      else if (target.kind === 'folder') {
        if (s && normPath(s.cwd) === normPath(target.cwd)) place(item.id, null, 'Back in its folder');
        else toast('A session stays in the folder Pi ran it in. Drop it on a group or another session, or start a new session in this folder.', true);
      } else if (target.kind === 'groups-root') toast('Drop it on a group row, or make one with + first.', true);
    } else if (item.kind === 'group') {
      if (target.kind === 'group') run(() => api.patch(`/api/groups/${item.id}`, { parentId: target.id }).then(load));
      else if (target.kind === 'groups-root') run(() => api.patch(`/api/groups/${item.id}`, { parentId: null }).then(load));
    }
  };

  const sessionMenu = (e: MouseEvent, s: Session) => {
    const placed = view?.meta.placements[s.id];
    const items: MenuItem[] = [
      { label: s.liveId ? 'Show' : 'Open', onClick: () => select(s) },
      { label: 'New session nested under this', onClick: () => setNewSession({ cwd: s.cwd || undefined, parentSessionId: s.id }) },
      { label: 'Fork a copy', onClick: () => run(() => api.post<Live>('/api/sessions/fork', { file: s.file, parentSessionId: s.id }).then(opened), 'Forked') },
      'sep',
      { label: s.pinned ? 'Unpin' : 'Pin', onClick: () => run(() => api.post('/api/sessions/flag', { flag: 'pinned', sessionId: s.id, on: !s.pinned }).then(load)) },
      { label: 'Move or nest…', onClick: () => setMoveDialog(s) },
      ...(placed ? [{ label: 'Back to its folder', onClick: () => place(s.id, null, 'Back in its folder') }] : []),
      { label: s.archived ? 'Unarchive' : 'Archive', onClick: () => run(() => api.post('/api/sessions/flag', { flag: 'archived', sessionId: s.id, on: !s.archived }).then(load)) },
      'sep',
      { label: 'Show file in Explorer', onClick: () => run(() => api.post('/api/open', { path: s.file })) },
      ...(s.liveId ? [{ label: 'Close Pi process', onClick: () => run(() => api.del(`/api/live/${s.liveId}`).then(load)) }] : []),
      { label: 'Delete…', danger: true, disabled: !!s.liveId, onClick: () => setDeleteDialog(s) },
    ];
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  const groupMenu = (e: MouseEvent, g: Group) => {
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: 'New session here', onClick: () => setNewSession({ groupId: g.id }) },
        { label: 'New group inside', onClick: () => setGroupDialog({ mode: 'new', parentId: g.id }) },
        { label: 'Rename', onClick: () => setGroupDialog({ mode: 'rename', group: g }) },
        ...(g.parentId ? [{ label: 'Move to top level', onClick: () => run(() => api.patch(`/api/groups/${g.id}`, { parentId: null }).then(load)) }] : []),
        'sep',
        { label: 'Delete group (keeps sessions)', danger: true, onClick: () => run(() => api.del(`/api/groups/${g.id}`).then(load), 'Group deleted; its sessions moved up') },
      ],
    });
  };

  const folderMenu = (e: MouseEvent, cwd: string, added: boolean) => {
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: 'New session here', onClick: () => setNewSession({ cwd }) },
        { label: 'Show in Explorer', onClick: () => run(() => api.post('/api/open', { path: cwd })) },
        ...(added ? ['sep' as const, { label: 'Remove from the list (keeps the folder)', onClick: () => run(() => api.post('/api/folders/remove', { path: cwd }).then(load), 'Removed from the list') }] : []),
      ],
    });
  };

  const liveCount = live.filter((l) => l.status !== 'exited').length;
  const archivedCount = sessions.filter((s) => s.archived).length;

  return (
    <div className={`sessions-page${cur ? ' has-current' : ''}`}>
      <aside className="rail">
        <div className="rail-head">
          <div className="rail-actions">
            <button className="btn" onClick={() => setNewSession({})}>
              <Icon.plus /> New session
            </button>
            <button className="btn ghost" onClick={() => setGroupDialog({ mode: 'new', parentId: null })} title="New group">
              <Icon.plus /> Group
            </button>
            <button className="btn ghost" onClick={() => setFolderDialog(true)} title="New working folder">
              <Icon.plus /> Folder
            </button>
          </div>
          <div style={{ position: 'relative' }}>
            <input className="field sm" placeholder="Search sessions, prompts, folders" value={query} onChange={(e) => setQuery(e.target.value)} style={{ paddingLeft: 30 }} />
            <span style={{ position: 'absolute', left: 9, top: 7, width: 14, color: 'var(--muted)' }}><Icon.search /></span>
          </div>
          <div className="filters">
            {(['all', 'live', 'pinned', 'archived'] as Filter[]).map((f) => (
              <button key={f} className={`chip${filter === f ? ' active' : ''}`} onClick={() => setFilter(f)}>
                {f === 'live' ? `Open now${liveCount ? ` ${liveCount}` : ''}` : f === 'archived' && archivedCount ? `archived ${archivedCount}` : f}
              </button>
            ))}
          </div>
          <div className="rail-usage">
            {spend ? (
              <button className="spend" onClick={onOpenUsage} title="Cost by date range: open Usage">
                <span>Today <b>{money(spend.today)}</b></span>
                <span>7d <b>{money(spend.week)}</b></span>
                <span>30d <b>{money(spend.month)}</b></span>
              </button>
            ) : (
              <span className="grow" />
            )}
            {spend && (
              <button className="icon-btn sm" onClick={() => refreshUsage()} disabled={refreshing} aria-label="Refresh costs" title="Refresh costs">
                {refreshing ? <span className="spin" /> : <Icon.refresh />}
              </button>
            )}
            <span className="grow" />
            <button className="linkish small" onClick={() => setCleanupDialog(true)} title="Archive old or unused sessions">Clean up…</button>
            <button className="linkish small" onClick={openTrash} title="Sessions deleted here wait in Pi Console's trash folder">Trash…</button>
          </div>
          {filter === 'archived' && archivedCount > 0 && (
            <div className="rail-usage">
              <span className="grow">{archivedCount} archived. They stay on disk; Pi still lists them.</span>
              <button
                className="linkish small"
                onClick={() => run(() => api.post('/api/sessions/flag-many', { flag: 'archived', on: false, sessionIds: sessions.filter((s) => s.archived).map((s) => s.id) }).then(load), 'All unarchived')}
              >
                Unarchive all
              </button>
            </div>
          )}
        </div>
        {view ? (
          <SessionTree
            sessions={sessions}
            pendingLive={view.pendingLive.filter((l) => live.some((x) => x.liveId === l.liveId))}
            meta={view.meta}
            home={home}
            currentId={cur?.kind === 'session' ? cur.id : cur?.kind === 'live' ? `live:${cur.liveId}` : null}
            filter={filter}
            query={query}
            onSelect={select}
            onSelectLive={(l) => setCur({ kind: 'live', liveId: l.liveId })}
            onSessionMenu={sessionMenu}
            onGroupMenu={groupMenu}
            onFolderMenu={folderMenu}
            onNewGroup={() => setGroupDialog({ mode: 'new', parentId: null })}
            onNewFolder={() => setFolderDialog(true)}
            onDrop={onDrop}
          />
        ) : (
          <div className="tree"><div className="show-more"><span className="spin" /></div></div>
        )}
      </aside>

      {session || (liveId && liveExists) ? (
        <ChatView
          key={session?.id || liveId || ''}
          session={session}
          liveId={liveExists ? liveId : null}
          home={home}
          models={models}
          onOpened={opened}
          onClosed={() => {
            if (cur?.kind === 'live') setCur(null);
            load();
          }}
        />
      ) : (
        <div className="main">
          <div className="empty">
            <div className="inner">
              <h1 className="display" style={{ whiteSpace: 'nowrap' }}>
                Start a <Ring>new</Ring> one
              </h1>
              <p className="muted" style={{ margin: 0 }}>
                Pick a session on the left to read it or carry on, or start a new one. Drag sessions onto groups to file them, or onto another session to nest them.
              </p>
              <button className="btn" onClick={() => setNewSession({})}>
                <Icon.plus /> New session
              </button>
              <span className="label">{sessions.length.toLocaleString()} sessions · {liveCount} open here</span>
            </div>
          </div>
        </div>
      )}

      {menu && <Menu {...menu} onClose={() => setMenu(null)} />}
      {newSession && view && (
        <NewSessionDialog
          sessions={sessions}
          meta={view.meta}
          models={models}
          home={home}
          defaults={newSession}
          onClose={() => setNewSession(null)}
          onCreated={(l) => {
            setNewSession(null);
            opened(l);
          }}
        />
      )}
      {groupDialog && view && (
        <GroupDialog
          {...groupDialog}
          onClose={() => setGroupDialog(null)}
          onDone={() => {
            setGroupDialog(null);
            load();
          }}
        />
      )}
      {folderDialog && view && (
        <FolderDialog
          sessions={sessions}
          home={home}
          onClose={() => setFolderDialog(false)}
          onDone={(dir, startSession) => {
            setFolderDialog(false);
            load();
            if (startSession) setNewSession({ cwd: dir });
          }}
        />
      )}
      {cleanupDialog && view && (
        <CleanupDialog
          view={view}
          home={home}
          onClose={() => setCleanupDialog(false)}
          onDone={() => {
            setCleanupDialog(false);
            load();
          }}
        />
      )}
      {moveDialog && view && (
        <MoveDialog
          session={moveDialog}
          view={view}
          home={home}
          onClose={() => setMoveDialog(null)}
          onPlace={(p) => {
            place(moveDialog.id, p, 'Moved');
            setMoveDialog(null);
          }}
        />
      )}
      {trash && (
        <Dialog
          title="Empty the trash?"
          onClose={() => setTrash(null)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setTrash(null)}>Keep them</button>
              <button
                className="btn danger"
                disabled={!trash.count}
                onClick={() => run(() => api.post('/api/sessions/trash/empty'), 'Trash emptied').then(() => setTrash(null))}
              >
                Delete for good
              </button>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            {trash.count ? (
              <>
                <b>{trash.count}</b> deleted session{trash.count === 1 ? '' : 's'} ({(trash.bytes / 1e6).toFixed(1)} MB) in <span className="mono">{trash.folder}</span>.
              </>
            ) : (
              'The trash is empty.'
            )}
          </p>
          <p className="muted" style={{ margin: 0 }}>Emptying it deletes these files for good; they cannot be put back. Transcripts can hold keys or other secrets pasted into prompts.</p>
        </Dialog>
      )}
      {deleteDialog && (
        <Dialog
          title="Delete session?"
          onClose={() => setDeleteDialog(null)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setDeleteDialog(null)}>Keep it</button>
              <button
                className="btn danger"
                onClick={() =>
                  run(() => api.post('/api/sessions/delete', { file: deleteDialog.file, sessionId: deleteDialog.id }), 'Moved to the Pi Console trash folder').then(() => {
                    if (cur?.kind === 'session' && cur.id === deleteDialog.id) setCur(null);
                    setDeleteDialog(null);
                    load();
                  })
                }
              >
                Delete
              </button>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            <b>{deleteDialog.title}</b>
          </p>
          <p className="muted" style={{ margin: 0 }}>The file moves to Pi Console's trash folder (Trash… in the rail shows where), so it can be put back by hand.</p>
        </Dialog>
      )}
    </div>
  );
}

function GroupDialog({ mode, group, parentId, onClose, onDone }: { mode: 'new' | 'rename'; group?: Group; parentId?: string | null; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(group?.name || '');
  const run = useAction();
  const save = async () => {
    const r = mode === 'new' ? await run(() => api.post('/api/groups', { name, parentId: parentId || null })) : await run(() => api.patch(`/api/groups/${group!.id}`, { name }));
    if (r) onDone();
  };
  return (
    <Dialog
      title={mode === 'new' ? 'New group' : 'Rename group'}
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" onClick={save} disabled={!name.trim()}>{mode === 'new' ? 'Create' : 'Save'}</button>
        </>
      }
    >
      <input className="field" autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && name.trim() && save()} placeholder="e.g. Client work, Experiments, Side projects" />
    </Dialog>
  );
}

function MoveDialog({ session, view, home, onClose, onPlace }: { session: Session; view: SessionsView; home: string; onClose: () => void; onPlace: (p: { groupId?: string; parentSessionId?: string } | null) => void }) {
  const [q, setQ] = useState('');
  const groupPath = (id: string): string => {
    const g = view.meta.groups.find((x) => x.id === id);
    if (!g) return '';
    return g.parentId ? `${groupPath(g.parentId)} / ${g.name}` : g.name;
  };
  const matches = useMemo(() => {
    const s = q.trim().toLowerCase();
    return view.sessions.filter((x) => x.id !== session.id && !x.archived && (!s || `${x.title} ${x.cwd}`.toLowerCase().includes(s))).slice(0, 40);
  }, [q, view.sessions, session.id]);
  return (
    <Dialog title="Move or nest" onClose={onClose} wide>
      <p className="muted" style={{ margin: 0 }}>{session.title}</p>
      <div className="region-head"><span className="label">Into a group</span></div>
      <div className="lines">
        {view.meta.groups.length ? (
          view.meta.groups.map((g) => (
            <div key={g.id} className="line" style={{ gridTemplateColumns: '1fr auto' }}>
              <span>{groupPath(g.id)}</span>
              <button className="btn ghost sm" onClick={() => onPlace({ groupId: g.id })}>Move here</button>
            </div>
          ))
        ) : (
          <div className="line muted small">No groups yet.</div>
        )}
        <div className="line" style={{ gridTemplateColumns: '1fr auto' }}>
          <span className="muted">Its folder ({shortPath(session.cwd, home)})</span>
          <button className="btn ghost sm" onClick={() => onPlace(null)}>Move here</button>
        </div>
      </div>
      <div className="region-head"><span className="label">Under another session</span></div>
      <input className="field sm" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="lines" style={{ maxHeight: 300, overflow: 'auto' }}>
        {matches.map((s) => (
          <div key={s.id} className="line" style={{ gridTemplateColumns: '1fr auto' }}>
            <span className="ellipsis">
              {s.title} <span className="muted small">· {shortPath(s.cwd, home)}</span>
            </span>
            <button className="btn ghost sm" onClick={() => onPlace({ parentSessionId: s.id })}>Nest under</button>
          </div>
        ))}
      </div>
    </Dialog>
  );
}

function FolderDialog({ sessions, home, onClose, onDone }: { sessions: Session[]; home: string; onClose: () => void; onDone: (dir: string, startSession: boolean) => void }) {
  // likely parents: the folders recent sessions ran in, and their parents
  const parents = useMemo(() => {
    const out = new Map<string, true>();
    const add = (p: string | null | undefined) => p && out.set(p.replace(/[\\/]+$/, ''), true);
    for (const s of sessions.slice(0, 200)) {
      if (!s.cwd) continue;
      add(s.cwd.replace(/[\\/][^\\/]+[\\/]?$/, ''));
      add(s.cwd);
    }
    add(home);
    return [...out.keys()].filter((p) => /[\\/]/.test(p) || /^[A-Za-z]:$/.test(p)).slice(0, 40);
  }, [sessions, home]);
  const [parent, setParent] = useState(() => {
    const recent = sessions.find((s) => s.cwd && normPath(s.cwd) !== normPath(home))?.cwd;
    return recent ? recent.replace(/[\\/][^\\/]+[\\/]?$/, '') : home;
  });
  const [name, setName] = useState('');
  const [start, setStart] = useState(true);
  const [check, setCheck] = useState<{ absolute: boolean; exists: boolean; isDir: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useAction();
  const sep = parent.includes('/') && !parent.includes('\\') ? '/' : '\\';
  const full = name.trim() ? `${parent.trim().replace(/[\\/]+$/, '')}${sep}${name.trim().replace(/^[\\/]+/, '')}` : parent.trim();
  const badName = /[<>:"|?*]/.test(name);

  useEffect(() => {
    let stop = false;
    const t = setTimeout(() => {
      api.get<{ absolute: boolean; exists: boolean; isDir: boolean }>(`/api/fs/check?path=${encodeURIComponent(full)}`).then((r) => !stop && setCheck(r), () => !stop && setCheck(null));
    }, 200);
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [full]);

  const save = async () => {
    setBusy(true);
    const r = await run(() => api.post<{ path: string; created: boolean }>('/api/folders', { path: full, create: true }));
    setBusy(false);
    if (r) {
      onDone(r.path, start);
    }
  };
  const ok = !!full && !badName && check?.absolute !== false && !(check?.exists && !check.isDir);
  return (
    <Dialog
      title="New working folder"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" onClick={save} disabled={!ok || busy}>
            {busy ? <span className="spin" /> : null} {check?.exists ? 'Add to the list' : 'Create folder'}
          </button>
        </>
      }
    >
      <p className="muted" style={{ margin: 0 }}>
        Pi runs every session in a working folder. A folder made or added here shows under Folders right away, before it holds a session.
      </p>
      <label className="stack">
        <span className="label">Inside</span>
        <input className="field mono" list="pc-parents" value={parent} onChange={(e) => setParent(e.target.value)} spellCheck={false} />
        <datalist id="pc-parents">
          {parents.map((p) => (
            <option key={p} value={p} />
          ))}
        </datalist>
      </label>
      <label className="stack">
        <span className="label">New folder name</span>
        <input className="field" autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && ok && save()} placeholder="e.g. new-app (leave empty to add the folder above as it is)" />
      </label>
      <div className="note" style={{ display: 'grid', gap: 4 }}>
        <span className="mono small" style={{ wordBreak: 'break-all' }}>{full || '–'}</span>
        <span className={`small ${badName || check?.absolute === false || (check?.exists && !check.isDir) ? 'crit-text' : 'muted'}`}>
          {badName
            ? 'A folder name cannot contain < > : " | ? *'
            : check?.absolute === false
              ? 'Give a full path, e.g. D:\\Projects'
              : check?.exists && !check.isDir
                ? 'That is a file, not a folder.'
                : check?.exists
                  ? 'Already exists: it is added to the list.'
                  : 'Does not exist yet: it will be created.'}
        </span>
      </div>
      <label className="check"><input type="checkbox" checked={start} onChange={(e) => setStart(e.target.checked)} /> Start a new session there</label>
    </Dialog>
  );
}

const AGES = [7, 14, 30, 60, 90, 180, 365];

function CleanupDialog({ view, home, onClose, onDone }: { view: SessionsView; home: string; onClose: () => void; onDone: () => void }) {
  const saved = view.meta.autoArchive || null;
  const [days, setDays] = useState(saved?.days || 30);
  const [kind, setKind] = useState<'unused' | 'short' | 'any'>(saved ? (saved.maxPrompts === 1 ? 'unused' : saved.maxPrompts === null ? 'any' : 'short') : 'unused');
  const [maxShort, setMaxShort] = useState(saved && saved.maxPrompts !== null && saved.maxPrompts !== 1 ? saved.maxPrompts : 3);
  const [includePlaced, setIncludePlaced] = useState(saved?.includePlaced || false);
  const [auto, setAuto] = useState(!!saved);
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const [shown, setShown] = useState(100);
  const [busy, setBusy] = useState(false);
  const run = useAction();

  const rule: ArchiveRule = { days, maxPrompts: kind === 'unused' ? 1 : kind === 'short' ? maxShort : null, includePlaced };
  // same rule as the server (meta.mjs cleanupCandidates)
  const candidates = useMemo(() => {
    const cutoff = Date.now() - rule.days * 86_400_000;
    return view.sessions
      .filter((s) => !s.pinned && !s.archived && !s.liveId && !s.activeElsewhere && s.updatedMs < cutoff)
      .filter((s) => rule.maxPrompts === null || s.userCount <= rule.maxPrompts)
      .filter((s) => rule.includePlaced || !view.meta.placements[s.id])
      .sort((a, b) => a.updatedMs - b.updatedMs);
  }, [view, rule.days, rule.maxPrompts, rule.includePlaced]);
  const chosen = candidates.filter((s) => !unticked.has(s.id));
  const cost = chosen.reduce((a, s) => a + (s.cost || 0), 0);
  const toggle = (id: string) =>
    setUnticked((u) => {
      const n = new Set(u);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const apply = async () => {
    setBusy(true);
    const ok = await run(async () => {
      if (chosen.length) await api.post('/api/sessions/flag-many', { flag: 'archived', on: true, sessionIds: chosen.map((s) => s.id) });
      if (auto || saved) await api.post('/api/sessions/auto-archive', { rule: auto ? rule : null });
      return true;
    }, chosen.length ? `Archived ${chosen.length} session${chosen.length === 1 ? '' : 's'}${auto ? '; the rule keeps running' : ''}` : auto ? 'Rule saved' : 'Auto-archive is off');
    setBusy(false);
    if (ok) onDone();
  };

  return (
    <Dialog
      title="Archive old sessions"
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" onClick={apply} disabled={busy || (!chosen.length && auto === !!saved && !auto)}>
            {busy ? <span className="spin" /> : null} {chosen.length ? `Archive ${chosen.length}` : auto ? 'Save rule' : saved ? 'Turn the rule off' : 'Archive'}
          </button>
        </>
      }
    >
      <p className="muted" style={{ margin: 0 }}>
        Archiving only hides a session in this console (the Archived filter shows it again). The file stays where Pi keeps it. Pinned sessions and sessions open now are never archived.
      </p>
      <div className="grid2">
        <label className="stack">
          <span className="label">Not touched for</span>
          <select className="field" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {AGES.map((d) => (
              <option key={d} value={d}>{d < 30 ? `${d} days` : d < 365 ? `${Math.round(d / 30)} month${d >= 60 ? 's' : ''}` : '1 year'} or more</option>
            ))}
          </select>
        </label>
        <label className="stack">
          <span className="label">Which</span>
          <select className="field" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            <option value="unused">Unused: one prompt or none (one-shot runs)</option>
            <option value="short">Short: {maxShort} prompts or fewer</option>
            <option value="any">Any session that old</option>
          </select>
        </label>
      </div>
      <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap', alignItems: 'center' }}>
        {kind === 'short' && (
          <label className="check">
            Prompts at most
            <input className="field sm" type="number" min={0} max={50} value={maxShort} onChange={(e) => setMaxShort(Math.max(0, Math.min(50, Number(e.target.value) || 0)))} style={{ width: 70 }} />
          </label>
        )}
        <label className="check"><input type="checkbox" checked={includePlaced} onChange={(e) => setIncludePlaced(e.target.checked)} /> Include sessions filed in groups or nested by hand</label>
        <label className="check" title="Runs when the list loads, at most every 10 minutes. Sessions you unarchive by hand are left alone.">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Keep doing this automatically
        </label>
      </div>
      <div className="region-head" style={{ marginTop: 4 }}>
        <span className="label grow">{chosen.length.toLocaleString()} of {candidates.length.toLocaleString()} selected · {money(cost)} spent in them</span>
        {candidates.length > 0 && (
          <button className="linkish small" onClick={() => setUnticked(unticked.size ? new Set() : new Set(candidates.map((s) => s.id)))}>
            {unticked.size ? 'Select all' : 'Select none'}
          </button>
        )}
      </div>
      <div className="lines cleanup-list">
        {candidates.slice(0, shown).map((s) => (
          <label key={s.id} className="line" style={{ cursor: 'pointer' }}>
            <input type="checkbox" checked={!unticked.has(s.id)} onChange={() => toggle(s.id)} />
            <span className="ellipsis">
              {s.title} <span className="muted small">· {shortPath(s.cwd, home)}</span>
            </span>
            <span className="th nowrap">{s.userCount} prompts · {ago(s.updated)}</span>
          </label>
        ))}
        {!candidates.length && <div className="line muted small">Nothing matches. Try a shorter age or a wider choice.</div>}
      </div>
      {candidates.length > shown && (
        <button className="linkish small" style={{ justifySelf: 'start' }} onClick={() => setShown(shown + 200)}>
          Show {Math.min(200, candidates.length - shown)} more of {candidates.length - shown}
        </button>
      )}
    </Dialog>
  );
}
