import path from 'node:path';
import { execFile } from 'node:child_process';
import { paths, readJson, writeJson, backup, forgetRemovedSecrets, maskRecord, MASK, maskArgs, maskUrl, maskDeep, unmaskArgs, unmaskValue, HttpError } from './util.mjs';

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const EXPOSURES = new Set(['codemode', 'deferred', 'direct', 'hidden', 'codemode-deferred']);
const KNOWN = new Set(['type', 'command', 'args', 'env', 'cwd', 'url', 'headers', 'oauth', 'auth', 'timeout', 'protocol', 'enabled', 'exposure', 'toolExposure', 'description']);

function fileFor(scope, cwd) {
  if (scope === 'user') return paths.mcpFile;
  if (scope === 'project') {
    if (!cwd || !path.isAbsolute(cwd)) throw new HttpError(400, 'project scope needs an absolute folder');
    return path.join(cwd, '.pi', 'mcp.json');
  }
  throw new HttpError(400, 'scope must be user or project');
}

function view(name, cfg, scope, file) {
  const kind = cfg.command ? 'stdio' : cfg.url ? 'http' : 'override';
  return {
    name,
    scope,
    file,
    kind,
    enabled: cfg.enabled !== false,
    exposure: cfg.exposure || 'codemode',
    description: cfg.description || '',
    command: cfg.command || null,
    args: maskArgs(cfg.args),
    cwd: cfg.cwd || null,
    url: cfg.url ? maskUrl(cfg.url) : null,
    type: cfg.type || null,
    timeout: cfg.timeout ?? null,
    protocol: cfg.protocol || null,
    env: maskRecord(cfg.env),
    headers: maskRecord(cfg.headers),
    oauth: cfg.oauth ? maskDeep(cfg.oauth) : null,
    auth: cfg.auth ? maskDeep(cfg.auth) : null,
    toolExposure: cfg.toolExposure || null,
    unknownFields: Object.keys(cfg).filter((k) => !KNOWN.has(k)),
  };
}

export async function listMcp(cwd) {
  const out = [];
  const user = (await readJson(paths.mcpFile, {})) || {};
  for (const [n, c] of Object.entries(user.mcpServers || {})) out.push(view(n, c || {}, 'user', paths.mcpFile));
  let project = null;
  if (cwd) {
    const f = fileFor('project', cwd);
    project = (await readJson(f, null)) || null;
    for (const [n, c] of Object.entries(project?.mcpServers || {})) out.push(view(n, c || {}, 'project', f));
  }
  return { userFile: paths.mcpFile, projectFile: cwd ? fileFor('project', cwd) : null, servers: out, autoEnableCodemode: user.autoEnableCodemode };
}

/** Restore masked secrets from the stored entry so the UI never needs to see them. */
function unmask(incoming, stored) {
  if (!incoming) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(k)) throw new HttpError(400, `bad key name: ${k}`);
    out[k] = v === MASK ? stored?.[k] : String(v);
    if (out[k] === undefined) throw new HttpError(400, `${k}: enter a value (the stored one was not found)`);
  }
  return Object.keys(out).length ? out : undefined;
}

