import fs from 'node:fs/promises';
import fss from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const HOME = os.homedir();

/**
 * Where Pi Console keeps its own files (token, groups, backups, logs, trash): PI_CONSOLE_DATA, else the per-user
 * application data folder of the OS. The desktop shell (src-tauri/src/main.rs, data_dir_from) follows the same rule.
 * Only absolute paths: the shell and the server it starts run in different folders, so a relative one would name two
 * different places (and could name a folder another user can write to).
 */
export function defaultDataDir({ platform = process.platform, env = process.env, home = HOME } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const absolute = (v) => (v && p.isAbsolute(v) ? v : null);
  if (env.PI_CONSOLE_DATA) {
    if (!p.isAbsolute(env.PI_CONSOLE_DATA)) throw new Error(`PI_CONSOLE_DATA must be an absolute path, not "${env.PI_CONSOLE_DATA}"`);
    return env.PI_CONSOLE_DATA;
  }
  const osDir = platform === 'win32' ? absolute(env.LOCALAPPDATA) : platform === 'darwin' ? null : absolute(env.XDG_DATA_HOME);
  if (osDir) return p.join(osDir, 'pi-console');
  if (!absolute(home)) throw new Error('No home folder was found. Set PI_CONSOLE_DATA to the folder Pi Console should keep its data in.');
  if (platform === 'win32') return p.join(home, 'AppData', 'Local', 'pi-console');
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', 'pi-console');
  return p.join(home, '.local', 'share', 'pi-console');
}

/** The loopback port of the server, the dev server, the access link and the desktop shell: PI_CONSOLE_PORT or 5186. */
export function consolePort(value = process.env.PI_CONSOLE_PORT) {
  if (value === undefined || value === '') return 5186;
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!(n >= 1 && n <= 65535)) throw new Error(`PI_CONSOLE_PORT must be a port number (1-65535), not "${value}"`);
  return n;
}

/** The plugin folders named in PI_CONSOLE_PLUGINS; a relative one is refused, as with PI_CONSOLE_DATA. */
export function pluginDirs(value = process.env.PI_CONSOLE_PLUGINS) {
  if (!value) return [];
  return value
    .split(path.delimiter)
    .filter(Boolean)
    .map((d) => {
      if (!path.isAbsolute(d)) throw new Error(`PI_CONSOLE_PLUGINS: "${d}" must be an absolute path`);
      return d;
    });
}

function findPiCli() {
  if (process.env.PI_CLI && fss.existsSync(process.env.PI_CLI)) return process.env.PI_CLI;
  const rel = path.join('@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
  if (process.env.APPDATA) {
    const p = path.join(process.env.APPDATA, 'npm', 'node_modules', rel);
    if (fss.existsSync(p)) return p;
  }
  try {
    const root = process.platform === 'win32'
      ? execFileSync('cmd.exe', ['/d', '/c', 'npm root -g'], { encoding: 'utf8', timeout: 15000, windowsHide: true }).trim()
      : execFileSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 15000 }).trim();
    const p = path.join(root, rel);
    if (fss.existsSync(p)) return p;
  } catch {}
  return null;
}

const piAgentDir = process.env.PI_CODING_AGENT_DIR || path.join(HOME, '.pi', 'agent');
const piCli = findPiCli();

export const paths = {
  home: HOME,
  piAgentDir,
  piCli,
  piDocs: piCli ? path.resolve(path.dirname(piCli), '..', '..', 'docs') : null,
  sessionsDir: process.env.PI_CODING_AGENT_SESSION_DIR || path.join(piAgentDir, 'sessions'),
  settingsFile: path.join(piAgentDir, 'settings.json'),
  mcpFile: path.join(piAgentDir, 'mcp.json'),
  piSkillsDir: path.join(piAgentDir, 'skills'),
  agentsSkillsDir: path.join(HOME, '.agents', 'skills'),
  claudeSkillsDir: path.join(HOME, '.claude', 'skills'),
  claudeJson: path.join(HOME, '.claude.json'),
  dataDir: defaultDataDir(),
  get metaFile() { return path.join(this.dataDir, 'meta.json'); },
  get backupsDir() { return path.join(this.dataDir, 'backups'); },
  get logsDir() { return path.join(this.dataDir, 'logs'); },
};

