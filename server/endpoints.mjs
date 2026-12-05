// Custom providers and endpoints in Pi's models.json (Ollama, LM Studio, vLLM, proxies, gateways).
// Literal API keys and header values stay on the server: the UI sees "••••" and saving "••••" keeps them.
import { paths, readJson, writeJson, backup, HttpError, MASK, forgetRemovedSecrets } from './util.mjs';
import path from 'node:path';

const file = () => path.join(paths.piAgentDir, 'models.json');
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export const APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai', 'mistral-conversations', 'azure-openai-responses', 'bedrock-converse-stream'];

const isRef = (v) => typeof v === 'string' && (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(v) || v.startsWith('!'));
const mask = (v) => (typeof v !== 'string' || !v ? v : isRef(v) ? v : MASK);

function maskProvider(p) {
  const out = { ...p };
  if ('apiKey' in out) out.apiKey = mask(out.apiKey);
  if (out.headers) out.headers = Object.fromEntries(Object.entries(out.headers).map(([k, v]) => [k, mask(v)]));
  if (Array.isArray(out.models)) out.models = out.models.map((m) => (m?.headers ? { ...m, headers: Object.fromEntries(Object.entries(m.headers).map(([k, v]) => [k, mask(v)])) } : m));
  return out;
}

export async function listEndpoints() {
  const raw = (await readJson(file(), null)) || {};
  const providers = raw.providers && typeof raw.providers === 'object' ? raw.providers : {};
  return { file: file(), apis: APIS, providers: Object.entries(providers).map(([id, p]) => ({ id, config: maskProvider(p || {}) })) };
}

function clean(config, previous) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new HttpError(400, 'config must be an object');
  const c = structuredClone(config);
  for (const k of Object.keys(c)) if (c[k] === '' || c[k] === null) delete c[k];
  if (c.baseUrl !== undefined) {
    if (typeof c.baseUrl !== 'string' || !/^https?:\/\/\S+$/.test(c.baseUrl)) throw new HttpError(400, 'baseUrl must be an http(s) URL');
  }
  if (c.api !== undefined && (typeof c.api !== 'string' || !c.api.trim())) throw new HttpError(400, 'api must be a string');
  // keep stored secrets the UI only saw masked, but only for the base URL they were stored with
  const sameUrl = String(c.baseUrl || '').replace(/\/+$/, '') === String(previous?.baseUrl || '').replace(/\/+$/, '');
  const hasMask = c.apiKey === MASK || Object.values(c.headers && typeof c.headers === 'object' ? c.headers : {}).includes(MASK);
  if (hasMask && !sameUrl) throw new HttpError(400, 'the base URL changed: type the key and secret headers again');
  if (c.apiKey === MASK) c.apiKey = previous?.apiKey;
  if (c.headers) {
    if (typeof c.headers !== 'object') throw new HttpError(400, 'headers must map names to values');
    for (const [k, v] of Object.entries(c.headers)) {
      if (v === MASK) c.headers[k] = previous?.headers?.[k];
      if (typeof c.headers[k] !== 'string') delete c.headers[k];
    }
    if (!Object.keys(c.headers).length) delete c.headers;
  }
  if (c.models !== undefined) {
    if (!Array.isArray(c.models)) throw new HttpError(400, 'models must be a list');
    const prevById = new Map((previous?.models || []).map((m) => [m?.id, m]));
    c.models = c.models.map((m) => {
      if (!m || typeof m.id !== 'string' || !m.id.trim()) throw new HttpError(400, 'every model needs an id');
      const mm = { ...m, id: m.id.trim() };
      if (mm.headers) for (const [k, v] of Object.entries(mm.headers)) if (v === MASK) mm.headers[k] = prevById.get(mm.id)?.headers?.[k];
      for (const n of ['contextWindow', 'maxTokens']) if (mm[n] !== undefined && !(Number.isFinite(mm[n]) && mm[n] > 0)) delete mm[n];
      return mm;
    });
    if (!c.models.length) delete c.models;
  }
  return c;
}

/** Add or replace one provider entry. A new (non built-in) provider needs baseUrl and api. */
export async function saveEndpoint({ id, originalId, config, builtin }) {
  if (!ID.test(String(id))) throw new HttpError(400, 'id: letters, digits, . _ - (up to 80)');
  const raw = (await readJson(file(), null)) || {};
  raw.providers ||= {};
  const prev = raw.providers[originalId || id];
  const c = clean(config, prev);
  if (!builtin && (!c.baseUrl || !(c.api || c.models?.every((m) => m.api)))) throw new HttpError(400, 'a new provider needs a base URL and an API type');
  const before = structuredClone(raw);
  if (originalId && originalId !== id) {
    if (raw.providers[id]) throw new HttpError(409, `${id} exists already`);
    delete raw.providers[originalId];
  }
  raw.providers[id] = c;
  if (!raw.$schema) raw.$schema = 'https://pi.dev/schemas/models.schema.json';
  await backup(file(), 'models');
  await writeJson(file(), raw);
  await forgetRemovedSecrets('models', before, raw);
  return { id };
}

export async function removeEndpoint(id) {
  const raw = (await readJson(file(), null)) || {};
  if (!raw.providers?.[id]) throw new HttpError(404, 'not found');
  const before = structuredClone(raw);
  delete raw.providers[id];
  await backup(file(), 'models');
  await writeJson(file(), raw);
  await forgetRemovedSecrets('models', before, raw);
  return { removed: id };
}

/** List model ids from an OpenAI-compatible /models endpoint (Ollama, LM Studio, vLLM, llama.cpp, LiteLLM...). */
export async function discoverModels({ baseUrl, apiKey, id }) {
  if (typeof baseUrl !== 'string' || !/^https?:\/\/\S+$/.test(baseUrl)) throw new HttpError(400, 'baseUrl must be an http(s) URL');
  let key = apiKey;
  if (key === MASK) {
    // the stored key goes only to the base URL it is stored with
    const stored = id ? ((await readJson(file(), null)) || {}).providers?.[id] : null;
    const same = (a, b) => String(a || '').replace(/\/+$/, '') === String(b || '').replace(/\/+$/, '');
    if (!stored || !same(stored.baseUrl, baseUrl)) throw new HttpError(400, 'the saved key is sent only to the saved base URL; save the new URL first or type the key');
    key = stored.apiKey;
  }
  if (typeof key === 'string' && /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.test(key)) key = process.env[key.replace(/^\$\{?|\}$/g, '')];
  if (typeof key === 'string' && key.startsWith('!')) key = undefined; // not run here
  const url = baseUrl.replace(/\/+$/, '') + '/models';
  let res;
  try {
    res = await fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new HttpError(502, `could not reach ${url}: ${e.cause?.code || e.message}`);
  }
  if (!res.ok) throw new HttpError(502, `${url} answered ${res.status}`);
  const body = await res.json().catch(() => null);
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : Array.isArray(body) ? body : [];
  const ids = list.map((m) => (typeof m === 'string' ? m : m?.id || m?.name || m?.model)).filter((x) => typeof x === 'string');
  return { url, models: [...new Set(ids)].slice(0, 500) };
}
