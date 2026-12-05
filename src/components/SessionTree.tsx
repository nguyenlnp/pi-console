import { useMemo, useState, type DragEvent, type MouseEvent } from 'react';
import type { Group, Live, Meta, Session } from '../types';
import { ago, money, shortPath } from '../api';
import { Icon } from './ui';

export type Filter = 'all' | 'live' | 'pinned' | 'archived';
export type DragItem = { kind: 'session'; id: string } | { kind: 'group'; id: string };
export type DropTarget = { kind: 'group'; id: string } | { kind: 'session'; id: string } | { kind: 'groups-root' } | { kind: 'folders-root' } | { kind: 'folder'; cwd: string };

const MIME = 'application/x-pi-console';
// Kept in memory too: some webviews hide custom drag types until drop, and a drag never leaves this window.
let dragging: DragItem | null = null;

type SNode = { kind: 'session'; s: Session; children: SNode[] };
type GNode = { kind: 'group'; g: Group; groups: GNode[]; sessions: SNode[]; total: number; live: number };
type FNode = { kind: 'folder'; cwd: string; sessions: SNode[]; total: number; live: number; latest: number; added: boolean };

const norm = (p: string | null | undefined) => String(p || '').toLowerCase().replace(/\\/g, '/');
const PAGE = 40;

function countTree(nodes: SNode[]): { total: number; live: number } {
  let total = 0;
  let live = 0;
  for (const n of nodes) {
    total++;
    if (n.s.liveId) live++;
    const c = countTree(n.children);
    total += c.total;
    live += c.live;
  }
  return { total, live };
}

export function buildTree(sessions: Session[], meta: Meta) {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const byFile = new Map(sessions.map((s) => [norm(s.file), s]));
  const groupIds = new Set(meta.groups.map((g) => g.id));

  type Parent = { kind: 'session'; id: string } | { kind: 'group'; id: string } | { kind: 'folder'; cwd: string };
  const direct = (s: Session): Parent => {
    const p = meta.placements[s.id];
    if (p?.parentSessionId && byId.has(p.parentSessionId)) return { kind: 'session', id: p.parentSessionId };
    if (p?.groupId && groupIds.has(p.groupId)) return { kind: 'group', id: p.groupId };
    if (s.parentSession) {
      const parent = byFile.get(norm(s.parentSession));
      if (parent && parent.id !== s.id) return { kind: 'session', id: parent.id };
    }
    return { kind: 'folder', cwd: s.cwd || '(unknown folder)' };
  };
  // break cycles: walk up; if we come back to ourselves, sit in the folder
  const parentOf = new Map<string, Parent>();
  for (const s of sessions) {
    let p = direct(s);
    const seen = new Set([s.id]);
    let cur = p;
    while (cur.kind === 'session') {
      if (seen.has(cur.id)) {
        p = { kind: 'folder', cwd: s.cwd || '(unknown folder)' };
        break;
      }
      seen.add(cur.id);
      cur = direct(byId.get(cur.id)!);
    }
    parentOf.set(s.id, p);
  }

  const nodes = new Map<string, SNode>(sessions.map((s) => [s.id, { kind: 'session', s, children: [] }]));
  const groupNodes = new Map<string, GNode>(meta.groups.map((g) => [g.id, { kind: 'group', g, groups: [], sessions: [], total: 0, live: 0 }]));
  const folders = new Map<string, FNode>();
  for (const s of sessions) {
    const p = parentOf.get(s.id)!;
    const n = nodes.get(s.id)!;
    if (p.kind === 'session') nodes.get(p.id)!.children.push(n);
    else if (p.kind === 'group') groupNodes.get(p.id)!.sessions.push(n);
    else {
      const key = norm(p.cwd);
      if (!folders.has(key)) folders.set(key, { kind: 'folder', cwd: p.cwd, sessions: [], total: 0, live: 0, latest: 0, added: false });
      folders.get(key)!.sessions.push(n);
    }
  }
  const rootGroups: GNode[] = [];
  for (const g of groupNodes.values()) {
    const parent = g.g.parentId ? groupNodes.get(g.g.parentId) : null;
    if (parent) parent.groups.push(g);
    else rootGroups.push(g);
  }
  const fillGroup = (g: GNode): { total: number; live: number } => {
    const c = countTree(g.sessions);
    let { total, live } = c;
    for (const sub of g.groups) {
      const x = fillGroup(sub);
      total += x.total;
      live += x.live;
    }
    g.total = total;
    g.live = live;
    g.groups.sort((a, b) => a.g.name.localeCompare(b.g.name));
    return { total, live };
  };
  rootGroups.forEach(fillGroup);
  rootGroups.sort((a, b) => a.g.name.localeCompare(b.g.name));
  // folders added by hand show even while they hold no session
  const addedAt = new Map<string, number>();
  for (const f of meta.folders || []) {
    const key = norm(f.path);
    addedAt.set(key, Date.parse(f.added) || 0);
    if (!folders.has(key)) folders.set(key, { kind: 'folder', cwd: f.path, sessions: [], total: 0, live: 0, latest: 0, added: true });
    else folders.get(key)!.added = true;
  }
  const folderList = [...folders.values()];
  for (const f of folderList) {
    const c = countTree(f.sessions);
    f.total = c.total;
    f.live = c.live;
    f.latest = Math.max(addedAt.get(norm(f.cwd)) || 0, ...f.sessions.map((n) => n.s.updatedMs));
  }
  folderList.sort((a, b) => b.latest - a.latest);
  return { rootGroups, folders: folderList, parentOf };
}