export async function readJson(file, fallback = null) {
  try {
    const text = await fs.readFile(file, 'utf8');
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

/** Atomic write: temp file in the same folder, then rename. */
export async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.pi-console-${process.pid}-${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, file);
}

/** Copy a config file into the backups folder before changing it. Returns the backup path or null. */
export async function backup(file, label) {
  try {
    await fs.access(file);
  } catch {
    return null;
  }
  await fs.mkdir(paths.backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(paths.backupsDir, `${label}.${stamp}${path.extname(file)}`);
  await fs.copyFile(file, dest);
  // keep the 30 newest per label
  const all = (await fs.readdir(paths.backupsDir)).filter((f) => f.startsWith(`${label}.`)).sort();
  for (const old of all.slice(0, Math.max(0, all.length - 30))) await fs.rm(path.join(paths.backupsDir, old), { force: true });
  return dest;
}

/** Names of env vars / headers that look secret. Values never leave the server. */
export function maskRecord(rec) {
  if (!rec || typeof rec !== 'object') return undefined;
  const out = {};
  for (const [k, v] of Object.entries(rec)) {
    const s = String(v ?? '');
    // references like ${VAR} or !command are not secrets themselves; literal values are masked
    out[k] = /^\$\{[A-Za-z0-9_]+\}$/.test(s) || s.startsWith('!') ? s : s ? '••••' : '';
  }
  return out;
}

export const MASK = '••••';

// ---- masking secrets that sit inside ordinary-looking values (args, URLs, commands, nested auth objects)
const SECRET_NAME = /(api[_-]?key|apikey|token|secret|passw|pwd|credential|auth|signature|^sig$|^key$)/i;
const KEY_SHAPE = /^(sk-|sk_|rk_|pk_live_|ghp_|gho_|ghu_|ghs_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA|AIza|hf_|r8_|ya29\.)[\w.~+/=-]{8,}$/;
const LONG_RANDOM = /^(?=[\w.~+/=-]*\d)(?=[\w.~+/=-]*[A-Za-z])[\w.~+/=-]{32,}$/;
// file paths are long and mixed too, so a value that looks like a path is not taken for a key
const looksLikePath = (s) => /^(\.{0,2}\/|~\/|[A-Za-z]:[\\/])/.test(s) || /\/[^/]*\.[A-Za-z0-9]{1,5}$/.test(s);
const looksLikeKey = (s) => KEY_SHAPE.test(s) || (LONG_RANDOM.test(s) && !looksLikePath(s));
const secretFlag = (s) => /^--?[\w-]+$/.test(s) && SECRET_NAME.test(s.replace(/^-+/, ''));

/** Args with the value after a secret flag (--api-key X), --flag=value forms and key-shaped words masked. */
export function maskArgs(args) {
  if (!Array.isArray(args)) return [];
  return args.map((raw, i) => {
    const a = String(raw);
    if (i > 0 && secretFlag(String(args[i - 1])) && !a.startsWith('-')) return MASK;
    const eq = /^(--?[\w-]+)=(.+)$/.exec(a);
    if (eq && SECRET_NAME.test(eq[1].replace(/^-+/, ''))) return `${eq[1]}=${MASK}`;
    return looksLikeKey(a) ? MASK : a;
  });
}

/** A URL with its password and secret-looking query values masked; other text is kept as written. */
export function maskUrl(u) {
  if (typeof u !== 'string' || !/^[a-z][\w+.-]*:\/\//i.test(u)) return u;
  return u
    .replace(/^([a-z][\w+.-]*:\/\/[^/:@\s]*):[^@/\s]+@/i, `$1:${MASK}@`)
    .replace(/^([a-z][\w+.-]*:\/\/)([^/:@\s]+)@/i, (m, scheme, user) => (looksLikeKey(user) ? `${scheme}${MASK}@` : m))
    .replace(/([?&])([^=&#?]+)=([^&#]*)/g, (m, sep, k, v) => (v && (SECRET_NAME.test(k) || looksLikeKey(decodeURIComponentSafe(v))) ? `${sep}${k}=${MASK}` : m));
}
function decodeURIComponentSafe(v) {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

export const maskCommand = (cmd) => (typeof cmd === 'string' ? maskArgs(cmd.split(' ')).join(' ') : cmd);

/** Strings under secret-sounding keys, or shaped like keys, become the mask; anything else is copied. */
export function maskDeep(v, key = '') {
  if (typeof v === 'string') {
    if (/^https?:\/\//i.test(v)) return maskUrl(v); // authorizationUrl, tokenUrl: addresses, not secrets
    return v && (SECRET_NAME.test(key) || looksLikeKey(v)) ? MASK : v;
  }
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, key));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskDeep(x, k)]));
  return v;
}

/** Literal secrets in a config document: env and header values, secret-named fields, key-shaped strings, URL passwords. */
export function secretsIn(v, key = '', inMap = false, out = new Set()) {
  if (typeof v === 'string') {
    if (v.length >= 8 && !v.startsWith('!') && !/^\$\{?\w+\}?$/.test(v) && (inMap || SECRET_NAME.test(key) || looksLikeKey(v) || maskUrl(v) !== v)) out.add(v);
  } else if (Array.isArray(v)) v.forEach((x) => secretsIn(x, key, inMap, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) secretsIn(x, k, k === 'env' || k === 'headers', out);
  return out;
}

/** After a change removed secrets from a config file, blank them out of its backups (the rest of each backup stays
 * for undo). Returns how many backups changed. */
export async function forgetRemovedSecrets(label, before, after) {
  const kept = secretsIn(after);
  const gone = [...secretsIn(before)].filter((s) => !kept.has(s)).map((s) => JSON.stringify(s).slice(1, -1));
  if (!gone.length) return 0;
  let n = 0;
  for (const f of await fs.readdir(paths.backupsDir).catch(() => [])) {
    if (!f.startsWith(`${label}.`)) continue;
    const full = path.join(paths.backupsDir, f);
    const text = await fs.readFile(full, 'utf8');
    const redacted = gone.reduce((t, s) => t.split(s).join(MASK), text);
    if (redacted !== text) {
      await fs.writeFile(full, redacted, 'utf8');
      n++;
    }
  }
  return n;
}

/** A value from the UI that still carries the mask must equal the masked stored value; then the stored one is kept. */
export function unmaskValue(incoming, stored, mask, what) {
  if (typeof incoming !== 'string' || !incoming.includes(MASK)) return incoming;
  if (typeof stored === 'string' && mask(stored) === incoming) return stored;
  throw new HttpError(400, `${what}: type the hidden part again (it was changed around the masked value)`);
}

/** Args from the UI: masked entries take the stored value at the same position. */
export function unmaskArgs(incoming, stored) {
  const masked = maskArgs(stored);
  return incoming.map((a, i) => {
    const s = String(a);
    if (!s.includes(MASK)) return s;
    if (Array.isArray(stored) && masked[i] === s) return String(stored[i]);
    throw new HttpError(400, `argument ${i + 1}: type the hidden value again`);
  });
}

export function isUnder(child, parent) {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Fingerprint of the server code on disk (the core's and each plugin's top-level .mjs files): when it changes, a running server is out of date and should restart. */
const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export function codeStamp() {
  const h = crypto.createHash('sha1');
  for (const dir of [SERVER_DIR, ...pluginDirs()]) {
    if (!fss.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue; // loadPlugins reports a bad entry
    for (const f of fss.readdirSync(dir).filter((x) => x.endsWith('.mjs') && !x.endsWith('.test.mjs')).sort()) {
      const st = fss.statSync(path.join(dir, f));
      h.update(`${dir}/${f}:${st.size}:${Math.round(st.mtimeMs)}|`);
    }
  }
  return h.digest('hex').slice(0, 12);
}
export const startStamp = codeStamp();
export const startedAt = new Date().toISOString();
