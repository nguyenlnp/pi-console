import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { paths, HttpError } from './util.mjs';

/** Global bus: emits 'event' with { liveId, event } and 'live' when the list of live sessions changes. */
export const bus = new EventEmitter();
bus.setMaxListeners(100);

// The console may itself be started from inside a Pi session; never hand that session's identity to children.
const STRIP_ENV = ['PI_SESSION_FILE', 'PI_SESSION_ID', 'PI_MODEL', 'PI_PROVIDER', 'PI_REASONING_LEVEL', 'PI_CODING_AGENT'];
const THINKING = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const COMMAND_TIMEOUT = { compact: 15 * 60_000, abort: 120_000, new_session: 120_000, switch_session: 120_000, fork: 120_000, clone: 120_000, bash: 30 * 60_000 };

function childEnv() {
  const env = { ...process.env, PI_CONSOLE: '1' };
  for (const k of STRIP_ENV) delete env[k];
  return env;
}

class LiveSession {
  constructor({ cwd, args, label }) {
    this.liveId = crypto.randomUUID();
    this.cwd = cwd;
    this.args = args;
    this.label = label;
    this.status = 'starting';
    this.startedAt = new Date().toISOString();
    this.lastActivity = Date.now();
    this.state = {};
    this.partial = null; // assistant message being streamed
    this.runningTools = {}; // toolCallId -> { toolName, args, partialResult }
    this.queue = { steering: [], followUp: [] };
    this.pendingUi = []; // extension dialogs waiting for an answer
    this.statusLines = {}; // extension setStatus key -> text
    this.notices = []; // extension notify, last 20
    this.stderr = '';
    this.exitCode = null;
    this.pending = new Map();
    this.seq = 0;
    this.buf = Buffer.alloc(0);
    this.ready = this.#start();
  }

