import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import { paths, readJson, writeJson, backup, HttpError } from './util.mjs';

const posix = (p) => p.replace(/\\/g, '/');
const cache = new Map(); // SKILL.md path -> { mtimeMs, meta }

function expandHome(p) {
  return p.startsWith('~') ? path.join(paths.home, p.slice(1)) : p;
}

/** Minimal frontmatter reader: key: value, quoted values, and folded/literal blocks. */
export function parseFrontmatter(text) {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const out = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let [, key, val] = kv;
    if (/^[>|][+-]?$/.test(val.trim())) {
      const block = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1] === '')) block.push(lines[++i].trim());
      val = val.trim().startsWith('>') ? block.join(' ').replace(/\s+/g, ' ').trim() : block.join('\n').trim();
    } else {
      val = val.trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function collect(dir, depth, out) {
  if (depth > 6 || !fss.existsSync(dir)) return;
  let entries;
  try {
    entries = fss.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const skillMd = entries.find((e) => e.name === 'SKILL.md');
  if (skillMd) {
    out.push(path.join(dir, 'SKILL.md'));
    return; // a skill folder ends the walk, as in Pi
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) {
      try {
        isDir = fss.statSync(full).isDirectory();
      } catch {
        continue;
      }
    }
    if (isDir) collect(full, depth + 1, out);
  }
}

function globToRegex(glob) {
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

function overridesOf(settings) {
  const list = Array.isArray(settings.skills) ? settings.skills : [];
  return {
    all: list,
    plain: list.filter((p) => !/^[!+-]/.test(p)),
    excludes: list.filter((p) => p.startsWith('!')).map((p) => p.slice(1)),
    forceIn: list.filter((p) => p.startsWith('+')).map((p) => posix(path.resolve(paths.piAgentDir, expandHome(p.slice(1))))),
    forceOut: list.filter((p) => p.startsWith('-')).map((p) => posix(path.resolve(paths.piAgentDir, expandHome(p.slice(1))))),
  };
}

function enabledFor(skillDir, ov) {
  const abs = posix(skillDir);
  const rel = posix(path.relative(paths.piAgentDir, skillDir));
  const cand = [abs, rel, `${abs}/SKILL.md`, `${rel}/SKILL.md`];
  let on = true;
  let why = null;
  for (const g of ov.excludes) {
    const re = globToRegex(posix(g));
    if (cand.some((c) => re.test(c))) {
      on = false;
      why = `!${g}`;
      break;
    }
  }
  const eq = (a, b) => a.toLowerCase() === b.toLowerCase();
  if (ov.forceIn.some((p) => eq(p, abs) || eq(p, `${abs}/SKILL.md`))) {
    on = true;
    why = '+';
  }
  if (ov.forceOut.some((p) => eq(p, abs) || eq(p, `${abs}/SKILL.md`))) {
    on = false;
    why = '-';
  }
  return { on, why };
}

function readMeta(file) {
  let st;
  try {
    st = fss.statSync(file);
  } catch {
    return null;
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.meta;
  let fm = {};
  try {
    const fd = fss.openSync(file, 'r');
    const buf = Buffer.alloc(8192);
    const n = fss.readSync(fd, buf, 0, buf.length, 0);
    fss.closeSync(fd);
    fm = parseFrontmatter(buf.subarray(0, n).toString('utf8'));
  } catch {}
  const meta = {
    name: fm.name || path.basename(path.dirname(file)),
    description: (fm.description || '').slice(0, 1024),
    disableModelInvocation: String(fm['disable-model-invocation'] || '') === 'true',
    valid: !!fm.description,
    linked: (() => {
      try {
        return fss.lstatSync(path.dirname(file)).isSymbolicLink();
      } catch {
        return false;
      }
    })(),
  };
  cache.set(file, { mtimeMs: st.mtimeMs, meta });
  return meta;
}

let listCache = null; // { at, settingsMtime, value }

export async function listSkills() {
  let settingsMtime = 0;
  try {
    settingsMtime = fss.statSync(paths.settingsFile).mtimeMs;
  } catch {}
  if (listCache && listCache.settingsMtime === settingsMtime && Date.now() - listCache.at < 30_000) return listCache.value;
  const value = await scanSkills();
  listCache = { at: Date.now(), settingsMtime, value };
  return value;
}

async function scanSkills() {
  const settings = (await readJson(paths.settingsFile, {})) || {};
  const ov = overridesOf(settings);
  const roots = [
    { id: 'pi', label: 'Pi user skills', dir: paths.piSkillsDir, source: 'auto' },
    { id: 'agents', label: 'Agent Skills (~/.agents/skills)', dir: paths.agentsSkillsDir, source: 'auto' },
    ...ov.plain.map((p) => ({ id: 'setting:' + p, label: p, dir: path.resolve(paths.piAgentDir, expandHome(p)), source: 'settings', entry: p })),
  ];
  const seenNames = new Map();
  const skills = [];
  for (const root of roots) {
    const files = [];
    collect(root.dir, 0, files);
    root.exists = fss.existsSync(root.dir);
    root.count = 0;
    root.enabled = 0;
    for (const f of files) {
      const meta = readMeta(f);
      if (!meta) continue;
      const dir = path.dirname(f);
      const { on, why } = enabledFor(dir, ov);
      const dupOf = seenNames.get(meta.name);
      const loaded = on && meta.valid && !dupOf;
      if (loaded) seenNames.set(meta.name, dir);
      root.count++;
      if (loaded) root.enabled++;
      skills.push({
        name: meta.name,
        description: meta.description,
        dir,
        root: root.id,
        enabled: on,
        loaded,
        why,
        valid: meta.valid,
        duplicateOf: dupOf || null,
        linked: meta.linked,
        manualOnly: meta.disableModelInvocation,
      });
    }
  }
  // what the model sees per loaded skill: name, description and location in the system prompt
  const promptChars = skills.filter((s) => s.loaded && !s.manualOnly).reduce((n, s) => n + s.name.length + s.description.length + s.dir.length + 60, 0);
  return {
    roots,
    patterns: ov.all.filter((p) => p.startsWith('!')),
    claudeSkillsDir: paths.claudeSkillsDir,
    claudeSkillsAdded: ov.plain.some((p) => posix(path.resolve(paths.piAgentDir, expandHome(p))).toLowerCase() === posix(paths.claudeSkillsDir).toLowerCase()),
    total: skills.length,
    loaded: skills.filter((s) => s.loaded).length,
    estPromptTokens: Math.round(promptChars / 4),
    skills,
  };
}

async function mutateSettings(fn) {
  const settings = (await readJson(paths.settingsFile, {})) || {};
  const list = Array.isArray(settings.skills) ? [...settings.skills] : [];
  const bak = await backup(paths.settingsFile, 'settings');
  const next = fn(list) || list;
  // keep settings tidy: unique, stable order
  settings.skills = [...new Set(next)];
  if (!settings.skills.length) delete settings.skills;
  await writeJson(paths.settingsFile, settings);
  listCache = null;
  return { backup: bak };
}

/** Turn skills on/off by folder. Off adds "-<dir>"; on removes it and, if a ! pattern still hides it, adds "+<dir>". */
export async function setSkillsEnabled(dirs, enabled) {
  if (!Array.isArray(dirs) || !dirs.length || dirs.length > 5000) throw new HttpError(400, 'dirs required');
  const { skills } = await listSkills();
  const known = new Map(skills.map((s) => [posix(s.dir).toLowerCase(), s]));
  const targets = dirs.map((d) => {
    const s = known.get(posix(path.resolve(String(d))).toLowerCase());
    if (!s) throw new HttpError(400, `not a discovered skill: ${d}`);
    return s;
  });
  return mutateSettings((list) => {
    for (const s of targets) {
      const abs = posix(s.dir);
      const isAbs = (p, sign) => p.startsWith(sign) && posix(path.resolve(paths.piAgentDir, expandHome(p.slice(1)))).toLowerCase() === abs.toLowerCase();
      for (let i = list.length - 1; i >= 0; i--) if (isAbs(list[i], '-') || isAbs(list[i], '+')) list.splice(i, 1);
      if (!enabled) list.push(`-${abs}`);
      else if (s.why && s.why.startsWith('!')) list.push(`+${abs}`);
    }
    return list;
  });
}

export async function setPattern(pattern, on) {
  const p = String(pattern || '').trim();
  if (!/^![^\s]{1,200}$/.test(p)) throw new HttpError(400, 'a pattern starts with ! (for example !**/*-automation)');
  return mutateSettings((list) => (on ? [...list, p] : list.filter((x) => x !== p)));
}

export async function setRoot(dir, on) {
  const d = String(dir || '').trim();
  if (!d || /^[!+-]/.test(d)) throw new HttpError(400, 'a folder path');
  const abs = path.resolve(paths.piAgentDir, expandHome(d));
  if (on && !fss.existsSync(abs)) throw new HttpError(400, `folder not found: ${abs}`);
  const same = (x) => !/^[!+-]/.test(x) && posix(path.resolve(paths.piAgentDir, expandHome(x))).toLowerCase() === posix(abs).toLowerCase();
  return mutateSettings((list) => (on ? (list.some(same) ? list : [...list, posix(abs)]) : list.filter((x) => !same(x))));
}

export async function readSkill(dir) {
  const { skills } = await listSkills();
  const s = skills.find((x) => posix(x.dir).toLowerCase() === posix(path.resolve(String(dir))).toLowerCase());
  if (!s) throw new HttpError(404, 'skill not found');
  const text = await fs.readFile(path.join(s.dir, 'SKILL.md'), 'utf8');
  const files = (await fs.readdir(s.dir).catch(() => [])).slice(0, 100);
  return { ...s, text: text.slice(0, 200_000), files };
}
