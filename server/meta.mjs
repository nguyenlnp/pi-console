import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { paths, readJson, writeJson, HttpError } from './util.mjs';

/*
 meta.json
 {
   version: 1,
   groups: [{ id, name, parentId: groupId|null, created }],
   placements: { [sessionId]: { groupId } | { parentSessionId } },
   archived: { [sessionId]: true },
   pinned: { [sessionId]: true },
   folders: [{ path, added }],          // working folders added here, shown even before they hold a session
   keep: { [sessionId]: true },          // unarchived by hand: the auto-archive rule leaves these alone
   autoArchive: { days, maxPrompts, includePlaced } | null
 }
 A session without a placement nests under its Pi parent session (header.parentSession) when there is one,
 otherwise it sits in an automatic folder per working directory.
*/

let queue = Promise.resolve();

function empty() {
  return { version: 1, groups: [], placements: {}, archived: {}, pinned: {}, folders: [], keep: {}, autoArchive: null };
}

export async function getMeta() {
  const m = (await readJson(paths.metaFile, null)) || empty();
  return { ...empty(), ...m };
}

/** Serialize all writes. fn receives the meta object and mutates it. */
export function updateMeta(fn) {
  const run = queue.then(async () => {
    const meta = await getMeta();
    const result = await fn(meta);
    await writeJson(paths.metaFile, meta);
    return result ?? meta;
  });
  queue = run.catch(() => {});
  return run;
}

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const cleanName = (n) => {
  const s = String(n ?? '').trim().replace(/\s+/g, ' ');
  if (!s || s.length > 80) throw new HttpError(400, 'name must be 1-80 characters');
  return s;
};

function groupAncestors(meta, groupId) {
  const out = new Set();
  let g = meta.groups.find((x) => x.id === groupId);
  while (g && !out.has(g.id)) {
    out.add(g.id);
    g = g.parentId ? meta.groups.find((x) => x.id === g.parentId) : null;
  }
  return out;
}

export function createGroup(name, parentId = null) {
  return updateMeta((meta) => {
    if (parentId && !meta.groups.some((g) => g.id === parentId)) throw new HttpError(400, 'parent group not found');
    const g = { id: 'g_' + crypto.randomBytes(5).toString('hex'), name: cleanName(name), parentId: parentId || null, created: new Date().toISOString() };
    meta.groups.push(g);
    return g;
  });
}

export function editGroup(id, { name, parentId }) {
  return updateMeta((meta) => {
    const g = meta.groups.find((x) => x.id === id);
    if (!g) throw new HttpError(404, 'group not found');
    if (name !== undefined) g.name = cleanName(name);
    if (parentId !== undefined) {
      if (parentId && !meta.groups.some((x) => x.id === parentId)) throw new HttpError(400, 'parent group not found');
      if (parentId && groupAncestors(meta, parentId).has(id)) throw new HttpError(400, 'a group cannot go inside itself');
      g.parentId = parentId || null;
    }
    return g;
  });
}

export function deleteGroup(id) {
  return updateMeta((meta) => {
    const g = meta.groups.find((x) => x.id === id);
    if (!g) throw new HttpError(404, 'group not found');
    // children move up one level
    for (const c of meta.groups) if (c.parentId === id) c.parentId = g.parentId;
    for (const [sid, p] of Object.entries(meta.placements)) {
      if (p.groupId === id) {
        if (g.parentId) meta.placements[sid] = { groupId: g.parentId };
        else delete meta.placements[sid];
      }
    }
    meta.groups = meta.groups.filter((x) => x.id !== id);
    return { deleted: id };
  });
}

/** place: { groupId } | { parentSessionId } | null (back to automatic) */
export function placeSession(sessionId, place) {
  if (!ID.test(String(sessionId))) throw new HttpError(400, 'bad session id');
  return updateMeta((meta) => {
    if (!place) {
      delete meta.placements[sessionId];
      return { sessionId, place: null };
    }
    if (place.groupId) {
      if (!meta.groups.some((g) => g.id === place.groupId)) throw new HttpError(400, 'group not found');
      meta.placements[sessionId] = { groupId: place.groupId };
    } else if (place.parentSessionId) {
      if (!ID.test(String(place.parentSessionId))) throw new HttpError(400, 'bad parent id');
      if (place.parentSessionId === sessionId) throw new HttpError(400, 'a session cannot nest under itself');
      // refuse cycles through explicit session placements
      let cur = place.parentSessionId;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        if (cur === sessionId) throw new HttpError(400, 'that would nest a session inside its own child');
        seen.add(cur);
        cur = meta.placements[cur]?.parentSessionId;
      }
      meta.placements[sessionId] = { parentSessionId: place.parentSessionId };
    } else throw new HttpError(400, 'place needs groupId or parentSessionId');
    return { sessionId, place: meta.placements[sessionId] };
  });
}

function applyFlag(meta, kind, sessionId, on) {
  if (on) meta[kind][sessionId] = true;
  else delete meta[kind][sessionId];
  if (kind === 'archived') {
    if (on) delete meta.keep[sessionId];
    else meta.keep[sessionId] = true;
  }
}

