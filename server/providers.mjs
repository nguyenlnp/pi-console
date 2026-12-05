// Providers and credentials, through Pi's own SDK (ModelRuntime from @earendil-works/pi-coding-agent).
// The console never re-implements provider auth: listing, API-key and OAuth sign-in, sign-out and status all go
// through the same code Pi's /login uses, and write the same auth.json. Secrets never reach the browser.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { paths, HttpError, maskCommand } from './util.mjs';
import { keychain, keychainName, matchKeychain } from './keychain.mjs';

const authFile = () => path.join(paths.piAgentDir, 'auth.json');
const modelsFile = () => path.join(paths.piAgentDir, 'models.json');
const ID = /^[A-Za-z0-9._-]{1,80}$/;

/** Where to create a key, for providers whose page is well known. */
export const KEY_PAGES = {
  anthropic: 'https://console.anthropic.com/settings/keys',
  openai: 'https://platform.openai.com/api-keys',
  openrouter: 'https://openrouter.ai/settings/keys',
  google: 'https://aistudio.google.com/apikey',
  groq: 'https://console.groq.com/keys',
  mistral: 'https://console.mistral.ai/api-keys',
  xai: 'https://console.x.ai',
  deepseek: 'https://platform.deepseek.com/api_keys',
  together: 'https://api.together.ai/settings/api-keys',
  fireworks: 'https://fireworks.ai/account/api-keys',
  cerebras: 'https://cloud.cerebras.ai',
  huggingface: 'https://huggingface.co/settings/tokens',
  'vercel-ai-gateway': 'https://vercel.com/docs/ai-gateway',
  nvidia: 'https://build.nvidia.com',
  moonshotai: 'https://platform.moonshot.ai/console/api-keys',
  opencode: 'https://opencode.ai',
  'opencode-go': 'https://opencode.ai',
  zai: 'https://z.ai/manage-apikey/apikey-list',
};

// ---------------------------------------------------------------- SDK

let sdkPromise = null;
export function loadSdk() {
  if (!paths.piCli) return Promise.reject(new HttpError(500, 'Pi CLI not found (set PI_CLI)'));
  if (!sdkPromise) {
    const entry = path.resolve(path.dirname(paths.piCli), '..', 'index.js');
    sdkPromise = import(pathToFileURL(entry).href).catch((e) => {
      sdkPromise = null;
      throw new HttpError(500, `could not load Pi's SDK from ${entry}: ${e.message}`);
    });
  }
  return sdkPromise;
}

/** A fresh runtime reads auth.json, models.json and the environment as they are now. */
export async function createRuntime({ withModelsJson = true } = {}) {
  const sdk = await loadSdk();
  return sdk.ModelRuntime.create({ authPath: authFile(), modelsPath: withModelsJson ? modelsFile() : null });
}

let builtinIds = null;
async function builtins() {
  if (!builtinIds) {
    const sdk = await loadSdk();
    const rt = await sdk.ModelRuntime.create({ authPath: path.join(paths.dataDir, 'empty-auth.json'), modelsPath: null, refreshOnCreate: false });
    builtinIds = new Set(rt.getProviders().map((p) => p.id));
  }
  return builtinIds;
}

/** The environment variables (and files) a provider's API-key auth looks at, by asking it with a recording context. */
const envCache = new Map();
async function probeEnv(provider) {
  if (envCache.has(provider.id)) return envCache.get(provider.id);
  const names = [];
  const files = [];
  const ctx = {
    env: async (n) => {
      if (!names.includes(n)) names.push(n);
      return undefined;
    },
    fileExists: async (f) => {
      files.push(f);
      return false;
    },
  };
  try {
    await provider.auth.apiKey?.resolve({ ctx, credential: undefined, signal: AbortSignal.timeout(3000) });
  } catch {}
  const out = { names, files };
  envCache.set(provider.id, out);
  return out;
}

async function providerEnvNames() {
  const rt = await createRuntime();
  const names = new Set();
  for (const p of rt.getProviders()) for (const n of (await probeEnv(p)).names) names.add(n);
  return names;
}

// ---------------------------------------------------------------- Windows user environment

