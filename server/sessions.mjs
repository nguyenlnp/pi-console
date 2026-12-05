import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { paths, HttpError, isUnder } from './util.mjs';

/** file path -> { mtimeMs, size, summary } */
const cache = new Map();

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
}

function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const l = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      /* a partly written last line: skip */
    }
  }
  return out;
}

/** Local calendar day (YYYY-MM-DD) of an entry, for cost by date. */
function dayOf(e, m) {
  const t = typeof m?.timestamp === 'number' ? m.timestamp : Date.parse(e.timestamp || '');
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function summarize(file, entries, stat) {
  const header = entries.find((e) => e.type === 'session') || {};
  let name = null;
  let firstPrompt = null;
  let lastPrompt = null;
  let userCount = 0;
  let assistantCount = 0;
  let model = null;
  let cost = 0;
  let tokens = 0;
  let lastError = null;
  // usage by local day and model: { day: { model: [cost, tokens] } }
  const days = {};
  let lastDay = dayOf(header) || dayOf({ timestamp: new Date(stat.mtimeMs).toISOString() });
  const addUsage = (e, m, usage, who) => {
    const c = usage?.cost?.total || 0;
    const t = usage?.totalTokens || 0;
    if (!c && !t) return;
    const day = dayOf(e, m) || lastDay;
    lastDay = day;
    const key = who || model || 'unknown';
    const slot = ((days[day] ||= {})[key] ||= [0, 0]);
    slot[0] += c;
    slot[1] += t;
  };
  for (const e of entries) {
    if (e.type === 'session_info') name = e.name || null;
    if (e.type === 'model_change') model = `${e.provider}/${e.modelId}`;
    if (e.type === 'usage' || e.type === 'compaction' || e.type === 'branch_summary') {
      cost += e.usage?.cost?.total || 0;
      tokens += e.usage?.totalTokens || 0;
      addUsage(e, null, e.usage, null);
    }
    if (e.type !== 'message' || !e.message) continue;
    const m = e.message;
    if (m.role === 'user') {
      userCount++;
      const t = textOf(m.content).trim();
      if (t) {
        if (!firstPrompt) firstPrompt = t;
        lastPrompt = t;
      }
    } else if (m.role === 'assistant') {
      assistantCount++;
      if (m.provider && m.model) model = `${m.provider}/${m.model}`;
      cost += m.usage?.cost?.total || 0;
      tokens += m.usage?.totalTokens || 0;
      addUsage(e, m, m.usage, m.provider && m.model ? `${m.provider}/${m.model}` : null);
      lastError = m.stopReason === 'error' ? m.errorMessage || 'error' : null;
    }
  }
  for (const d of Object.values(days)) for (const v of Object.values(d)) v[0] = Math.round(v[0] * 1e6) / 1e6;
  return {
    id: header.id || path.basename(file, '.jsonl').split('_').pop(),
    file,
    cwd: header.cwd || null,
    created: header.timestamp || null,
    parentSession: header.parentSession || null,
    name,
    title: name || (firstPrompt ? firstPrompt.replace(/\s+/g, ' ').slice(0, 120) : 'Empty session'),
    firstPrompt: firstPrompt ? firstPrompt.slice(0, 400) : null,
    lastPrompt: lastPrompt ? lastPrompt.replace(/\s+/g, ' ').slice(0, 200) : null,
    userCount,
    assistantCount,
    model,
    cost: Math.round(cost * 10000) / 10000,
    tokens,
    lastError: lastError ? String(lastError).slice(0, 200) : null,
    updated: new Date(stat.mtimeMs).toISOString(),
    updatedMs: stat.mtimeMs,
    size: stat.size,
    days,
  };
}

async function listFiles(dir) {
  const out = [];
  let dirs;
  try {
    dirs = await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return out;
    throw e;
  }
  for (const d of dirs) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) {
      for (const f of await fs.readdir(full).catch(() => [])) if (f.endsWith('.jsonl')) out.push(path.join(full, f));
    } else if (d.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

export async function scanSessions() {
  const files = await listFiles(paths.sessionsDir);
  const seen = new Set();
  const result = [];
  await Promise.all(
    files.map(async (file) => {
      seen.add(file);
      let stat;
      try {
        stat = await fs.stat(file);
      } catch {
        return;
      }
      const hit = cache.get(file);
      if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
        result.push(hit.summary);
        return;
      }
      try {
        const text = await fs.readFile(file, 'utf8');
        const summary = summarize(file, parseLines(text), stat);
        cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
        result.push(summary);
      } catch {
        /* unreadable file: skip */
      }
    }),
  );
  for (const k of cache.keys()) if (!seen.has(k)) cache.delete(k);
  result.sort((a, b) => b.updatedMs - a.updatedMs);
  return result;
}

export function assertSessionFile(file) {
  const resolved = path.resolve(String(file || ''));
  if (!resolved.endsWith('.jsonl') || !isUnder(resolved, path.resolve(paths.sessionsDir))) throw new HttpError(400, 'not a session file');
  return resolved;
}

/** Active branch of a session file as AgentMessage-like records, for read-only viewing. */
export async function readTranscript(file) {
  const f = assertSessionFile(file);
  const entries = parseLines(await fs.readFile(f, 'utf8'));
  const header = entries.find((e) => e.type === 'session') || {};
  const tree = entries.filter((e) => e.type !== 'session' && e.id);
  const byId = new Map(tree.map((e) => [e.id, e]));
  // the leaf is the last appended tree entry that is not a label/session_info side note
  let leaf = null;
  for (let i = tree.length - 1; i >= 0; i--) {
    if (tree[i].type !== 'label') {
      leaf = tree[i];
      break;
    }
  }
  const branch = [];
  const guard = new Set();
  for (let e = leaf; e && !guard.has(e.id); e = e.parentId ? byId.get(e.parentId) : null) {
    guard.add(e.id);
    branch.push(e);
  }
  branch.reverse();
  const messages = [];
  for (const e of branch) {
    if (e.type === 'message' && e.message && e.message.role !== 'system') messages.push({ ...e.message, entryId: e.id });
    else if (e.type === 'compaction') messages.push({ role: 'compactionSummary', summary: e.summary, tokensBefore: e.tokensBefore, entryId: e.id });
    else if (e.type === 'branch_summary') messages.push({ role: 'branchSummary', summary: e.summary, entryId: e.id });
    else if (e.type === 'custom_message' && e.display) messages.push({ role: 'custom', customType: e.customType, content: e.content, entryId: e.id });
    else if (e.type === 'model_change') messages.push({ role: 'notice', text: `Model: ${e.provider}/${e.modelId}`, entryId: e.id });
  }
  const branches = tree.filter((e) => e.type === 'message').length - branch.filter((e) => e.type === 'message').length;
  return { header, messages, offBranchEntries: Math.max(0, branches) };
}

/** Name a session that is not running, the way Pi's /name does: append a session_info entry on the current leaf. */
export async function renameSessionFile(file, name) {
  const f = assertSessionFile(file);
  const clean = String(name ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (!clean) throw new HttpError(400, 'name is empty');
  const text = await fs.readFile(f, 'utf8');
  const entries = parseLines(text);
  const tree = entries.filter((e) => e.type !== 'session' && e.id);
  const leaf = tree.length ? tree[tree.length - 1].id : null;
  const ids = new Set(tree.map((e) => e.id));
  let id;
  do id = crypto.randomBytes(4).toString('hex');
  while (ids.has(id));
  const entry = { type: 'session_info', id, parentId: leaf, timestamp: new Date().toISOString(), name: clean };
  await fs.appendFile(f, (text.endsWith('\n') || !text ? '' : '\n') + JSON.stringify(entry) + '\n', 'utf8');
  cache.delete(f);
  return { name: clean };
}

const trashDir = () => path.join(paths.dataDir, 'trash');

/** What the trash holds: deleted session files can carry keys pasted into prompts, so it can be emptied. */
export async function trashInfo() {
  const names = await fs.readdir(trashDir()).catch((e) => (e.code === 'ENOENT' ? [] : Promise.reject(e)));
  let bytes = 0;
  for (const n of names) bytes += (await fs.stat(path.join(trashDir(), n))).size;
  return { folder: trashDir(), count: names.length, bytes };
}

export async function emptyTrash() {
  const { count } = await trashInfo();
  await fs.rm(trashDir(), { recursive: true, force: true });
  return { deleted: count };
}

export async function deleteSession(file) {
  const f = assertSessionFile(file);
  // move to the data folder's trash instead of deleting outright
  const trash = trashDir();
  await fs.mkdir(trash, { recursive: true });
  const dest = path.join(trash, `${Date.now()}_${path.basename(f)}`);
  await fs.rename(f, dest).catch(async () => {
    await fs.copyFile(f, dest);
    await fs.rm(f);
  });
  cache.delete(f);
  return dest;
}