export function setFlag(kind, sessionId, on) {
  if (!['archived', 'pinned'].includes(kind)) throw new HttpError(400, 'bad flag');
  if (!ID.test(String(sessionId))) throw new HttpError(400, 'bad session id');
  return updateMeta((meta) => {
    applyFlag(meta, kind, sessionId, on);
    return { sessionId, [kind]: !!on };
  });
}

/** Archive or unarchive (pin/unpin) many sessions in one write. */
export async function setFlagMany(kind, sessionIds, on) {
  if (!['archived', 'pinned'].includes(kind)) throw new HttpError(400, 'bad flag');
  if (!Array.isArray(sessionIds) || sessionIds.length > 20000) throw new HttpError(400, 'sessionIds must be a list');
  const ids = sessionIds.map(String);
  if (ids.some((id) => !ID.test(id))) throw new HttpError(400, 'bad session id');
  return updateMeta((meta) => {
    for (const id of ids) applyFlag(meta, kind, id, on);
    return { count: ids.length, [kind]: !!on };
  });
}

// ---- archiving old, unused sessions

const DAY = 86_400_000;

export function cleanRule(rule) {
  if (!rule) return null;
  const days = Math.round(Number(rule.days));
  if (!Number.isFinite(days) || days < 1 || days > 3650) throw new HttpError(400, 'days must be 1-3650');
  const maxPrompts = rule.maxPrompts === null || rule.maxPrompts === undefined || rule.maxPrompts === '' ? null : Math.round(Number(rule.maxPrompts));
  if (maxPrompts !== null && (!Number.isFinite(maxPrompts) || maxPrompts < 0 || maxPrompts > 1000)) throw new HttpError(400, 'maxPrompts must be 0-1000 or empty');
  return { days, maxPrompts, includePlaced: !!rule.includePlaced };
}

/**
 Sessions a rule would archive. sessions carry updatedMs, userCount, and the live flags of sessionsView.
 Never: pinned, archived already, open here or in a terminal, kept by hand (when auto),
 or (unless includePlaced) sessions filed into a group or nested by hand.
*/
export function cleanupCandidates(sessions, meta, rule, { now = Date.now(), auto = false } = {}) {
  const r = cleanRule(rule);
  if (!r) return [];
  const cutoff = now - r.days * DAY;
  return sessions.filter((s) => {
    if (meta.pinned[s.id] || meta.archived[s.id]) return false;
    if (s.liveId || s.activeElsewhere) return false;
    if (auto && meta.keep?.[s.id]) return false;
    if (!(s.updatedMs < cutoff)) return false;
    if (r.maxPrompts !== null && (s.userCount || 0) > r.maxPrompts) return false;
    if (!r.includePlaced && meta.placements[s.id]) return false;
    return true;
  });
}

export function setAutoArchive(rule) {
  const r = cleanRule(rule);
  return updateMeta((meta) => {
    meta.autoArchive = r;
    return { autoArchive: r };
  });
}

/** Run the saved rule; returns how many sessions it archived. */
export async function runAutoArchive(sessions) {
  const meta = await getMeta();
  if (!meta.autoArchive) return 0;
  const ids = cleanupCandidates(sessions, meta, meta.autoArchive, { auto: true }).map((s) => s.id);
  if (!ids.length) return 0;
  await updateMeta((m) => {
    for (const id of ids) m.archived[id] = true;
  });
  return ids.length;
}

// ---- working folders added by hand

const normPath = (p) => path.resolve(p).toLowerCase();

/** Create (when asked) and list a working folder. dir must be absolute. */
export async function addFolder(dir, { create = false } = {}) {
  const raw = String(dir ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (!raw || !path.isAbsolute(raw) || raw.length > 1000) throw new HttpError(400, 'give a full folder path, e.g. D:\\Projects\\new-app');
  if (/[<>"|?*]/.test(raw.slice(2))) throw new HttpError(400, 'a folder name cannot contain < > " | ? *');
  const full = path.resolve(raw);
  let st = await fs.stat(full).catch(() => null);
  if (st && !st.isDirectory()) throw new HttpError(409, 'that path is a file, not a folder');
  if (!st) {
    if (!create) throw new HttpError(404, 'folder does not exist');
    await fs.mkdir(full, { recursive: true });
  }
  return updateMeta((meta) => {
    if (!meta.folders.some((f) => normPath(f.path) === normPath(full))) meta.folders.push({ path: full, added: new Date().toISOString() });
    return { path: full, created: !st };
  });
}

export function removeFolder(dir) {
  return updateMeta((meta) => {
    const n = normPath(String(dir ?? ''));
    meta.folders = meta.folders.filter((f) => normPath(f.path) !== n);
    return { removed: dir };
  });
}

export function forgetSession(sessionId) {
  return updateMeta((meta) => {
    delete meta.placements[sessionId];
    delete meta.archived[sessionId];
    delete meta.pinned[sessionId];
    delete meta.keep[sessionId];
    for (const [sid, p] of Object.entries(meta.placements)) if (p.parentSessionId === sessionId) delete meta.placements[sid];
  });
}