function clean(input, stored = {}) {
  const c = {};
  if (input.command) {
    c.command = String(input.command).trim();
    if (!c.command) throw new HttpError(400, 'command is empty');
    c.args = unmaskArgs((Array.isArray(input.args) ? input.args : []).map(String), stored.args);
    const env = unmask(input.env, stored.env);
    if (env) c.env = env;
    if (input.cwd) c.cwd = String(input.cwd);
  } else if (input.url) {
    const u = unmaskValue(String(input.url).trim(), stored.url, maskUrl, 'url');
    if (!/^https?:\/\//i.test(u)) throw new HttpError(400, 'url must start with http:// or https://');
    if (/\/sse\/?$/i.test(u)) throw new HttpError(400, 'SSE endpoints are not supported by Pi; most servers also serve streamable HTTP at /mcp');
    c.url = u;
    if (u !== stored.url && Object.values(input.headers || {}).includes(MASK)) throw new HttpError(400, 'the url changed: type the secret headers again');
    const headers = unmask(input.headers, stored.headers);
    if (headers) c.headers = headers;
    if (stored.oauth) c.oauth = stored.oauth;
    if (stored.auth) c.auth = stored.auth;
  } else if (input.kind !== 'override') {
    throw new HttpError(400, 'a server needs a command or a url');
  }
  if (input.type && !['stdio', 'http', 'streamable-http'].includes(input.type)) throw new HttpError(400, 'type must be stdio, http or streamable-http');
  if (input.type) c.type = input.type;
  if (input.exposure && input.exposure !== 'codemode') {
    if (!EXPOSURES.has(input.exposure)) throw new HttpError(400, 'bad exposure');
    c.exposure = input.exposure;
  }
  if (input.enabled === false) c.enabled = false;
  if (input.description) c.description = String(input.description).slice(0, 500);
  if (input.timeout) c.timeout = Math.max(1, Math.min(3600, Number(input.timeout) || 60));
  if (input.protocol) c.protocol = String(input.protocol);
  if (stored.toolExposure && input.toolExposure === undefined) c.toolExposure = stored.toolExposure;
  else if (input.toolExposure) c.toolExposure = input.toolExposure;
  // keep fields this UI does not edit
  for (const [k, v] of Object.entries(stored)) if (!KNOWN.has(k)) c[k] = v;
  return c;
}

async function mutate(scope, cwd, fn) {
  const file = fileFor(scope, cwd);
  const doc = (await readJson(file, null)) || { $schema: 'https://pi.dev/schemas/mcp.schema.json', mcpServers: {} };
  doc.mcpServers ||= {};
  const label = scope === 'user' ? 'mcp-user' : 'mcp-project';
  const before = structuredClone(doc);
  const bak = await backup(file, label);
  const result = await fn(doc.mcpServers, doc);
  await writeJson(file, doc);
  await forgetRemovedSecrets(label, before, doc);
  return { ...result, backup: bak };
}

export async function saveMcp({ scope = 'user', cwd, name, originalName, config }) {
  if (!NAME.test(String(name))) throw new HttpError(400, 'name: letters, digits, _ and - only');
  return mutate(scope, cwd, (servers) => {
    const prev = servers[originalName || name] || {};
    if (originalName && originalName !== name) {
      if (servers[name]) throw new HttpError(409, `${name} already exists`);
      delete servers[originalName];
    }
    servers[name] = clean(config || {}, prev);
    return { name };
  });
}

export async function patchMcp({ scope = 'user', cwd, name, enabled, exposure }) {
  return mutate(scope, cwd, (servers) => {
    const s = servers[name];
    if (!s) throw new HttpError(404, 'server not found');
    if (enabled !== undefined) {
      if (enabled) delete s.enabled;
      else s.enabled = false;
    }
    if (exposure !== undefined) {
      if (!EXPOSURES.has(exposure)) throw new HttpError(400, 'bad exposure');
      if (exposure === 'codemode') delete s.exposure;
      else s.exposure = exposure;
    }
    return { name };
  });
}

export async function removeMcp({ scope = 'user', cwd, name }) {
  return mutate(scope, cwd, (servers) => {
    if (!servers[name]) throw new HttpError(404, 'server not found');
    delete servers[name];
    return { name };
  });
}

/** Servers configured for Claude Code (user scope) that could be copied into Pi. */
export async function claudeCandidates() {
  const j = (await readJson(paths.claudeJson, {})) || {};
  const pi = (await readJson(paths.mcpFile, {})) || {};
  const have = new Set(Object.keys(pi.mcpServers || {}).map((n) => n.replace(/-/g, '_').toLowerCase()));
  return Object.entries(j.mcpServers || {}).map(([name, c]) => {
    const t = c.type || (c.command ? 'stdio' : c.url ? 'http' : '?');
    return {
      name,
      type: t,
      command: c.command || null,
      args: maskArgs(c.args),
      url: c.url ? maskUrl(c.url) : null,
      env: maskRecord(c.env),
      headers: maskRecord(c.headers),
      supported: t !== 'sse',
      alreadyInPi: have.has(name.replace(/-/g, '_').toLowerCase()),
    };
  });
}

export async function importFromClaude(names) {
  const j = (await readJson(paths.claudeJson, {})) || {};
  const src = j.mcpServers || {};
  const done = [];
  const skipped = [];
  await mutate('user', null, (servers) => {
    for (const n of names) {
      const c = src[n];
      if (!c) {
        skipped.push({ name: n, why: 'not in ~/.claude.json' });
        continue;
      }
      const safeName = n.replace(/[^A-Za-z0-9_-]/g, '_');
      if (servers[safeName]) {
        skipped.push({ name: n, why: 'already in Pi' });
        continue;
      }
      if (c.type === 'sse') {
        skipped.push({ name: n, why: 'SSE transport is not supported by Pi' });
        continue;
      }
      const entry = {};
      if (c.command) Object.assign(entry, { command: c.command, args: c.args || [] }, c.env && Object.keys(c.env).length ? { env: c.env } : {}, c.cwd ? { cwd: c.cwd } : {});
      else if (c.url) Object.assign(entry, { url: c.url }, c.headers && Object.keys(c.headers).length ? { headers: c.headers } : {});
      else {
        skipped.push({ name: n, why: 'no command or url' });
        continue;
      }
      servers[safeName] = entry;
      done.push(safeName);
    }
    return {};
  });
  return { imported: done, skipped };
}

/** `pi mcp list`: connects to every enabled server and prints status. Slow (it starts each server). */
export function mcpStatus(cwd) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [paths.piCli, 'mcp', 'list'],
      { cwd: cwd || paths.home, timeout: 120_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } },
      (err, stdout, stderr) => {
        const text = (stdout || '') + (stderr ? `\n${stderr}` : '');
        resolve({ ok: !err, exitCode: err?.code ?? 0, text: text.replace(/\x1b\[[0-9;]*m/g, '').trim(), at: new Date().toISOString() });
      },
    );
  });
}