let userEnvCache = null;
function userEnvNames() {
  if (process.platform !== 'win32') return Promise.resolve(new Set());
  if (userEnvCache && Date.now() - userEnvCache.at < 5000) return Promise.resolve(userEnvCache.names);
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', 'HKCU\\Environment'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      const names = new Set();
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const m = /^\s{4}(\S+)\s{4}REG_/.exec(line);
        if (m) names.add(m[1].toUpperCase());
      }
      userEnvCache = { at: Date.now(), names };
      resolve(names);
    });
  });
}

const ENV_NAME = /^[A-Z][A-Z0-9_]{1,80}$/;

/** Set (or with value null, remove) a variable for the Windows user, and in this server so new Pi sessions see it. */
export async function setUserEnv(name, value) {
  if (!ENV_NAME.test(String(name))) throw new HttpError(400, 'bad variable name');
  // only the variables a provider's key lookup reads: a free choice could set PATH, NODE_OPTIONS and the like
  if (!(await providerEnvNames()).has(name)) throw new HttpError(400, `${name} is not a variable any provider reads`);
  if (process.platform !== 'win32') throw new HttpError(400, `set ${name} in your shell profile instead`);
  if (value !== null && (typeof value !== 'string' || !value.trim() || value.length > 8000)) throw new HttpError(400, 'empty value');
  return new Promise((resolve, reject) => {
    // the value travels through the environment, never through the command line
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::SetEnvironmentVariable($env:PI_CONSOLE_NAME, $(if ($env:PI_CONSOLE_CLEAR) { $null } else { $env:PI_CONSOLE_SECRET }), 'User')"], {
      windowsHide: true,
      env: { ...process.env, PI_CONSOLE_NAME: name, PI_CONSOLE_SECRET: value ?? '', PI_CONSOLE_CLEAR: value === null ? '1' : '' },
    });
    let err = '';
    ps.stderr.on('data', (d) => (err += d));
    ps.on('error', reject);
    ps.on('exit', (code) => {
      if (code !== 0) return reject(new HttpError(500, `could not set ${name}: ${err.trim() || code}`));
      if (value === null) delete process.env[name];
      else process.env[name] = value.trim();
      userEnvCache = null;
      resolve({ name, set: value !== null });
    });
  });
}

// ---------------------------------------------------------------- stored credentials (described, never revealed)

function readAuthRaw() {
  try {
    return JSON.parse(fs.readFileSync(authFile(), 'utf8').replace(/^\uFEFF/, '')) || {};
  } catch {
    return {};
  }
}

function describeStored(cred) {
  if (!cred || typeof cred !== 'object') return null;
  if (cred.type === 'oauth') return { type: 'oauth', expires: typeof cred.expires === 'number' ? cred.expires : null };
  const key = typeof cred.key === 'string' ? cred.key : '';
  const out = { type: 'api_key', envKeys: cred.env && typeof cred.env === 'object' ? Object.keys(cred.env) : [] };
  if (!key) out.keyKind = 'none';
  else if (key.startsWith('!')) {
    const k = matchKeychain(key);
    if (k) {
      out.keyKind = 'keychain';
      out.store = k.store;
      out.target = k.target;
    } else {
      out.keyKind = 'command';
      out.command = maskCommand(key.slice(1));
    }
  } else {
    out.keyKind = 'literal';
    out.hint = key.length > 12 ? `${key.slice(0, 3)}…${key.slice(-4)}` : '••••';
  }
  return out;
}

// ---------------------------------------------------------------- listing