  #start() {
    if (!paths.piCli) throw new HttpError(500, 'Pi CLI not found (set PI_CLI)');
    if (!fs.existsSync(this.cwd)) throw new HttpError(400, `working folder does not exist: ${this.cwd}`);
    this.proc = spawn(process.execPath, [paths.piCli, '--mode', 'rpc', ...this.args], {
      cwd: this.cwd,
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc.stdout.on('data', (chunk) => this.#onData(chunk));
    this.proc.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-8000);
    });
    this.proc.on('error', (e) => {
      this.stderr += `\n[spawn error] ${e.message}`;
    });
    this.proc.on('exit', (code) => {
      this.exitCode = code;
      this.status = 'exited';
      for (const [, p] of this.pending) p.reject(new Error(`Pi exited (code ${code})`));
      this.pending.clear();
      this.#emit({ type: 'console_exit', code, stderr: this.stderr.slice(-2000) });
      bus.emit('live');
    });
    this.proc.stdin.on('error', () => {});
    return this.refreshState().then(
      () => {
        if (this.status === 'starting') this.status = 'idle';
        this.#emit({ type: 'console_ready' });
        bus.emit('live');
        return this;
      },
      (e) => {
        this.kill();
        throw new HttpError(500, `Pi did not start: ${e.message}${this.stderr ? `\n${this.stderr.slice(-1500)}` : ''}`);
      },
    );
  }

  #onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let nl;
    // split on LF only (never on U+2028/2029, which are legal inside JSON strings)
    while ((nl = this.buf.indexOf(0x0a)) !== -1) {
      let line = this.buf.subarray(0, nl);
      this.buf = this.buf.subarray(nl + 1);
      if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
      if (!line.length) continue;
      let rec;
      try {
        rec = JSON.parse(line.toString('utf8'));
      } catch {
        continue;
      }
      this.#onRecord(rec);
    }
  }

  #onRecord(rec) {
    this.lastActivity = Date.now();
    if (rec.type === 'response') {
      const p = rec.id ? this.pending.get(rec.id) : null;
      if (p) {
        this.pending.delete(rec.id);
        clearTimeout(p.timer);
        if (rec.success) p.resolve(rec.data);
        else p.reject(new HttpError(400, rec.error || `${rec.command} failed`));
      }
      return;
    }
    if (rec.type === 'extension_ui_request') {
      const dialog = ['select', 'confirm', 'input', 'editor'].includes(rec.method);
      if (dialog) {
        this.pendingUi.push(rec);
        if (rec.timeout) setTimeout(() => this.#dropUi(rec.id), rec.timeout + 1000);
      } else if (rec.method === 'notify') {
        this.notices = [...this.notices, { at: Date.now(), message: rec.message, level: rec.notifyType || rec.level }].slice(-20);
      } else if (rec.method === 'setStatus') {
        if (rec.statusText) this.statusLines[rec.statusKey] = rec.statusText;
        else delete this.statusLines[rec.statusKey];
      }
      this.#emit(rec);
      return;
    }
    this.#track(rec);
    this.#emit(rec);
  }

  #dropUi(id) {
    const before = this.pendingUi.length;
    this.pendingUi = this.pendingUi.filter((r) => r.id !== id);
    if (this.pendingUi.length !== before) this.#emit({ type: 'console_ui_closed', id });
  }

  /** Keep enough state to rebuild the view for a client that connects mid-stream. */
  #track(ev) {
    switch (ev.type) {
      case 'agent_start':
        this.status = 'streaming';
        break;
      case 'agent_settled':
        this.status = 'idle';
        this.partial = null;
        this.runningTools = {};
        this.refreshState().catch(() => {});
        bus.emit('sessions-changed');
        break;
      case 'compaction_start':
        this.status = 'compacting';
        break;
      case 'compaction_end':
        if (this.status === 'compacting') this.status = this.state.isStreaming ? 'streaming' : 'idle';
        break;
      case 'message_start':
        if (ev.message?.role === 'assistant') this.partial = { ...ev.message, content: [] };
        break;
      case 'message_update': {
        const p = this.partial;
        const u = ev.assistantMessageEvent;
        if (!p || !u) break;
        const i = u.contentIndex;
        if (u.type === 'text_start') p.content[i] = { type: 'text', text: '' };
        else if (u.type === 'text_delta' && p.content[i]) p.content[i].text += u.delta;
        else if (u.type === 'text_end') p.content[i] = { type: 'text', text: u.content };
        else if (u.type === 'thinking_start') p.content[i] = { type: 'thinking', thinking: '' };
        else if (u.type === 'thinking_delta' && p.content[i]) p.content[i].thinking += u.delta;
        else if (u.type === 'thinking_end') p.content[i] = { type: 'thinking', thinking: u.content };
        else if (u.type === 'toolcall_start') p.content[i] = { type: 'toolCall', id: u.id, name: u.toolName, arguments: {}, argsText: '' };
        else if (u.type === 'toolcall_delta' && p.content[i]) p.content[i].argsText += u.delta;
        else if (u.type === 'toolcall_end') p.content[i] = u.toolCall;
        if (ev.usage) p.usage = ev.usage;
        break;
      }
      case 'message_end':
        if (ev.message?.role === 'assistant') this.partial = null;
        break;
      case 'tool_execution_start':
        this.runningTools[ev.toolCallId] = { toolName: ev.toolName, args: ev.args, startedAt: Date.now() };
        break;
      case 'tool_execution_update':
        if (this.runningTools[ev.toolCallId]) this.runningTools[ev.toolCallId].partialResult = ev.partialResult;
        break;
      case 'tool_execution_end':
        delete this.runningTools[ev.toolCallId];
        break;
      case 'queue_update':
        this.queue = { steering: ev.steering || [], followUp: ev.followUp || [] };
        break;
      case 'session_info_changed':
        this.state.sessionName = ev.name;
        bus.emit('sessions-changed');
        break;
      case 'thinking_level_changed':
        this.state.thinkingLevel = ev.level;
        break;
    }
  }

  #emit(event) {
    bus.emit('event', { liveId: this.liveId, event });
  }

  send(cmd) {
    if (this.status === 'exited') return Promise.reject(new HttpError(409, 'this Pi process has exited'));
    const id = `pc-${++this.seq}`;
    const line = JSON.stringify({ ...cmd, id }) + '\n';
    return new Promise((resolve, reject) => {
      const ms = COMMAND_TIMEOUT[cmd.type] ?? 60_000;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HttpError(504, `${cmd.type} timed out`));
      }, ms);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(line);
    });
  }

  answerUi(id, answer) {
    const req = this.pendingUi.find((r) => r.id === id);
    if (!req) throw new HttpError(404, 'that question is no longer open');
    const rec = { type: 'extension_ui_response', id };
    if (answer?.cancelled) rec.cancelled = true;
    else if (req.method === 'confirm') rec.confirmed = !!answer?.confirmed;
    else rec.value = String(answer?.value ?? '');
    this.proc.stdin.write(JSON.stringify(rec) + '\n');
    this.#dropUi(id);
  }

  async refreshState() {
    const s = await this.send({ type: 'get_state' });
    this.state = s || {};
    if (this.status !== 'exited') {
      if (s?.isCompacting) this.status = 'compacting';
      else if (s?.isStreaming) this.status = 'streaming';
      else if (this.status !== 'starting') this.status = 'idle';
    }
    this.#emit({ type: 'console_state', state: this.view() });
    return this.state;
  }

  view() {
    const m = this.state.model;
    return {
      liveId: this.liveId,
      status: this.status,
      cwd: this.cwd,
      label: this.label,
      startedAt: this.startedAt,
      lastActivity: new Date(this.lastActivity).toISOString(),
      sessionId: this.state.sessionId || null,
      sessionFile: this.state.sessionFile || null,
      sessionName: this.state.sessionName || null,
      model: m ? { provider: m.provider, id: m.id, name: m.name, contextWindow: m.contextWindow, reasoning: m.reasoning, input: m.input } : null,
      thinkingLevel: this.state.thinkingLevel || null,
      messageCount: this.state.messageCount ?? 0,
      pendingMessageCount: this.state.pendingMessageCount ?? 0,
      queue: this.queue,
      pendingUi: this.pendingUi,
      statusLines: this.statusLines,
      notices: this.notices,
      exitCode: this.exitCode,
      stderrTail: this.status === 'exited' ? this.stderr.slice(-2000) : undefined,
    };
  }

  /** Snapshot for a client opening this session: settled messages plus whatever is mid-stream. */
  async snapshot() {
    const data = await this.send({ type: 'get_messages' });
    return { live: this.view(), messages: data?.messages || [], partial: this.partial, runningTools: this.runningTools };
  }

  close() {
    if (this.status === 'exited') return;
    try {
      this.proc.stdin.end();
    } catch {}
    setTimeout(() => this.kill(), 8000).unref();
  }

  kill() {
    if (this.status === 'exited' || !this.proc) return;
    try {
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { windowsHide: true });
      else this.proc.kill('SIGKILL');
    } catch {}
  }
}

