import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { paths, readJson, HttpError, codeStamp, startStamp, startedAt } from './util.mjs';
import { spawn } from 'node:child_process';
import { scanSessions, readTranscript, deleteSession, assertSessionFile, renameSessionFile, trashInfo, emptyTrash } from './sessions.mjs';
import { getMeta, createGroup, editGroup, deleteGroup, placeSession, setFlag, setFlagMany, forgetSession, setAutoArchive, runAutoArchive, addFolder, removeFolder } from './meta.mjs';
import { bus, listLive, getLive, openSession, createSession, forkSessionFile, closeLive, shutdownAll } from './rpc.mjs';
import { listMcp, saveMcp, patchMcp, removeMcp, claudeCandidates, importFromClaude, mcpStatus } from './mcp.mjs';
import { listSkills, setSkillsEnabled, setPattern, setRoot, readSkill } from './skills.mjs';
import { listProviders, startFlow, getFlow, answerFlow, cancelFlow, logout, testProvider, testCommand, setUserEnv } from './providers.mjs';
import { listEndpoints, saveEndpoint, removeEndpoint, discoverModels } from './endpoints.mjs';
import { getSettings, patchSettings } from './settings.mjs';
import { listCredits } from './credits.mjs';
import { loadToken, tokenMatches, proof, dataDirProblem } from './auth.mjs';
import { loadPlugins } from './plugins.mjs';

const MAX_BODY = 25 * 1024 * 1024; // images can ride along with prompts
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const LOCAL_ORIGIN = /^(https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?|tauri:\/\/localhost|https?:\/\/tauri\.localhost)$/;

let modelsCache = null;
function listModels() {
  if (modelsCache && Date.now() - modelsCache.at < 10 * 60_000) return Promise.resolve(modelsCache.data);
  return new Promise((resolve) => {
    execFile(process.execPath, [paths.piCli, '--list-models'], { timeout: 60_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } }, async (err, stdout) => {
      const models = [];
      for (const line of String(stdout || '').split(/\r?\n/).slice(1)) {
        const cols = line.trim().split(/\s{2,}/);
        if (cols.length >= 6) models.push({ provider: cols[0], id: cols[1], context: cols[2], maxOut: cols[3], thinking: cols[4] === 'yes', images: cols[5] === 'yes' });
      }
      const settings = (await readJson(paths.settingsFile, {})) || {};
      const data = {
        models,
        scoped: Array.isArray(settings.enabledModels) ? settings.enabledModels : Array.isArray(settings.models) ? settings.models : [],
        defaultModel: settings.defaultProvider && settings.defaultModel ? `${settings.defaultProvider}/${settings.defaultModel}` : null,
        defaultThinking: settings.defaultThinkingLevel || null,
        error: err && !models.length ? String(err.message) : null,
      };
      if (models.length) modelsCache = { at: Date.now(), data };
      resolve(data);
    });
  });
}

/** Sessions whose file changed recently but that no console process owns: probably open in a terminal. */
const ELSEWHERE_MS = 3 * 60_000;

let lastAutoArchive = 0;

async function sessionsView() {
  const sessions = await scanSessions();
  const live = listLive();
  const norm = (p) => String(p || '').toLowerCase().replace(/\\/g, '/');
  const liveByFile = new Map(live.filter((l) => l.sessionFile).map((l) => [norm(l.sessionFile), l]));
  const now = Date.now();
  const withLive = sessions.map(({ days, ...s }) => {
    const l = liveByFile.get(norm(s.file));
    return { ...s, liveId: l?.liveId || null, liveStatus: l?.status || null, activeElsewhere: !l && now - s.updatedMs < ELSEWHERE_MS };
  });
  // the saved auto-archive rule runs at most every 10 minutes
  if (now - lastAutoArchive > 10 * 60_000) {
    lastAutoArchive = now;
    await runAutoArchive(withLive).catch((e) => console.error('[pi-console] auto-archive', e));
  }
  const meta = await getMeta();
  return {
    sessions: withLive.map((s) => ({ ...s, archived: !!meta.archived[s.id], pinned: !!meta.pinned[s.id] })),
    // live processes with no session file yet (nothing sent so far)
    pendingLive: live.filter((l) => !l.sessionFile || !sessions.some((s) => norm(s.file) === norm(l.sessionFile))),
    meta,
    sessionsDir: paths.sessionsDir,
  };
}

async function body(req) {
  if (!/^application\/json\b/.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415, 'JSON only');
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'bad JSON');
  }
}

