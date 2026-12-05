import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import type { AgentMessage, Block, Live, ModelsView, Session, UiRequest } from '../types';
import { api, ago, compact, money, onPiEvent, shortPath } from '../api';
import { MessageView, type ToolRun } from './Messages';
import { Dialog, Icon, useAction, useToast } from './ui';

type Stats = { tokens?: { total: number }; cost?: number; contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null } };
type Img = { data: string; mimeType: string };

const THINKING_ALL = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function userText(m: AgentMessage) {
  if (typeof m.content === 'string') return m.content;
  return Array.isArray(m.content) ? m.content.map((b) => (b.type === 'text' ? b.text : '')).join('') : '';
}

export function ChatView({
  session,
  liveId,
  home,
  models,
  onOpened,
  onClosed,
}: {
  session: Session | null;
  liveId: string | null;
  home: string;
  models: ModelsView | null;
  onOpened: (l: Live) => void;
  onClosed: () => void;
}) {
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [partial, setPartial] = useState<AgentMessage | null>(null);
  const [running, setRunning] = useState<Record<string, ToolRun>>({});
  const [live, setLive] = useState<Live | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [levels, setLevels] = useState<string[]>(THINKING_ALL);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [offBranch, setOffBranch] = useState(0);
  const [activity, setActivity] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [images, setImages] = useState<Img[]>([]);
  const [sending, setSending] = useState(false);
  const [name, setName] = useState('');
  const [forkIds, setForkIds] = useState<string[]>([]);
  const [compactOpen, setCompactOpen] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const run = useAction();
  const toast = useToast();

  const title = live?.sessionName || session?.name || session?.title || live?.label || 'New session';
  useEffect(() => setName(live?.sessionName || session?.name || ''), [live?.sessionName, session?.name, session?.id, liveId]);

  // ---- load
  const loadLive = useCallback(async (id: string) => {
    const snap = await api.get<{ live: Live; messages: AgentMessage[]; partial: AgentMessage | null; runningTools: Record<string, ToolRun> }>(`/api/live/${id}`);
    setLive(snap.live);
    setMessages(snap.messages);
    setPartial(snap.partial);
    setRunning(snap.runningTools || {});
    api.get<Stats>(`/api/live/${id}/stats`).then(setStats, () => {});
    api.get<{ levels: string[] }>(`/api/live/${id}/thinking`).then((d) => setLevels(d.levels?.length ? d.levels : THINKING_ALL), () => {});
    api.get<{ messages: { entryId: string; text: string }[] }>(`/api/live/${id}/forks`).then((d) => setForkIds(d.messages.map((m) => m.entryId)), () => setForkIds([]));
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setMessages([]);
    setPartial(null);
    setRunning({});
    setStats(null);
    setLive(null);
    setActivity(null);
    setForkIds([]);
    const p = liveId
      ? loadLive(liveId)
      : session
        ? api.get<{ messages: AgentMessage[]; offBranchEntries: number }>(`/api/sessions/transcript?file=${encodeURIComponent(session.file)}`).then((t) => {
            if (cancelled) return;
            setMessages(t.messages);
            setOffBranch(t.offBranchEntries);
          })
        : Promise.resolve();
    p.catch((e) => !cancelled && setLoadError(e.message)).finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [liveId, session?.file, loadLive]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- live events
  useEffect(() => {
    if (!liveId) return;
    return onPiEvent(({ liveId: id, event: ev }) => {
      if (id !== liveId) return;
      const e = ev as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      switch (e.type) {
        case 'console_state':
          setLive(e.state);
          break;
        case 'agent_start':
          setLive((l) => (l ? { ...l, status: 'streaming' } : l));
          setActivity(null);
          break;
        case 'message_start':
          if (e.message?.role === 'assistant') setPartial({ ...e.message, content: [] });
          break;
        case 'message_update':
          setPartial((p) => {
            if (!p) return p;
            const u = e.assistantMessageEvent;
            const content = [...((p.content as Block[]) || [])];
            const i = u.contentIndex;
            if (u.type === 'text_start') content[i] = { type: 'text', text: '' };
            else if (u.type === 'text_delta' && content[i]?.type === 'text') content[i] = { type: 'text', text: (content[i] as { text: string }).text + u.delta };
            else if (u.type === 'text_end') content[i] = { type: 'text', text: u.content };
            else if (u.type === 'thinking_start') content[i] = { type: 'thinking', thinking: '' };
            else if (u.type === 'thinking_delta' && content[i]?.type === 'thinking') content[i] = { type: 'thinking', thinking: (content[i] as { thinking: string }).thinking + u.delta };
            else if (u.type === 'thinking_end') content[i] = { type: 'thinking', thinking: u.content };
            else if (u.type === 'toolcall_start') content[i] = { type: 'toolCall', id: u.id, name: u.toolName, arguments: {}, argsText: '' };
            else if (u.type === 'toolcall_delta' && content[i]?.type === 'toolCall') {
              const c = content[i] as Extract<Block, { type: 'toolCall' }>;
              content[i] = { ...c, argsText: (c.argsText || '') + u.delta };
            } else if (u.type === 'toolcall_end') content[i] = u.toolCall;
            return { ...p, content };
          });
          break;
        case 'message_end': {
          const m = e.message as AgentMessage;
          if (m.role === 'assistant') setPartial(null);
          setMessages((list) => {
            const last = list[list.length - 1];
            if (last && last.role === m.role && last.timestamp && last.timestamp === m.timestamp) return list;
            return [...list, m];
          });
          break;
        }
        case 'tool_execution_start':
          setRunning((r) => ({ ...r, [e.toolCallId]: { toolName: e.toolName, args: e.args } }));
          break;
        case 'tool_execution_update':
          setRunning((r) => ({ ...r, [e.toolCallId]: { toolName: e.toolName, args: e.args, partialResult: e.partialResult } }));
          break;
        case 'tool_execution_end':
          setRunning((r) => {
            const n = { ...r };
            delete n[e.toolCallId];
            return n;
          });
          break;
        case 'queue_update':
          setLive((l) => (l ? { ...l, queue: { steering: e.steering || [], followUp: e.followUp || [] } } : l));
          break;
        case 'compaction_start':
          setActivity(`Compacting context (${e.reason})…`);
          break;
        case 'compaction_end':
          setActivity(e.errorMessage ? `Compaction failed: ${e.errorMessage}` : null);
          if (!e.aborted && !e.errorMessage) loadLive(liveId).catch(() => {});
          break;
        case 'auto_retry_start':
          setActivity(`Retrying ${e.attempt}/${e.maxAttempts} in ${Math.round(e.delayMs / 1000)} s: ${e.errorMessage}`);
          break;
        case 'auto_retry_end':
          setActivity(e.success ? null : `Gave up: ${e.finalError}`);
          break;
        case 'agent_settled':
          setLive((l) => (l ? { ...l, status: 'idle' } : l));
          setPartial(null);
          setRunning({});
          loadLive(liveId).catch(() => {});
          break;
        case 'extension_ui_request':
          if (['select', 'confirm', 'input', 'editor'].includes(e.method)) setLive((l) => (l ? { ...l, pendingUi: [...l.pendingUi.filter((r) => r.id !== e.id), e as UiRequest] } : l));
          else if (e.method === 'notify') toast(String(e.message || ''));
          break;
        case 'console_ui_closed':
          setLive((l) => (l ? { ...l, pendingUi: l.pendingUi.filter((r) => r.id !== e.id) } : l));
          break;
        case 'extension_error':
          toast(`Extension error: ${e.error}`, true);
          break;
        case 'console_exit':
          setLive((l) => (l ? { ...l, status: 'exited', exitCode: e.code, stderrTail: e.stderr } : l));
          break;
      }
    });
  }, [liveId, loadLive, toast]);

  // ---- scrolling: follow the stream unless the reader scrolled up
  const onScroll = () => {
    const el = scroller.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages, partial, running]);
  useEffect(() => {
    stick.current = true;
  }, [liveId, session?.id]);

  const results = useMemo(() => {
    const m = new Map<string, AgentMessage>();
    for (const x of messages) if (x.role === 'toolResult' && x.toolCallId) m.set(x.toolCallId, x);
    return m;
  }, [messages]);

  const status = live?.status;
  const busy = status === 'streaming' || status === 'compacting' || status === 'starting';
  const readOnly = !liveId;

  // ---- actions
  const ensureLive = async (): Promise<string | null> => {
    if (liveId) return liveId;
    if (!session) return null;
    const l = await run(() => api.post<Live>('/api/live/open', { file: session.file }));
    if (l) onOpened(l);
    return l?.liveId ?? null;
  };

  const send = async (mode: 'prompt' | 'steer' | 'followUp' = 'prompt') => {
    const msg = text.trim();
    if (!msg && !images.length) return;
    setSending(true);
    try {
      const id = await ensureLive();
      if (!id) return;
      if (msg.startsWith('!') && !images.length) {
        const command = msg.replace(/^!!?/, '');
        const r = await run(() => api.post(`/api/live/${id}/bash`, { command, excludeFromContext: msg.startsWith('!!') }));
        if (r) {
          setText('');
          loadLive(id).catch(() => {});
        }
        return;
      }
      const r = await run(() => api.post(`/api/live/${id}/prompt`, { message: msg, images, mode }));
      if (r) {
        setText('');
        setImages([]);
        stick.current = true;
      }
    } finally {
      setSending(false);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send(busy ? 'steer' : 'prompt');
    }
    if (e.key === 'Escape' && busy && liveId) run(() => api.post(`/api/live/${liveId}/abort`));
  };

  const onPaste = (e: ClipboardEvent) => {
    const files = [...e.clipboardData.items].filter((i) => i.type.startsWith('image/')).map((i) => i.getAsFile()).filter(Boolean) as File[];
    if (!files.length) return;
    e.preventDefault();
    for (const f of files) {
      const r = new FileReader();
      r.onload = () => {
        const s = String(r.result);
        const [, mime, data] = /^data:([^;]+);base64,(.*)$/.exec(s) || [];
        if (data && /^image\/(png|jpeg|gif|webp)$/.test(mime)) setImages((x) => [...x, { data, mimeType: mime }].slice(0, 10));
      };
      r.readAsDataURL(f);
    }
  };

  const rename = async () => {
    const n = name.trim();
    if (!n || n === (live?.sessionName || session?.name || '')) return;
    if (liveId) await run(() => api.post(`/api/live/${liveId}/name`, { name: n }), 'Renamed');
    else if (session) await run(() => api.post('/api/sessions/rename', { file: session.file, name: n }), 'Renamed');
  };

  const fork = async (entryId: string) => {
    if (!liveId) return;
    const r = await run(() => api.post<{ result: { text?: string; cancelled?: boolean } }>(`/api/live/${liveId}/fork`, { entryId }), 'Forked into a new session');
    if (r?.result?.text) setText(r.result.text);
    if (r) loadLive(liveId).catch(() => {});
  };

  // user messages with text, in order, line up with get_fork_messages
  let userIndex = -1;

  const scopedFirst = useMemo(() => {
    if (!models) return [];
    const scoped = new Set(models.scoped);
    const all = models.models.map((m) => `${m.provider}/${m.id}`);
    return [...models.scoped.filter((s) => all.includes(s)), ...all.filter((x) => !scoped.has(x))];
  }, [models]);
  const currentModel = live?.model ? `${live.model.provider}/${live.model.id}` : session?.model || '';
  const ctx = stats?.contextUsage;

  if (!session && !liveId) return null;

  return (
    <div className="main">
      <div className="chat-head">
        <div className="line1">
          <span className={`dot ${busy ? 'busy' : liveId && status !== 'exited' ? 'live' : session?.activeElsewhere ? 'warn' : ''}`} />
          <input
            className="name-input"
            value={name}
            placeholder={title}
            aria-label="Session name"
            onChange={(e) => setName(e.target.value)}
            onBlur={rename}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
          {liveId && status !== 'exited' ? (
            <>
              <button className="btn ghost sm" onClick={() => setCompactOpen(true)} disabled={busy}>Compact</button>
              <button className="btn ghost sm" onClick={() => run(() => api.post<{ result: { path: string } }>(`/api/live/${liveId}/export`).then((r) => api.post('/api/open', { path: r.result.path })))}>Export</button>
              <button className="btn ghost sm" title="Copy this session into a new one and continue there" onClick={() => run(() => api.post(`/api/live/${liveId}/clone`).then(() => loadLive(liveId)), 'Cloned: you are now in the copy')} disabled={busy}>Clone</button>
              <button className="btn ghost sm" title="Stop this Pi process (the session file stays)" onClick={() => run(() => api.del(`/api/live/${liveId}`)).then(onClosed)}>Close</button>
            </>
          ) : session && !session.activeElsewhere ? (
            <button className="btn sm" onClick={() => ensureLive()}>Open</button>
          ) : null}
        </div>
        <div className="line2">
          <span className="mono ellipsis" style={{ maxWidth: 380 }} title={live?.cwd || session?.cwd || ''}>
            {shortPath(live?.cwd || session?.cwd, home)}
          </span>
          {liveId && status !== 'exited' && models ? (
            <select
              className="field sm"
              style={{ width: 'auto', maxWidth: 260 }}
              value={currentModel}
              aria-label="Model"
              onChange={(e) => {
                const [provider, ...rest] = e.target.value.split('/');
                run(() => api.post(`/api/live/${liveId}/model`, { provider, modelId: rest.join('/') }).then(() => loadLive(liveId)), 'Model changed');
              }}
            >
              {!scopedFirst.includes(currentModel) && currentModel && <option value={currentModel}>{currentModel}</option>}
              {scopedFirst.map((m, i) => (
                <option key={m} value={m}>
                  {i < (models.scoped?.length || 0) ? '★ ' : ''}
                  {m}
                </option>
              ))}
            </select>
          ) : (
            currentModel && <span>{currentModel}</span>
          )}
          {liveId && status !== 'exited' && live?.model?.reasoning !== false && (
            <select className="field sm" style={{ width: 'auto' }} value={live?.thinkingLevel || 'off'} aria-label="Thinking level" onChange={(e) => run(() => api.post(`/api/live/${liveId}/thinking`, { level: e.target.value }))}>
              {levels.map((l) => (
                <option key={l} value={l}>
                  thinking: {l}
                </option>
              ))}
            </select>
          )}
          {stats ? (
            <>
              <span className="stat">tokens <b>{compact(stats.tokens?.total)}</b></span>
              <span className="stat">cost <b>{money(stats.cost)}</b></span>
              {ctx && ctx.percent != null && (
                <span className="stat" title={`${compact(ctx.tokens)} of ${compact(ctx.contextWindow)} tokens`}>
                  context <span className={`meter${ctx.percent > 75 ? ' warn' : ''}`}><i style={{ width: `${Math.min(100, ctx.percent)}%` }} /></span> <b>{Math.round(ctx.percent)}%</b>
                </span>
              )}
            </>
          ) : session ? (
            <>
              <span className="stat">cost <b>{money(session.cost)}</b></span>
              <span>{ago(session.updated)}</span>
            </>
          ) : null}
          {live && Object.values(live.statusLines || {}).map((s, i) => <span key={i} className="chip">{s}</span>)}
        </div>
      </div>

      {readOnly && session?.activeElsewhere && (
        <div className="banner warn">
          <span className="grow">
            <b>Probably open in a terminal.</b> This session changed {ago(session.updated)} and no window here owns it. Two Pi processes writing the same session can interleave its history.
          </span>
          <button className="btn ghost sm" onClick={() => run(() => api.post<Live>('/api/sessions/fork', { file: session.file, parentSessionId: session.id })).then((l) => l && onOpened(l))}>
            <Icon.fork /> Fork a copy
          </button>
          <button className="btn sm" onClick={() => ensureLive()}>Open anyway</button>
        </div>
      )}
      {readOnly && !session?.activeElsewhere && (
        <div className="banner">
          <span className="grow muted">Saved session, not running. Send a message or press Open to continue it{offBranch ? `; ${offBranch} messages on other branches are hidden` : ''}.</span>
        </div>
      )}
      {status === 'exited' && (
        <div className="banner crit">
          <span className="grow">
            <b>This Pi process stopped</b> (exit {String(live?.exitCode)}). {live?.stderrTail ? <span className="mono small">{live.stderrTail.split('\n').filter(Boolean).slice(-2).join(' ')}</span> : null}
          </span>
          <button className="btn sm" onClick={onClosed}>Dismiss</button>
        </div>
      )}
      {activity && <div className="banner"><span className="spin" /> <span className="grow">{activity}</span></div>}

      <div className="messages" ref={scroller} onScroll={onScroll}>
        {loading && <div className="msg notice"><span className="spin" /></div>}
        {loadError && <div className="msg"><div className="note crit">{loadError}</div></div>}
        {!loading && !messages.some((m) => m.role === 'user') && !partial && (
          <div className="msg notice">No messages yet. Write below to start.</div>
        )}
        {messages.map((m, i) => {
          const isUserText = m.role === 'user' && userText(m).trim().length > 0;
          if (isUserText) userIndex++;
          const entryId = isUserText ? forkIds[userIndex] : undefined;
          return (
            <MessageView
              key={i}
              m={m}
              results={results}
              running={running}
              onFork={liveId && entryId && !busy ? () => fork(entryId) : undefined}
            />
          );
        })}
        {partial && <MessageView m={partial} results={results} running={running} streaming />}
        {busy && !partial && Object.keys(running).length === 0 && <div className="msg notice"><span className="spin" /></div>}
      </div>

      <div className="composer">
        {live && (live.queue.steering.length > 0 || live.queue.followUp.length > 0) && (
          <div className="queue">
            {live.queue.steering.map((q, i) => <div key={`s${i}`}>Steer next: {q}</div>)}
            {live.queue.followUp.map((q, i) => <div key={`f${i}`}>After this run: {q}</div>)}
            <button className="linkish small" onClick={() => run(() => api.post<{ result: { steering: string[]; followUp: string[] } }>(`/api/live/${liveId}/clear-queue`)).then((r) => r && setText([...(r.result.steering || []), ...(r.result.followUp || [])].join('\n\n')))}>
              Take back into the editor
            </button>
          </div>
        )}
        {images.length > 0 && (
          <div className="attachments">
            {images.map((im, i) => (
              <span key={i} style={{ position: 'relative' }}>
                <img src={`data:${im.mimeType};base64,${im.data}`} alt="" />
                <button className="icon-btn sm" style={{ position: 'absolute', top: -8, right: -8, background: 'var(--paper)' }} onClick={() => setImages((x) => x.filter((_, j) => j !== i))} aria-label="Remove image">
                  <Icon.close />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          className="field"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            e.target.style.height = 'auto';
            e.target.style.height = `${Math.min(e.target.scrollHeight, window.innerHeight * 0.4)}px`;
          }}
          onKeyDown={onKey}
          onPaste={onPaste}
          placeholder={busy ? 'Steer the current run (Enter), or queue a follow-up…' : 'Message Pi. Enter sends, Shift+Enter for a new line, !command runs a shell command, /skill:name loads a skill.'}
          disabled={status === 'exited'}
        />
        <div className="bar">
          <span className="grow muted small">
            {busy ? 'Working. Esc stops.' : readOnly ? 'Sending opens this session.' : ''}
          </span>
          {busy ? (
            <>
              <button className="btn ghost" onClick={() => run(() => api.post(`/api/live/${liveId}/abort`))}>
                <Icon.stop /> Stop
              </button>
              <button className="btn ghost" onClick={() => send('followUp')} disabled={sending || (!text.trim() && !images.length)} title="Deliver after the run finishes">
                Queue
              </button>
              <button className="btn" onClick={() => send('steer')} disabled={sending || (!text.trim() && !images.length)} title="Deliver after the current tool calls">
                Steer
              </button>
            </>
          ) : (
            <button className="btn" onClick={() => send('prompt')} disabled={sending || status === 'exited' || (!text.trim() && !images.length)}>
              {sending ? <span className="spin" /> : <Icon.send />} Send
            </button>
          )}
        </div>
      </div>

      {live?.pendingUi?.[0] && liveId && <UiDialog req={live.pendingUi[0]} liveId={liveId} />}
      {compactOpen && liveId && <CompactDialog liveId={liveId} onClose={() => setCompactOpen(false)} />}
    </div>
  );
}

function UiDialog({ req, liveId }: { req: UiRequest; liveId: string }) {
  const [value, setValue] = useState(req.prefill || '');
  const run = useAction();
  const answer = (a: Record<string, unknown>) => run(() => api.post(`/api/live/${liveId}/ui`, { id: req.id, ...a }));
  return (
    <Dialog title={req.title || 'Pi asks'} onClose={() => answer({ cancelled: true })}>
      {req.message && <p style={{ margin: 0 }}>{req.message}</p>}
      {req.method === 'select' && (
        <div className="lines">
          {(req.options || []).map((o) => (
            <div key={o} className="line" style={{ gridTemplateColumns: '1fr auto' }}>
              <span>{o}</span>
              <button className="btn sm" onClick={() => answer({ value: o })}>Choose</button>
            </div>
          ))}
        </div>
      )}
      {req.method === 'confirm' && (
        <div className="actions">
          <button className="btn ghost" onClick={() => answer({ confirmed: false })}>No</button>
          <button className="btn" onClick={() => answer({ confirmed: true })}>Yes</button>
        </div>
      )}
      {(req.method === 'input' || req.method === 'editor') && (
        <>
          {req.method === 'input' ? (
            <input className="field" autoFocus value={value} placeholder={req.placeholder} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && answer({ value })} />
          ) : (
            <textarea className="field" autoFocus rows={10} value={value} onChange={(e) => setValue(e.target.value)} />
          )}
          <div className="actions">
            <button className="btn ghost" onClick={() => answer({ cancelled: true })}>Cancel</button>
            <button className="btn" onClick={() => answer({ value })}>Send</button>
          </div>
        </>
      )}
    </Dialog>
  );
}

function CompactDialog({ liveId, onClose }: { liveId: string; onClose: () => void }) {
  const [instructions, setInstructions] = useState('');
  const [busy, setBusy] = useState(false);
  const run = useAction();
  return (
    <Dialog
      title="Compact context"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button
            className="btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await run(() => api.post(`/api/live/${liveId}/compact`, { instructions: instructions || undefined }), 'Compacted');
              setBusy(false);
              onClose();
            }}
          >
            {busy ? <span className="spin" /> : null} Compact
          </button>
        </>
      }
    >
      <p className="muted" style={{ margin: 0 }}>Pi summarizes older history and keeps recent messages. The original entries stay in the session file.</p>
      <label className="stack">
        <span className="label">What the summary should keep (optional)</span>
        <textarea className="field" rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} />
      </label>
    </Dialog>
  );
}