export async function listProviders() {
  const [rt, builtin, userEnv] = await Promise.all([createRuntime(), builtins(), userEnvNames()]);
  const stored = readAuthRaw();
  const out = [];
  for (const p of rt.getProviders()) {
    const status = rt.getProviderAuthStatus(p.id) || { configured: false };
    let check;
    try {
      check = await rt.checkAuth(p.id);
    } catch {
      check = undefined;
    }
    const env = await probeEnv(p);
    let available = 0;
    try {
      available = (await rt.getAvailable(p.id)).length;
    } catch {}
    out.push({
      id: p.id,
      name: p.name,
      builtin: builtin.has(p.id),
      baseUrl: p.baseUrl || null,
      apiKey: p.auth.apiKey ? { name: p.auth.apiKey.name, canEnter: !!p.auth.apiKey.login } : null,
      oauth: p.auth.oauth ? { name: p.auth.oauth.name, label: p.auth.oauth.loginLabel || null, subscription: !!p.auth.oauth.isSubscription } : null,
      env: env.names.map((n) => ({ name: n, inServer: !!process.env[n], inUser: userEnv.has(n.toUpperCase()) })),
      files: env.files,
      configured: !!(status.configured || check),
      source: status.source || null,
      sourceLabel: check?.source || status.label || null,
      authType: check?.type || null,
      stored: describeStored(stored[p.id]),
      models: rt.getModels(p.id).length,
      available,
      keyPage: KEY_PAGES[p.id] || null,
    });
  }
  out.sort((a, b) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name));
  return { providers: out, authFile: authFile(), modelsFile: modelsFile(), platform: process.platform, keychain: keychainName(), error: rt.getError?.() || null };
}

// ---------------------------------------------------------------- sign-in flows (API key or OAuth), driven by the UI

const flows = new Map();
const FLOW_TTL = 15 * 60_000;

function flowView(f) {
  return {
    id: f.id,
    providerId: f.providerId,
    type: f.type,
    status: f.status,
    prompt: f.prompt ? { id: f.prompt.id, type: f.prompt.type, message: f.prompt.message, placeholder: f.prompt.placeholder || null, options: f.prompt.options || null } : null,
    events: f.events,
    error: f.error,
    result: f.result,
  };
}

export async function startFlow({ providerId, type }) {
  if (!ID.test(String(providerId))) throw new HttpError(400, 'bad provider id');
  if (type !== 'api_key' && type !== 'oauth') throw new HttpError(400, 'type is api_key or oauth');
  for (const [id, f] of flows) if (Date.now() - f.created > FLOW_TTL || f.status !== 'running') if (Date.now() - f.updated > 60_000) flows.delete(id);
  const rt = await createRuntime();
  const p = rt.getProvider(providerId);
  if (!p) throw new HttpError(404, 'unknown provider');
  if (type === 'oauth' && !p.auth.oauth) throw new HttpError(400, `${p.name} has no account sign-in`);
  if (type === 'api_key' && !p.auth.apiKey?.login) throw new HttpError(400, `${p.name} takes its credentials from the environment only`);

  const controller = new AbortController();
  const f = { id: crypto.randomUUID(), providerId, type, status: 'running', prompt: null, events: [], error: null, result: null, created: Date.now(), updated: Date.now(), controller, answer: null };
  const touch = () => (f.updated = Date.now());
  const interaction = {
    signal: controller.signal,
    prompt: (pr) =>
      new Promise((resolve, reject) => {
        const id = crypto.randomBytes(4).toString('hex');
        f.prompt = { id, type: pr.type, message: pr.message, placeholder: pr.placeholder, options: pr.options };
        touch();
        const done = (fn) => (v) => {
          if (f.prompt?.id === id) f.prompt = null;
          f.answer = null;
          touch();
          fn(v);
        };
        f.answer = { id, resolve: done(resolve), reject: done(reject) };
        // a prompt raced against a callback (manual code vs browser redirect) is withdrawn when the callback wins
        pr.signal?.addEventListener('abort', () => f.answer?.id === id && f.answer.reject(new Error('withdrawn')), { once: true });
      }),
    notify: (e) => {
      const ev = { ...e };
      delete ev.signal;
      f.events.push(ev);
      if (f.events.length > 30) f.events.shift();
      touch();
    },
  };
  flows.set(f.id, f);
  rt.login(providerId, type, interaction, { agentName: 'Pi Console' }).then(
    async (cred) => {
      f.status = 'done';
      f.result = describeStored(cred);
      touch();
    },
    (e) => {
      f.status = controller.signal.aborted ? 'cancelled' : 'error';
      f.error = String(e?.message || e).slice(0, 500);
      touch();
    },
  );
  setTimeout(() => f.status === 'running' && controller.abort(), FLOW_TTL).unref();
  return flowView(f);
}

export function getFlow(id) {
  const f = flows.get(String(id));
  if (!f) throw new HttpError(404, 'sign-in not found (it may have expired)');
  return flowView(f);
}