function send(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(data ?? null));
}

function sse(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(`retry: 2000\n\n`);
  const write = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const onEvent = (e) => write('pi', e);
  let liveTimer = null;
  const onLive = () => {
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => write('live', listLive()), 50);
  };
  let sessTimer = null;
  const onSessions = () => {
    clearTimeout(sessTimer);
    sessTimer = setTimeout(() => write('sessions-changed', {}), 400);
  };
  bus.on('event', onEvent);
  bus.on('live', onLive);
  bus.on('sessions-changed', onSessions);
  write('live', listLive());
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
  req.on('close', () => {
    clearInterval(ping);
    bus.off('event', onEvent);
    bus.off('live', onLive);
    bus.off('sessions-changed', onSessions);
  });
}

const str = (v, max = 4000) => (typeof v === 'string' ? v.slice(0, max) : undefined);

function images(list) {
  if (!Array.isArray(list)) return undefined;
  return list.slice(0, 10).map((i) => {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(i?.mimeType) || typeof i?.data !== 'string') throw new HttpError(400, 'images: png, jpeg, gif or webp as base64');
    return { type: 'image', data: i.data, mimeType: i.mimeType };
  });
}

export function createApi({ token = loadToken() } = {}) {
  const pluginsReady = loadPlugins();

  async function handle(req, res) {
    const host = String(req.headers.host ?? '');
    if (!LOCAL_HOST.test(host)) throw new HttpError(403, 'local host only');
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'cross-site request refused');
    if (req.method !== 'GET') {
      const origin = req.headers.origin;
      if (origin && !LOCAL_ORIGIN.test(origin)) throw new HttpError(403, 'cross-origin request refused');
      if (req.headers['x-pi-console'] !== '1') throw new HttpError(403, 'missing X-Pi-Console header');
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;
    const M = req.method;

    // the desktop shell checks that the server on the port is ours before it trusts it with the window
    if (M === 'GET' && p === '/api/handshake') {
      const nonce = url.searchParams.get('nonce') || '';
      if (!/^[0-9a-f]{32,128}$/.test(nonce)) throw new HttpError(400, 'nonce: 32-128 hex characters');
      return send(res, 200, { proof: proof(token, nonce, req.socket.localPort) });
    }
    // EventSource cannot send headers, so the event stream takes the token in the query
    const given = req.headers['x-pi-console-token'] ?? (p === '/api/events' ? url.searchParams.get('t') : undefined);
    if (!tokenMatches(token, given)) throw new HttpError(401, 'access token missing or wrong: open Pi Console from the desktop app, or open the link that `npm run link` prints');

    const plugins = await pluginsReady;

    // ---- overview
    if (M === 'GET' && p === '/api/events') return sse(req, res);
    if (M === 'GET' && p === '/api/info')
      return send(res, 200, {
        piCli: paths.piCli,
        piAgentDir: paths.piAgentDir,
        sessionsDir: paths.sessionsDir,
        dataDir: paths.dataDir,
        home: paths.home,
        version: readPiVersion(),
        codeStamp: startStamp,
        startedAt,
        stale: codeStamp() !== startStamp,
        canRestart: !!api.onRestart,
        platform: process.platform,
        plugins: plugins.loaded.map(({ id, name }) => ({ id, name })),
        pluginErrors: plugins.errors,
        dataDirWarning: dataDirProblem(),
      });
    if (M === 'GET' && p === '/api/models') return send(res, 200, await listModels());
    // the desktop shell asks the server it started to close its Pi processes and exit
    if (M === 'POST' && p === '/api/shutdown') {
      if (!api.onShutdown) throw new HttpError(404, 'not available in dev');
      send(res, 200, { ok: true });
      setTimeout(() => api.onShutdown(), 50);
      return;
    }

    // a fresh server takes over with the code now on disk; open Pi processes close (their sessions stay on disk)
    if (M === 'POST' && p === '/api/restart') {
      if (!api.onRestart) throw new HttpError(404, 'restart the dev server by hand');
      const b = await body(req);
      const working = listLive().filter((l) => l.status === 'streaming' || l.status === 'compacting');
      if (working.length && !b.force) throw new HttpError(409, `${working.length} session${working.length === 1 ? ' is' : 's are'} still working; wait for ${working.length === 1 ? 'it' : 'them'} or stop ${working.length === 1 ? 'it' : 'them'} first`);
      send(res, 200, { ok: true });
      setTimeout(() => api.onRestart(), 50);
      return;
    }

    // ---- sessions
    if (M === 'GET' && p === '/api/sessions') return send(res, 200, await sessionsView());
    if (M === 'GET' && p === '/api/sessions/transcript') return send(res, 200, await readTranscript(url.searchParams.get('file')));
    if (M === 'GET' && p === '/api/sessions/trash') return send(res, 200, await trashInfo());
    if (M === 'POST' && p === '/api/sessions/trash/empty') return send(res, 200, await emptyTrash());
    if (M === 'POST' && p === '/api/sessions/delete') {
      const b = await body(req);
      const file = assertSessionFile(b.file);
      if (listLive().some((l) => l.sessionFile && path.resolve(l.sessionFile) === file)) throw new HttpError(409, 'close the session first');
      const movedTo = await deleteSession(file);
      if (b.sessionId) await forgetSession(String(b.sessionId));
      bus.emit('sessions-changed');
      return send(res, 200, { movedTo });
    }
    if (M === 'POST' && p === '/api/sessions/rename') {
      const b = await body(req);
      const file = assertSessionFile(b.file);
      const norm = (x) => path.resolve(x).toLowerCase();
      const l = listLive().find((x) => x.sessionFile && norm(x.sessionFile) === norm(file));
      if (l) {
        await getLive(l.liveId).send({ type: 'set_session_name', name: str(b.name, 120) });
        await getLive(l.liveId).refreshState();
      } else {
        const st = fs.statSync(file);
        if (Date.now() - st.mtimeMs < ELSEWHERE_MS && !b.force) throw new HttpError(409, 'this session changed in the last few minutes and may be open in a terminal; rename it there with /name');
        await renameSessionFile(file, b.name);
      }
      bus.emit('sessions-changed');
      return send(res, 200, { ok: true });
    }
    if (M === 'POST' && p === '/api/sessions/fork') {
      const b = await body(req);
      const file = assertSessionFile(b.file);
      const { header } = await readTranscript(file);
      const cwd = header.cwd && fs.existsSync(header.cwd) ? header.cwd : str(b.cwd, 1000);
      if (!cwd || !fs.existsSync(cwd)) throw new HttpError(409, 'the session folder no longer exists; pick a folder');
      const l = await forkSessionFile({ file, cwd, name: str(b.name, 120) });
      if (l.state.sessionId && b.parentSessionId) await placeSession(l.state.sessionId, { parentSessionId: String(b.parentSessionId) }).catch(() => {});
      bus.emit('sessions-changed');
      return send(res, 200, l.view());
    }
    if (M === 'POST' && p === '/api/open') {
      const b = await body(req);
      if (b.url) {
        const u = String(b.url);
        if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(u) && !/^https:\/\//.test(u)) throw new HttpError(400, 'only http(s) links');
        openExternal(u);
      } else if (b.path) {
        const target = path.resolve(String(b.path));
        if (!fs.existsSync(target)) throw new HttpError(404, 'not found');
        openExternal(target, true);
      } else throw new HttpError(400, 'url or path');
      return send(res, 200, { ok: true });
    }
    if (M === 'POST' && p === '/api/sessions/place') {
      const b = await body(req);
      return send(res, 200, await placeSession(b.sessionId, b.place ?? null));
    }
    if (M === 'POST' && p === '/api/sessions/flag') {
      const b = await body(req);
      return send(res, 200, await setFlag(b.flag, b.sessionId, !!b.on));
    }
    if (M === 'POST' && p === '/api/sessions/flag-many') {
      const b = await body(req);
      const out = await setFlagMany(b.flag, b.sessionIds, !!b.on);
      bus.emit('sessions-changed');
      return send(res, 200, out);
    }
    if (M === 'POST' && p === '/api/sessions/auto-archive') {
      const b = await body(req);
      const out = await setAutoArchive(b.rule ?? null);
      lastAutoArchive = 0; // apply on the next list
      bus.emit('sessions-changed');
      return send(res, 200, out);
    }
    // cost and tokens per local day and model, per session (for any date range in the UI)
    if (M === 'GET' && p === '/api/usage') {
      const sessions = await scanSessions();
      return send(res, 200, {
        sessions: sessions.filter((s) => Object.keys(s.days || {}).length).map((s) => ({ id: s.id, title: s.title, cwd: s.cwd, days: s.days })),
      });
    }
    if (M === 'GET' && p === '/api/credits') return send(res, 200, await listCredits({ refresh: url.searchParams.get('refresh') === '1' }));
    if (M === 'GET' && p === '/api/fs/check') {
      const raw = String(url.searchParams.get('path') || '').trim();
      if (!raw || !path.isAbsolute(raw)) return send(res, 200, { absolute: false, exists: false, isDir: false });
      const st = fs.statSync(raw, { throwIfNoEntry: false });
      return send(res, 200, { absolute: true, exists: !!st, isDir: !!st?.isDirectory() });
    }
    if (M === 'POST' && p === '/api/folders') {
      const b = await body(req);
      const out = await addFolder(b.path, { create: !!b.create });
      bus.emit('sessions-changed');
      return send(res, 200, out);
    }
    if (M === 'POST' && p === '/api/folders/remove') {
      const b = await body(req);
      const out = await removeFolder(b.path);
      bus.emit('sessions-changed');
      return send(res, 200, out);
    }
    if (M === 'POST' && p === '/api/groups') {
      const b = await body(req);
      return send(res, 200, await createGroup(b.name, b.parentId || null));
    }
    const g = /^\/api\/groups\/(g_[0-9a-f]{10})$/.exec(p);
    if (g && M === 'PATCH') return send(res, 200, await editGroup(g[1], await body(req)));
    if (g && M === 'DELETE') return send(res, 200, await deleteGroup(g[1]));

    // ---- live sessions (Pi RPC processes)
    if (M === 'GET' && p === '/api/live') return send(res, 200, listLive());
    if (M === 'POST' && p === '/api/live/open') {
      const b = await body(req);
      const file = assertSessionFile(b.file);
      const { header } = await readTranscript(file);
      let cwd = header.cwd;
      if (!cwd || !fs.existsSync(cwd)) {
        if (!b.cwdOverride) throw new HttpError(409, `the session's folder no longer exists: ${cwd}`);
        cwd = String(b.cwdOverride);
      }
      const l = await openSession({ file, cwd });
      return send(res, 200, l.view());
    }
    if (M === 'POST' && p === '/api/live/create') {
      const b = await body(req);
      let ctx = {};
      if (b.plugin) {
        const pl = plugins.loaded.find((x) => x.id === b.plugin);
        if (!pl?.sessionContext) throw new HttpError(404, `no plugin "${b.plugin}" that starts sessions`);
        ctx = (await pl.sessionContext(String(b.contextKey ?? ''))) || {};
      }
      const cwd = str(b.cwd, 1000) || ctx.cwd;
      if (!cwd || !path.isAbsolute(cwd)) throw new HttpError(400, 'cwd must be an absolute folder');
      if (b.createFolder && !fs.existsSync(cwd)) await addFolder(cwd, { create: true });
      let parentSession = null;
      if (b.parentSessionFile) parentSession = assertSessionFile(b.parentSessionFile);
      const l = await createSession({
        cwd,
        name: str(b.name, 120) || ctx.name,
        model: str(b.model, 200),
        thinking: str(b.thinking, 20),
        parentSession,
        appendSystemPrompt: [ctx.appendSystemPrompt, str(b.appendSystemPrompt, 20000)].filter(Boolean).join('\n\n') || undefined,
        noSkills: !!b.noSkills,
        noMcp: !!b.noMcp,
        noContextFiles: !!b.noContextFiles,
      });
      if (b.groupId && l.state.sessionId) await placeSession(l.state.sessionId, { groupId: b.groupId }).catch(() => {});
      if (b.parentSessionId && l.state.sessionId && !parentSession) await placeSession(l.state.sessionId, { parentSessionId: b.parentSessionId }).catch(() => {});
      if (str(b.prompt, 200000)) await l.send({ type: 'prompt', message: b.prompt, images: images(b.images) });
      return send(res, 200, l.view());
    }
    const lv = /^\/api\/live\/([0-9a-f-]{36})(?:\/([a-z_-]+))?$/.exec(p);
    if (lv) {
      const [, liveId, action] = lv;
      const l = getLive(liveId);
      if (M === 'GET' && !action) return send(res, 200, await l.snapshot());
      if (M === 'GET' && action === 'stats') return send(res, 200, await l.send({ type: 'get_session_stats' }));
      if (M === 'GET' && action === 'models') return send(res, 200, await l.send({ type: 'get_available_models' }));
      if (M === 'GET' && action === 'thinking') return send(res, 200, await l.send({ type: 'get_available_thinking_levels' }));
      if (M === 'GET' && action === 'commands') return send(res, 200, await l.send({ type: 'get_commands' }));
      if (M === 'GET' && action === 'forks') return send(res, 200, await l.send({ type: 'get_fork_messages' }));
      if (M === 'GET' && action === 'tree') return send(res, 200, await l.send({ type: 'get_tree' }));
      if (M === 'DELETE' && !action) {
        closeLive(liveId);
        return send(res, 200, { closed: true });
      }
      if (M === 'POST') {
        const b = await body(req);
        let out;
        switch (action) {
          case 'prompt': {
            const message = str(b.message, 200000);
            if (!message && !b.images?.length) throw new HttpError(400, 'empty message');
            const mode = b.mode; // prompt | steer | followUp
            if (mode === 'steer') out = await l.send({ type: 'steer', message, images: images(b.images) });
            else if (mode === 'followUp') out = await l.send({ type: 'follow_up', message, images: images(b.images) });
            else out = await l.send({ type: 'prompt', message, images: images(b.images), ...(l.status === 'streaming' ? { streamingBehavior: 'followUp' } : {}) });
            break;
          }
          case 'abort':
            await l.send({ type: 'clear_queue' }).catch(() => null);
            out = await l.send({ type: 'abort' });
            break;
          case 'clear-queue':
            out = await l.send({ type: 'clear_queue' });
            break;
          case 'model':
            out = await l.send({ type: 'set_model', provider: str(b.provider, 100), modelId: str(b.modelId, 200) });
            await l.refreshState();
            break;
          case 'thinking':
            out = await l.send({ type: 'set_thinking_level', level: str(b.level, 20) });
            await l.refreshState();
            break;
          case 'name':
            out = await l.send({ type: 'set_session_name', name: str(b.name, 120) });
            await l.refreshState();
            bus.emit('sessions-changed');
            break;
          case 'compact':
            out = await l.send({ type: 'compact', customInstructions: str(b.instructions, 4000) });
            break;
          case 'bash':
            out = await l.send({ type: 'bash', command: str(b.command, 20000), excludeFromContext: !!b.excludeFromContext });
            break;
          case 'fork': {
            const parentFile = l.state.sessionFile;
            out = await l.send({ type: 'fork', entryId: str(b.entryId, 100) });
            await l.refreshState();
            bus.emit('sessions-changed');
            out = { ...out, parentFile };
            break;
          }
          case 'clone':
            out = await l.send({ type: 'clone' });
            await l.refreshState();
            bus.emit('sessions-changed');
            break;
          case 'ui':
            l.answerUi(str(b.id, 200), b);
            out = { ok: true };
            break;
          case 'export': {
            out = await l.send({ type: 'export_html' });
            break;
          }
          default:
            throw new HttpError(404, 'unknown action');
        }
        return send(res, 200, { result: out ?? null, live: l.view() });
      }
    }

    // ---- MCP servers
    if (M === 'GET' && p === '/api/mcp') return send(res, 200, await listMcp(url.searchParams.get('cwd') || null));
    if (M === 'GET' && p === '/api/mcp/claude') return send(res, 200, await claudeCandidates());
    if (M === 'POST' && p === '/api/mcp/status') {
      const b = await body(req);
      return send(res, 200, await mcpStatus(b.cwd || null));
    }
    if (M === 'POST' && p === '/api/mcp/save') return send(res, 200, await saveMcp(await body(req)));
    if (M === 'POST' && p === '/api/mcp/patch') return send(res, 200, await patchMcp(await body(req)));
    if (M === 'POST' && p === '/api/mcp/remove') return send(res, 200, await removeMcp(await body(req)));
    if (M === 'POST' && p === '/api/mcp/import-claude') {
      const b = await body(req);
      if (!Array.isArray(b.names) || !b.names.length) throw new HttpError(400, 'names required');
      return send(res, 200, await importFromClaude(b.names.map(String).slice(0, 100)));
    }

    // ---- skills
    if (M === 'GET' && p === '/api/skills') return send(res, 200, await listSkills());
    if (M === 'GET' && p === '/api/skills/read') return send(res, 200, await readSkill(url.searchParams.get('dir')));
    if (M === 'POST' && p === '/api/skills/enable') {
      const b = await body(req);
      return send(res, 200, await setSkillsEnabled(b.dirs, !!b.enabled));
    }
    if (M === 'POST' && p === '/api/skills/pattern') {
      const b = await body(req);
      return send(res, 200, await setPattern(b.pattern, !!b.on));
    }
    if (M === 'POST' && p === '/api/skills/root') {
      const b = await body(req);
      return send(res, 200, await setRoot(b.dir, !!b.on));
    }

    // ---- providers and credentials (through Pi's SDK)
    if (M === 'GET' && p === '/api/providers') return send(res, 200, await listProviders());
    if (M === 'POST' && p === '/api/providers/login') return send(res, 200, await startFlow(await body(req)));
    const fl = /^\/api\/providers\/flows\/([0-9a-f-]{36})(?:\/(answer|cancel))?$/.exec(p);
    if (fl && M === 'GET' && !fl[2]) return send(res, 200, getFlow(fl[1]));
    if (fl && M === 'POST' && fl[2] === 'answer') {
      const out = await answerFlow(fl[1], await body(req));
      return send(res, 200, out);
    }
    if (fl && M === 'POST' && fl[2] === 'cancel') return send(res, 200, cancelFlow(fl[1]));
    if (M === 'POST' && p === '/api/providers/logout') {
      const b = await body(req);
      return send(res, 200, await logout(b.providerId));
    }
    if (M === 'POST' && p === '/api/providers/test') {
      const b = await body(req);
      return send(res, 200, await testProvider(b.providerId, b.modelId));
    }
    if (M === 'POST' && p === '/api/providers/test-command') {
      const b = await body(req);
      return send(res, 200, await testCommand(b.command));
    }
    if (M === 'POST' && p === '/api/providers/env') {
      const b = await body(req);
      return send(res, 200, await setUserEnv(String(b.name || ''), b.value === null ? null : String(b.value ?? '')));
    }
    if (M === 'GET' && p === '/api/endpoints') return send(res, 200, await listEndpoints());
    if (M === 'POST' && p === '/api/endpoints/save') {
      const out = await saveEndpoint(await body(req));
      modelsCache = null;
      return send(res, 200, out);
    }
    if (M === 'POST' && p === '/api/endpoints/remove') {
      const b = await body(req);
      const out = await removeEndpoint(String(b.id || ''));
      modelsCache = null;
      return send(res, 200, out);
    }
    if (M === 'POST' && p === '/api/endpoints/discover') return send(res, 200, await discoverModels(await body(req)));

    // ---- Pi settings.json
    if (M === 'GET' && p === '/api/settings') return send(res, 200, await getSettings({ scope: url.searchParams.get('scope') || 'user', cwd: url.searchParams.get('cwd') }));
    if (M === 'POST' && p === '/api/settings/patch') {
      const out = await patchSettings(await body(req));
      modelsCache = null;
      return send(res, 200, out);
    }

    // ---- plugins: /api/plugins/<id>/<path>, behind the same checks as every other route
    const pm = /^\/api\/plugins\/([a-z][a-z0-9-]*)(\/.*)?$/.exec(p);
    if (pm) {
      const pl = plugins.loaded.find((x) => x.id === pm[1]);
      const out = pl?.handle ? await pl.handle({ method: M, path: pm[2] || '/', url, body: () => body(req) }) : undefined;
      if (out !== undefined) return send(res, 200, out);
    }

    throw new HttpError(404, 'not found');
  }

  const api = (req, res, next) => {
    if (!String(req.url ?? '').startsWith('/api/')) return next ? next() : send(res, 404, { error: 'not found' });
    handle(req, res).catch((e) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error('[pi-console]', e);
      if (!res.headersSent) send(res, status, { error: status === 500 ? `server error: ${e.message}` : e.message });
    });
  };
  api.shutdown = shutdownAll;
  api.token = token;
  return api;
}

function openExternal(target, isPath = false) {
  if (process.platform === 'win32') {
    if (isPath) spawn('explorer.exe', [fs.statSync(target).isDirectory() ? target : `/select,${target}`], { windowsHide: false, detached: true }).unref();
    else spawn('rundll32.exe', ['url.dll,FileProtocolHandler', target], { detached: true, windowsHide: true }).unref();
  } else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [target], { detached: true }).unref();
}

let piVersion = null;
function readPiVersion() {
  if (piVersion) return piVersion;
  try {
    piVersion = JSON.parse(fs.readFileSync(path.resolve(path.dirname(paths.piCli), '..', '..', 'package.json'), 'utf8')).version;
  } catch {
    piVersion = 'unknown';
  }
  return piVersion;
}