const live = new Map();

export function listLive() {
  return [...live.values()].map((l) => l.view());
}

export function getLive(liveId) {
  const l = live.get(String(liveId));
  if (!l) throw new HttpError(404, 'session is not open');
  return l;
}

function findBySessionFile(file) {
  const norm = (p) => String(p || '').toLowerCase().replace(/\\/g, '/');
  for (const l of live.values()) if (l.status !== 'exited' && norm(l.state.sessionFile) === norm(file)) return l;
  return null;
}

function commonArgs({ model, thinking, name }) {
  const args = [];
  if (model) {
    if (!/^[\w.:/@+-]{1,200}$/.test(model)) throw new HttpError(400, 'bad model id');
    args.push('--model', model);
  }
  if (thinking) {
    if (!THINKING.has(thinking)) throw new HttpError(400, 'bad thinking level');
    args.push('--thinking', thinking);
  }
  if (name) args.push('--name', String(name).slice(0, 120));
  return args;
}

async function register(l) {
  live.set(l.liveId, l);
  bus.emit('live');
  try {
    await l.ready;
  } catch (e) {
    live.delete(l.liveId);
    bus.emit('live');
    throw e;
  }
  return l;
}

/** Open an existing session file in a new Pi process (or return the one already open). */
export async function openSession({ file, cwd }) {
  const existing = findBySessionFile(file);
  if (existing) return existing;
  const l = new LiveSession({ cwd, args: ['--session', file], label: null });
  return register(l);
}

/** Start a brand-new session. parentSession (a session file) is written into the new session's header. */
export async function createSession({ cwd, name, model, thinking, parentSession, appendSystemPrompt, noSkills, noMcp, noContextFiles }) {
  const args = commonArgs({ model, thinking, name });
  if (noSkills) args.push('--no-skills');
  if (noMcp) args.push('--no-mcp');
  if (noContextFiles) args.push('--no-context-files');
  if (appendSystemPrompt) args.push('--append-system-prompt', String(appendSystemPrompt).slice(0, 20000));
  const l = await register(new LiveSession({ cwd, args, label: name || null }));
  if (parentSession) {
    await l.send({ type: 'new_session', parentSession });
    if (name) await l.send({ type: 'set_session_name', name: String(name).slice(0, 120) });
    await l.refreshState();
  }
  return l;
}

/** Copy a session into a new one (pi --fork) and run it; the original file is left untouched. */
export async function forkSessionFile({ file, cwd, name }) {
  const args = ['--fork', file];
  if (name) args.push('--name', String(name).slice(0, 120));
  return register(new LiveSession({ cwd, args, label: name || null }));
}

export function closeLive(liveId) {
  const l = getLive(liveId);
  l.close();
  live.delete(l.liveId);
  bus.emit('live');
}

export function shutdownAll() {
  for (const l of live.values()) l.close();
}

// drop exited processes from the list after a while so their last error stays visible briefly
setInterval(() => {
  for (const [id, l] of live) if (l.status === 'exited' && Date.now() - l.lastActivity > 10 * 60_000) live.delete(id);
}, 60_000).unref();