type Props = {
  sessions: Session[];
  pendingLive: Live[];
  meta: Meta;
  home: string;
  currentId: string | null;
  filter: Filter;
  query: string;
  onSelect: (s: Session) => void;
  onSelectLive: (l: Live) => void;
  onSessionMenu: (e: MouseEvent, s: Session) => void;
  onGroupMenu: (e: MouseEvent, g: Group) => void;
  onFolderMenu: (e: MouseEvent, cwd: string, added: boolean) => void;
  onNewGroup: () => void;
  onNewFolder: () => void;
  onDrop: (item: DragItem, target: DropTarget) => void;
};

const EXP_KEY = 'pc-expanded';
function loadExpanded(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(EXP_KEY) || '[]'));
  } catch {
    return new Set();
  }
}

export function SessionTree(p: Props) {
  const [expanded, setExpanded] = useState<Set<string>>(loadExpanded);
  const [shown, setShown] = useState<Record<string, number>>({});
  const [dropKey, setDropKey] = useState<string | null>(null);

  const toggle = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      localStorage.setItem(EXP_KEY, JSON.stringify([...next].slice(-400)));
      return next;
    });

  const visible = useMemo(() => {
    let list = p.sessions;
    if (p.filter === 'archived') list = list.filter((s) => s.archived);
    else list = list.filter((s) => !s.archived);
    return list;
  }, [p.sessions, p.filter]);

  const tree = useMemo(() => buildTree(visible, p.filter === 'archived' ? { ...p.meta, folders: [] } : p.meta), [visible, p.meta, p.filter]);

  // ---- drag & drop
  const dragStart = (e: DragEvent, item: DragItem) => {
    e.stopPropagation();
    dragging = item;
    e.dataTransfer.setData(MIME, JSON.stringify(item));
    e.dataTransfer.setData('text/plain', item.kind === 'session' ? `pi-session:${item.id}` : `pi-group:${item.id}`);
    e.dataTransfer.effectAllowed = 'move';
  };
  const dragEnd = () => {
    dragging = null;
    setDropKey(null);
  };
  const ours = (e: DragEvent) => !!dragging || Array.from(e.dataTransfer.types).includes(MIME);
  const readItem = (e: DragEvent): DragItem | null => {
    try {
      const raw = e.dataTransfer.getData(MIME);
      if (raw) return JSON.parse(raw) as DragItem;
    } catch {}
    return dragging;
  };
  const dropProps = (key: string, target: DropTarget) => ({
    onDragEnter: (e: DragEvent) => {
      if (!ours(e)) return;
      e.preventDefault();
      if (dropKey !== key) setDropKey(key);
    },
    onDragOver: (e: DragEvent) => {
      if (!ours(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      if (dropKey !== key) setDropKey(key);
    },
    onDragLeave: (e: DragEvent) => {
      // leaving into a child of the same row is not leaving
      if (e.relatedTarget instanceof Node && (e.currentTarget as Node).contains(e.relatedTarget)) return;
      setDropKey((k) => (k === key ? null : k));
    },
    onDrop: (e: DragEvent) => {
      if (!ours(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setDropKey(null);
      const item = readItem(e);
      dragging = null;
      if (!item) return;
      if (item.kind === 'session' && target.kind === 'session' && item.id === target.id) return;
      if (item.kind === 'group' && target.kind === 'group' && item.id === target.id) return;
      p.onDrop(item, target);
    },
  });

  const statusDot = (s: Session) => {
    if (s.liveStatus === 'streaming' || s.liveStatus === 'compacting' || s.liveStatus === 'starting') return <span className="dot busy" title="working" />;
    if (s.liveId) return <span className="dot live" title="open here" />;
    if (s.activeElsewhere) return <span className="dot warn" title="changed in the last minutes, probably open in a terminal" />;
    return <span className="dot" />;
  };

  const sessionRow = (n: SNode, depth: number, flat = false) => {
    const s = n.s;
    const key = `s:${s.id}`;
    const open = expanded.has(key);
    const kids = flat ? [] : n.children.slice().sort((a, b) => b.s.updatedMs - a.s.updatedMs);
    const model = s.model ? s.model.split('/').pop() : null;
    return (
      <div key={key}>
        <div
          className={`row${p.currentId === s.id ? ' current' : ''}${dropKey === key ? ' drop-target' : ''}`}
          style={{ ['--depth' as string]: depth }}
          draggable
          onDragStart={(e) => dragStart(e, { kind: 'session', id: s.id })}
          onDragEnd={dragEnd}
          {...dropProps(key, { kind: 'session', id: s.id })}
          onClick={() => p.onSelect(s)}
          onContextMenu={(e) => {
            e.preventDefault();
            p.onSessionMenu(e, s);
          }}
          title={`${s.title}\n${s.cwd || ''}`}
        >
          {kids.length ? (
            <span
              className={`twist${open ? ' open' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                toggle(key);
              }}
            >
              <Icon.chevron />
            </span>
          ) : (
            <span className="twist" />
          )}
          {statusDot(s)}
          <div className="grow">
            <div className="name ellipsis">{s.title}</div>
            <div className="sub ellipsis">
              {s.liveId ? <span className="accent-text">{s.liveStatus === 'streaming' ? 'working' : 'open'}</span> : s.activeElsewhere ? <span className="warn-text">open elsewhere</span> : ago(s.updated)}
              {flat && s.cwd ? ` · ${shortPath(s.cwd, p.home)}` : ''}
              {model ? ` · ${model}` : ''}
              {s.cost ? ` · ${money(s.cost)}` : ''}
              {!open && kids.length ? ` · ${kids.length} nested` : ''}
            </div>
          </div>
          {s.pinned && !flat && <span className="muted" title="pinned" style={{ width: 14, display: 'grid' }}><Icon.pin /></span>}
          <button
            className="icon-btn sm menu-btn"
            aria-label="Session actions"
            onClick={(e) => {
              e.stopPropagation();
              p.onSessionMenu(e, s);
            }}
          >
            <Icon.dots />
          </button>
        </div>
        {open && kids.map((c) => sessionRow(c, depth + 1))}
      </div>
    );
  };

  const sessionList = (list: SNode[], depth: number, key: string) => {
    const sorted = list.slice().sort((a, b) => b.s.updatedMs - a.s.updatedMs);
    const n = shown[key] || PAGE;
    return (
      <>
        {sorted.slice(0, n).map((c) => sessionRow(c, depth))}
        {sorted.length > n && (
          <div className="show-more" style={{ ['--depth' as string]: depth }}>
            <button className="linkish small" onClick={() => setShown((x) => ({ ...x, [key]: n + PAGE * 2 }))}>
              Show {Math.min(PAGE * 2, sorted.length - n)} more of {sorted.length - n}
            </button>
          </div>
        )}
      </>
    );
  };

  const groupRow = (g: GNode, depth: number): React.ReactNode => {
    const key = `g:${g.g.id}`;
    const open = !expanded.has(`${key}:closed`);
    return (
      <div key={key}>
        <div
          className={`row group-row${dropKey === key ? ' drop-target' : ''}`}
          style={{ ['--depth' as string]: depth }}
          draggable
          onDragStart={(e) => dragStart(e, { kind: 'group', id: g.g.id })}
          onDragEnd={dragEnd}
          {...dropProps(key, { kind: 'group', id: g.g.id })}
          onClick={() => toggle(`${key}:closed`)}
          onContextMenu={(e) => {
            e.preventDefault();
            p.onGroupMenu(e, g.g);
          }}
        >
          <span className={`twist${open ? ' open' : ''}`}>
            <Icon.chevron />
          </span>
          <span className="muted" style={{ width: 14, display: 'grid' }}><Icon.folder /></span>
          <div className="grow name ellipsis">{g.g.name}</div>
          <span className="meta-right">
            {g.live ? <span className="accent-text">{g.live} open · </span> : null}
            {g.total}
          </span>
          <button
            className="icon-btn sm menu-btn"
            aria-label="Group actions"
            onClick={(e) => {
              e.stopPropagation();
              p.onGroupMenu(e, g.g);
            }}
          >
            <Icon.dots />
          </button>
        </div>
        {open && (
          <>
            {g.groups.map((sub) => groupRow(sub, depth + 1))}
            {sessionList(g.sessions, depth + 1, key)}
            {!g.groups.length && !g.sessions.length && (
              <div className="show-more muted small" style={{ ['--depth' as string]: depth + 1 }}>Drag sessions here</div>
            )}
          </>
        )}
      </div>
    );
  };

  const folderRow = (f: FNode) => {
    const key = `f:${norm(f.cwd)}`;
    const open = expanded.has(key);
    return (
      <div key={key}>
        <div
          className={`row${dropKey === key ? ' drop-target' : ''}`}
          style={{ ['--depth' as string]: 0 }}
          onClick={() => toggle(key)}
          onContextMenu={(e) => {
            e.preventDefault();
            p.onFolderMenu(e, f.cwd, f.added);
          }}
          {...dropProps(key, { kind: 'folder', cwd: f.cwd })}
          title={f.cwd}
        >
          <span className={`twist${open ? ' open' : ''}`}>
            <Icon.chevron />
          </span>
          <div className="grow">
            <div className="name ellipsis">{shortPath(f.cwd, p.home)}</div>
            <div className="sub">{f.total ? ago(f.latest) : 'no sessions yet'}</div>
          </div>
          <span className="meta-right">
            {f.live ? <span className="accent-text">{f.live} open · </span> : null}
            {f.total}
          </span>
          <button
            className="icon-btn sm menu-btn"
            aria-label="Folder actions"
            onClick={(e) => {
              e.stopPropagation();
              p.onFolderMenu(e, f.cwd, f.added);
            }}
          >
            <Icon.dots />
          </button>
        </div>
        {open && sessionList(f.sessions, 1, key)}
        {open && !f.sessions.length && (
          <div className="show-more muted small" style={{ ['--depth' as string]: 1 }}>No sessions yet. Right-click the folder to start one.</div>
        )}
      </div>
    );
  };

  // ---- flat modes: search, live, pinned
  const q = p.query.trim().toLowerCase();
  const flatList = useMemo(() => {
    if (q) return visible.filter((s) => `${s.title} ${s.firstPrompt || ''} ${s.lastPrompt || ''} ${s.cwd || ''} ${s.id}`.toLowerCase().includes(q));
    if (p.filter === 'live') return visible.filter((s) => s.liveId || s.activeElsewhere);
    if (p.filter === 'pinned') return visible.filter((s) => s.pinned);
    return null;
  }, [q, p.filter, visible]);

  const pendingRows = p.pendingLive.map((l) => (
    <div key={l.liveId} className={`row${p.currentId === `live:${l.liveId}` ? ' current' : ''}`} onClick={() => p.onSelectLive(l)}>
      <span className="twist" />
      <span className={`dot ${l.status === 'idle' ? 'live' : 'busy'}`} />
      <div className="grow">
        <div className="name ellipsis">{l.sessionName || l.label || 'New session'}</div>
        <div className="sub ellipsis">{l.status === 'exited' ? <span className="crit-text">stopped</span> : 'new · nothing sent yet'} · {shortPath(l.cwd, p.home)}</div>
      </div>
    </div>
  ));

  if (flatList) {
    return (
      <div className="tree">
        {pendingRows}
        <div className="section-head">
          <span className="label">{q ? 'Results' : p.filter === 'live' ? 'Open now' : 'Pinned'}</span>
          <span className="th">{flatList.length}</span>
        </div>
        {flatList.length ? sessionList(flatList.map((s) => ({ kind: 'session', s, children: [] })), 0, 'flat') : <div className="show-more muted small">Nothing here.</div>}
      </div>
    );
  }

  const pinned = visible.filter((s) => s.pinned);
  return (
    <div className="tree">
      {pendingRows.length > 0 && (
        <>
          <div className="section-head"><span className="label">Starting</span></div>
          {pendingRows}
        </>
      )}
      {pinned.length > 0 && p.filter === 'all' && (
        <>
          <div className="section-head"><span className="label">Pinned</span><span className="th">{pinned.length}</span></div>
          {pinned.sort((a, b) => b.updatedMs - a.updatedMs).map((s) => sessionRow({ kind: 'session', s, children: [] }, 0, true))}
        </>
      )}
      <div className={`section-head${dropKey === 'groups-root' ? ' drop-target' : ''}`} {...dropProps('groups-root', { kind: 'groups-root' })}>
        <span className="label grow">Groups</span>
        <span className="th">{p.meta.groups.length}</span>
        <button className="icon-btn sm" aria-label="New group" title="New group" onClick={p.onNewGroup}><Icon.plus /></button>
      </div>
      {tree.rootGroups.length ? tree.rootGroups.map((g) => groupRow(g, 0)) : <div className="show-more muted small">Make a group with + Group, then drag sessions into it.</div>}
      <div className={`section-head${dropKey === 'folders-root' ? ' drop-target' : ''}`} {...dropProps('folders-root', { kind: 'folders-root' })} title="Drop a session here to send it back to its folder">
        <span className="label grow">Folders</span>
        <span className="th">{tree.folders.length}</span>
        <button className="icon-btn sm" aria-label="New folder" title="New working folder" onClick={p.onNewFolder}><Icon.plus /></button>
      </div>
      {tree.folders.map(folderRow)}
    </div>
  );
}