/** source: 'paste' (value is the key), 'command' (value is a shell command), 'keychain' (value is the key, kept in the OS secret store) */
export async function answerFlow(id, { promptId, value, source }) {
  const f = flows.get(String(id));
  if (!f) throw new HttpError(404, 'sign-in not found (it may have expired)');
  if (!f.answer || f.answer.id !== promptId) throw new HttpError(409, 'that question is no longer open');
  let v = typeof value === 'string' ? value : '';
  if (v.length > 20000) throw new HttpError(400, 'too long');
  if (f.prompt?.type === 'secret') {
    if (source === 'command') {
      v = v.trim();
      if (!v) throw new HttpError(400, 'empty command');
      if (!v.startsWith('!')) v = `!${v}`;
    } else if (source === 'keychain') {
      if (!v.trim()) throw new HttpError(400, 'empty key');
      const k = keychain();
      if (!k?.available()) throw new HttpError(400, 'no secret store on this computer: paste the key or read it with a command');
      await k.set(`pi-console/${f.providerId}`, v.trim());
      v = k.command(`pi-console/${f.providerId}`);
    } else v = v.trim();
  }
  f.answer.resolve(v);
  return flowView(f);
}

export function cancelFlow(id) {
  const f = flows.get(String(id));
  if (!f) return { cancelled: false };
  f.answer?.reject(new Error('cancelled'));
  f.controller.abort();
  return { cancelled: true };
}

// ---------------------------------------------------------------- sign-out, tests

export async function logout(providerId) {
  if (!ID.test(String(providerId))) throw new HttpError(400, 'bad provider id');
  const stored = describeStored(readAuthRaw()[providerId]);
  const rt = await createRuntime();
  await rt.logout(providerId);
  // only this provider's own entry, in this OS's store: an entry another provider shares, or another machine made, stays
  const k = stored?.keyKind === 'keychain' && keychain();
  if (k && k.store === stored.store && stored.target === `pi-console/${providerId}`) await k.remove(stored.target).catch(() => {});
  return { providerId, removed: !!stored };
}

/** One tiny request with the provider's cheapest available chat model (a fraction of a cent). */
export async function testProvider(providerId, modelId) {
  if (!ID.test(String(providerId))) throw new HttpError(400, 'bad provider id');
  const rt = await createRuntime();
  const models = await rt.getAvailable(providerId);
  if (!models.length) return { ok: false, error: 'no usable credentials, or no chat models for these credentials' };
  const price = (m) => (m.cost ? (m.cost.input || 0) + (m.cost.output || 0) : 1e9);
  const model = (modelId && models.find((m) => m.id === modelId)) || models.slice().sort((a, b) => price(a) - price(b))[0];
  const t0 = Date.now();
  try {
    const r = await rt.completeSimple(model, { messages: [{ role: 'user', content: 'Reply with the single word OK.', timestamp: Date.now() }] }, { maxTokens: 24, signal: AbortSignal.timeout(60_000) });
    const text = (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    return { ok: r.stopReason !== 'error' && r.stopReason !== 'aborted', model: `${providerId}/${model.id}`, ms: Date.now() - t0, reply: text.slice(0, 80), cost: r.usage?.cost?.total || 0, error: r.errorMessage || null };
  } catch (e) {
    return { ok: false, model: `${providerId}/${model.id}`, ms: Date.now() - t0, error: String(e?.message || e).slice(0, 400) };
  }
}

/** Run a key command the way Pi would, and say whether it produced something, without showing the secret. */
export function testCommand(command) {
  let cmd = String(command ?? '').trim();
  if (cmd.startsWith('!')) cmd = cmd.slice(1);
  if (!cmd || cmd.length > 4000) throw new HttpError(400, 'empty command');
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, { shell: true, windowsHide: true, timeout: 20_000 });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
    child.on('exit', (code) => {
      const v = out.trim();
      resolve({
        ok: code === 0 && !!v,
        exitCode: code,
        ms: Date.now() - t0,
        length: v.length,
        preview: v ? `${v.slice(0, 3)}…${v.length > 10 ? v.slice(-2) : ''}` : '',
        multiline: v.includes('\n'),
        error: code === 0 ? (v ? null : 'the command printed nothing') : err.trim().slice(0, 400) || `exit ${code}`,
      });
    });
  });
}
