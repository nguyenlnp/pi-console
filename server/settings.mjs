// Pi's settings.json (user or project), edited key by key. The form is built from Pi's own JSON schema,
// so new settings show up when Pi adds them. Each write keeps a backup.
import fs from 'node:fs';
import path from 'node:path';
import { paths, readJson, writeJson, backup, HttpError, maskUrl, unmaskValue, forgetRemovedSecrets } from './util.mjs';

/** Pi keeps these for itself; the console does not show them as settings. */
const INTERNAL = new Set(['$schema', 'lastChangelogVersion', 'extensionChangelogVersions', 'trackingId', 'deviceId']);
/** Edited on their own pages. */
const ELSEWHERE = { skills: 'Skills' };
/** Pi reads these only from the user (agent-directory) settings. */
export const GLOBAL_ONLY = ['defaultProjectTrust', 'httpProxy', 'selfUpdateCommand', 'cacheWarming'];

let schemaCache = null;
export function settingsSchema() {
  if (schemaCache) return schemaCache;
  if (!paths.piCli) return null;
  const f = path.resolve(path.dirname(paths.piCli), '..', '..', 'schemas', 'settings.schema.json');
  try {
    schemaCache = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    schemaCache = null;
  }
  return schemaCache;
}

function fileFor(scope, cwd) {
  if (scope === 'project') {
    if (!cwd || !path.isAbsolute(String(cwd))) throw new HttpError(400, 'project scope needs a full project folder');
    if (!fs.existsSync(cwd)) throw new HttpError(404, 'project folder not found');
    return path.join(String(cwd), '.pi', 'settings.json');
  }
  return paths.settingsFile;
}

export async function getSettings({ scope = 'user', cwd = null } = {}) {
  const file = fileFor(scope, cwd);
  const values = (await readJson(file, null)) || {};
  const schema = settingsSchema();
  const known = schema?.properties || {};
  const unknown = Object.keys(values).filter((k) => !INTERNAL.has(k) && !(k in known));
  const deprecated = Object.keys(values).filter((k) => known[k]?.deprecated);
  return { scope, file, exists: fs.existsSync(file), values: maskSettingUrls(values), schema, unknown, deprecated, internal: [...INTERNAL], elsewhere: ELSEWHERE, globalOnly: GLOBAL_ONLY };
}

const KEY = /^[A-Za-z$][A-Za-z0-9_]*$/;

/** Passwords in URL values (an httpProxy with user:password@) stay on the server. */
function maskSettingUrls(v) {
  if (typeof v === 'string') return maskUrl(v);
  if (Array.isArray(v)) return v.map(maskSettingUrls);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskSettingUrls(x)]));
  return v;
}
function restoreSettingUrls(v, stored, what) {
  if (typeof v === 'string') return unmaskValue(v, stored, maskUrl, what);
  if (Array.isArray(v)) return v.map((x, i) => restoreSettingUrls(x, Array.isArray(stored) ? stored[i] : undefined, what));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, restoreSettingUrls(x, stored?.[k], `${what}.${k}`)]));
  return v;
}

/**
 set: { "compaction.enabled": false, "defaultModel": "x" }  (dotted paths into objects)
 unset: ["retry.maxRetries"]
 rename: { from, to } moves an unknown legacy key (e.g. "models" -> "enabledModels")
*/
export async function patchSettings({ scope = 'user', cwd = null, set = {}, unset = [], rename = null }) {
  const file = fileFor(scope, cwd);
  if (scope === 'project') for (const k of Object.keys(set)) if (GLOBAL_ONLY.includes(k.split('.')[0])) throw new HttpError(400, `${k} is read only from your user settings`);
  const data = (await readJson(file, null)) || {};
  const before = structuredClone(data);
  const walk = (obj, parts, create) => {
    let cur = obj;
    for (const p of parts.slice(0, -1)) {
      if (!KEY.test(p)) throw new HttpError(400, `bad key ${p}`);
      if (cur[p] === undefined || cur[p] === null || typeof cur[p] !== 'object' || Array.isArray(cur[p])) {
        if (!create) return null;
        cur[p] = {};
      }
      cur = cur[p];
    }
    return cur;
  };
  for (const [k, v] of Object.entries(set || {})) {
    const parts = String(k).split('.');
    if (!parts.every((p) => KEY.test(p)) || INTERNAL.has(parts[0])) throw new HttpError(400, `cannot set ${k}`);
    const parent = walk(data, parts, true);
    parent[parts.at(-1)] = restoreSettingUrls(v, parent[parts.at(-1)], k);
  }
  for (const k of unset || []) {
    const parts = String(k).split('.');
    // chain[i] is the object at parts[0..i-1]; chain[0] is the file itself
    const chain = [data];
    for (const p of parts.slice(0, -1)) {
      const next = chain.at(-1)?.[p];
      chain.push(next && typeof next === 'object' && !Array.isArray(next) ? next : null);
    }
    const parent = chain[parts.length - 1];
    if (!parent) continue;
    delete parent[parts.at(-1)];
    // drop objects the removal left empty
    for (let i = parts.length - 1; i > 0; i--) {
      if (chain[i] && !Object.keys(chain[i]).length) delete chain[i - 1][parts[i - 1]];
      else break;
    }
  }
  if (rename?.from && rename?.to) {
    if (!KEY.test(rename.from) || !KEY.test(rename.to)) throw new HttpError(400, 'bad key');
    if (rename.from in data) {
      if (data[rename.to] === undefined) data[rename.to] = data[rename.from];
      delete data[rename.from];
    }
  }
  if (!data.$schema && scope === 'user') data.$schema = 'https://pi.dev/schemas/settings.schema.json';
  const label = scope === 'user' ? 'settings-user' : 'settings-project';
  await backup(file, label);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await writeJson(file, data);
  await forgetRemovedSecrets(label, before, data);
  return getSettings({ scope, cwd });
}
