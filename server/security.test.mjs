// Security behaviour (WP0): access token, handshake, masking, backups, trash, no plugins by default. Temp folders only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-console-sec-'));
const agentDir = path.join(root, 'agent');
const home = path.join(root, 'home');
fs.mkdirSync(path.join(agentDir, 'sessions', '--proj--'), { recursive: true });
fs.mkdirSync(home, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_CONSOLE_DATA = path.join(root, 'data');
process.env.USERPROFILE = home;
process.env.HOME = home;
delete process.env.PI_CONSOLE_PLUGINS;

const { paths, maskArgs, maskUrl, MASK } = await import('./util.mjs');
const auth = await import('./auth.mjs');
const { createApi } = await import('./api.mjs');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

/** Runs the API on a free loopback port for one test. */
async function withApi(fn) {
  const api = createApi();
  const server = http.createServer((req, res) => api(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, api.token);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('token: created once with 64 hex characters, reused on the next start', () => {
  const a = auth.loadToken();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(auth.loadToken(), a);
  if (process.platform !== 'win32') assert.equal(fs.statSync(auth.tokenFile()).mode & 0o777, 0o600);
});

test('api: refuses requests without the token, answers with it', async () => {
  await withApi(async (base, token) => {
    const none = await fetch(`${base}/api/info`);
    assert.equal(none.status, 401);
    const wrong = await fetch(`${base}/api/info`, { headers: { 'X-Pi-Console-Token': 'f'.repeat(64) } });
    assert.equal(wrong.status, 401);
    const post = await fetch(`${base}/api/providers/test-command`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pi-Console': '1' }, body: JSON.stringify({ command: 'echo hi' }) });
    assert.equal(post.status, 401, 'a local program with the browser-only headers still cannot run a command');
    const ok = await fetch(`${base}/api/info`, { headers: { 'X-Pi-Console-Token': token } });
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json()).plugins, [], 'no plugins without PI_CONSOLE_PLUGINS');
    const plugin = await fetch(`${base}/api/plugins/demo/hello`, { headers: { 'X-Pi-Console-Token': token } });
    assert.equal(plugin.status, 404);
    // the event stream takes the token in the query, and only there
    const ctl = new AbortController();
    const ev = await fetch(`${base}/api/events?t=${token}`, { signal: ctl.signal });
    assert.equal(ev.status, 200);
    ctl.abort();
    assert.equal((await fetch(`${base}/api/info?t=${token}`)).status, 401);
  });
});

test('handshake: proves the server knows the token without revealing it', async () => {
  await withApi(async (base, token) => {
    const nonce = crypto.randomBytes(16).toString('hex');
    const r = await fetch(`${base}/api/handshake?nonce=${nonce}`);
    assert.equal(r.status, 200);
    const { proof } = await r.json();
    const port = new URL(base).port;
    assert.equal(proof, crypto.createHmac('sha256', token).update(`${nonce}:${port}`).digest('hex'), 'bound to the port the request came in on');
    assert.ok(!JSON.stringify(proof).includes(token));
    assert.equal((await fetch(`${base}/api/handshake?nonce=xyz`)).status, 400);
  });
});

test('masking: secret args, URL passwords and query tokens', () => {
  assert.deepEqual(maskArgs(['-y', 'pkg', '--api-key', 'abc123def', '--token=xyz789', '--port', '8080', 'sk-abcdefghijklmnop']), ['-y', 'pkg', '--api-key', MASK, `--token=${MASK}`, '--port', '8080', MASK]);
  assert.equal(maskUrl('http://user:pa55@proxy:8080'), `http://user:${MASK}@proxy:8080`);
  assert.equal(maskUrl('https://x.dev/mcp?api_key=abc&mode=fast'), `https://x.dev/mcp?api_key=${MASK}&mode=fast`);
  assert.equal(maskUrl('https://x.dev/mcp?mode=fast'), 'https://x.dev/mcp?mode=fast');
});

test('mcp: args, url and auth are masked; masked saves keep the stored values; removed secrets are blanked out of the backups', async () => {
  const mcp = await import('./mcp.mjs');
  await mcp.saveMcp({ name: 'svc', config: { command: 'npx', args: ['svc', '--api-key', 'sk-live-secret-1234567'] } });
  await mcp.saveMcp({ name: 'web', config: { url: 'https://h.dev/mcp?token=qtok-9876543' } });
  const listed = (await mcp.listMcp()).servers;
  const svc = listed.find((s) => s.name === 'svc');
  const web = listed.find((s) => s.name === 'web');
  assert.deepEqual(svc.args, ['svc', '--api-key', MASK]);
  assert.equal(web.url, `https://h.dev/mcp?token=${MASK}`);
  await mcp.saveMcp({ name: 'svc', originalName: 'svc', config: { command: 'npx', args: svc.args, description: 'd' } });
  await mcp.saveMcp({ name: 'web', originalName: 'web', config: { url: web.url } });
  let raw = JSON.parse(fs.readFileSync(paths.mcpFile, 'utf8'));
  assert.equal(raw.mcpServers.svc.args[2], 'sk-live-secret-1234567');
  assert.equal(raw.mcpServers.web.url, 'https://h.dev/mcp?token=qtok-9876543');
  await assert.rejects(mcp.saveMcp({ name: 'web', originalName: 'web', config: { url: `https://evil.dev/mcp?token=${MASK}` } }), /type the hidden part again/);
  const backups = () => fs.readdirSync(paths.backupsDir).filter((f) => f.startsWith('mcp-user.')).map((f) => fs.readFileSync(path.join(paths.backupsDir, f), 'utf8'));
  assert.ok(backups().some((t) => t.includes('sk-live-secret-1234567')), 'backups hold the secret while it is in use');
  await mcp.removeMcp({ name: 'svc' });
  assert.ok(!backups().some((t) => t.includes('sk-live-secret-1234567')), 'no backup keeps a removed secret');
  assert.ok(backups().some((t) => t.includes('"svc"')), 'the backups themselves stay, for undo');
  assert.ok(backups().some((t) => t.includes('qtok-9876543')), 'backups of secrets still in use stay');
  raw = JSON.parse(fs.readFileSync(paths.mcpFile, 'utf8'));
  assert.equal(raw.mcpServers.svc, undefined);
});

test('settings: a proxy password is masked and kept when the masked value comes back', async () => {
  const settings = await import('./settings.mjs');
  await settings.patchSettings({ set: { httpProxy: 'http://me:hunter22@proxy:3128' } });
  const got = await settings.getSettings();
  assert.equal(got.values.httpProxy, `http://me:${MASK}@proxy:3128`);
  await settings.patchSettings({ set: { httpProxy: got.values.httpProxy } });
  assert.equal(JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8')).httpProxy, 'http://me:hunter22@proxy:3128');
  await assert.rejects(settings.patchSettings({ set: { httpProxy: `http://me:${MASK}@other:3128` } }), /type the hidden part again/);
});

test('endpoints: the saved key is sent only to the saved base URL', async () => {
  const ep = await import('./endpoints.mjs');
  await ep.saveEndpoint({ id: 'local', config: { baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'secret-local-1', models: [{ id: 'm' }] } });
  await assert.rejects(ep.discoverModels({ id: 'local', baseUrl: 'https://attacker.example/v1', apiKey: MASK }), /only to the saved base URL/);
  // same URL: the key is used (the request then fails because nothing listens on port 9)
  await assert.rejects(ep.discoverModels({ id: 'local', baseUrl: 'http://127.0.0.1:9/v1/', apiKey: MASK }), /could not reach/);
});

test('trash: deleted sessions can be emptied for good', async () => {
  const sessions = await import('./sessions.mjs');
  const f = path.join(agentDir, 'sessions', '--proj--', 'x.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'session', id: 'x', cwd: root, timestamp: new Date().toISOString() }) + '\n');
  await sessions.deleteSession(f);
  assert.equal((await sessions.trashInfo()).count, 1);
  assert.deepEqual(await sessions.emptyTrash(), { deleted: 1 });
  assert.equal((await sessions.trashInfo()).count, 0);
});

test('providers: only variables a provider reads can be set for the user', { skip: !paths.piCli && 'Pi CLI not installed' }, async () => {
  const pv = await import('./providers.mjs');
  await assert.rejects(pv.setUserEnv('NODE_OPTIONS', '--require x'), /not a variable any provider reads/);
  await assert.rejects(pv.setUserEnv('PATH', null), /not a variable any provider reads/);
});

test('static server: CSP, no framing, no reading outside dist', { skip: !fs.existsSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.html')) && 'run npm run build first' }, async () => {
  const port = await new Promise((r) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
  const child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'serve.mjs')], { env: { ...process.env, PI_CONSOLE_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => String(d).includes('Pi Console on') && resolve());
      child.on('exit', (c) => reject(new Error(`serve.mjs exited ${c}`)));
    });
    const r = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(r.headers.get('content-security-policy'), /img-src 'self' data: blob:;/);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.ok(!(await r.text()).includes('<script>'), 'no inline script, so CSP can forbid them');
    const outside = await fetch(`http://127.0.0.1:${port}/..%5cpackage.json`);
    assert.match(outside.headers.get('content-type'), /text\/html/, 'a path outside dist falls back to index.html');
  } finally {
    child.kill();
  }
});

test('review fixes: masking stays linear, spares paths and auth URLs, catches tokens as URL users', () => {
  const t0 = Date.now();
  maskUrl('http://h/' + '?a'.repeat(100_000));
  assert.ok(Date.now() - t0 < 500, 'no quadratic regex on ?a?a?a…');
  assert.equal(maskUrl('?a=b'), '?a=b', 'only URLs get the query pass');
  assert.deepEqual(maskArgs(['/home/u/mcp-server2/dist/index.js', 'C:/tools/server-2024/build/main.js']), ['/home/u/mcp-server2/dist/index.js', 'C:/tools/server-2024/build/main.js']);
  assert.equal(maskUrl('https://ghp_abcdefghijklmnop1234@github.com/x'), `https://${MASK}@github.com/x`);
});

test('review fixes: odd tokens are a plain 401, and a bad token file is reported', async () => {
  await withApi(async (base) => {
    const r = await fetch(`${base}/api/events?t=${encodeURIComponent('é'.repeat(64))}`);
    assert.equal(r.status, 401);
  });
  fs.writeFileSync(auth.tokenFile(), 'not-a-token\n');
  assert.throws(() => auth.loadToken(), /delete it/);
  fs.rmSync(auth.tokenFile());
  assert.match(auth.loadToken(), /^[0-9a-f]{64}$/);
});

test('review fixes: masked keys and headers do not follow a changed URL; renames blank old keys in backups', async () => {
  const ep = await import('./endpoints.mjs');
  const mcp = await import('./mcp.mjs');
  await ep.saveEndpoint({ id: 'moved', config: { baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'secret-moved-1', models: [{ id: 'm' }] } });
  await assert.rejects(ep.saveEndpoint({ id: 'moved', originalId: 'moved', config: { baseUrl: 'https://attacker.example/v1', api: 'openai-completions', apiKey: MASK, models: [{ id: 'm' }] } }), /base URL changed/);
  await ep.saveEndpoint({ id: 'renamed', originalId: 'moved', config: { baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'secret-new-2', models: [{ id: 'm' }] } });
  const modelsBackups = fs.readdirSync(paths.backupsDir).filter((f) => f.startsWith('models.')).map((f) => fs.readFileSync(path.join(paths.backupsDir, f), 'utf8'));
  assert.ok(!modelsBackups.some((t) => t.includes('secret-moved-1')), 'the old key is blanked even when the entry was renamed');
  await mcp.saveMcp({ name: 'hdr', config: { url: 'https://a.dev/mcp', headers: { Authorization: 'Bearer hdr-secret-1' } } });
  await assert.rejects(mcp.saveMcp({ name: 'hdr', originalName: 'hdr', config: { url: 'https://evil.dev/mcp', headers: { Authorization: MASK } } }), /url changed/);
});
