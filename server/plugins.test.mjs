// Plugins from PI_CONSOLE_PLUGINS: loading, failures, and that their routes sit behind the core's checks. Temp folders only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-console-plugins-'));
const home = path.join(root, 'home');
fs.mkdirSync(path.join(root, 'agent', 'sessions'), { recursive: true });
fs.mkdirSync(home, { recursive: true });
process.env.PI_CODING_AGENT_DIR = path.join(root, 'agent');
process.env.PI_CONSOLE_DATA = path.join(root, 'data');
process.env.USERPROFILE = home;
process.env.HOME = home;

const plugin = (name, source) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (source !== null) fs.writeFileSync(path.join(dir, 'server.mjs'), source);
  return dir;
};
const good = plugin('good', `
export default async ({ HttpError }) => ({
  id: 'demo',
  name: 'Demo',
  async handle({ method, path, body }) {
    if (method === 'GET' && path === '/hello') return { hello: 'world' };
    if (method === 'POST' && path === '/echo') return { got: await body() };
    if (path === '/teapot') throw new HttpError(418, 'short and stout');
    return undefined;
  },
});`);
const broken = plugin('broken', `export default async () => { throw new Error('needs SOMETHING set'); };`);
const empty = plugin('empty', null);
const twin = plugin('twin', `export default async () => ({ id: 'demo' });`);
const ctx = plugin('ctx', `export default async () => ({ id: 'ctx', sessionContext: (key) => ({ cwd: 'relative/' + key }) });`);
const hang = plugin('hang', `export default () => new Promise(() => {});`);
const fileEntry = path.join(good, 'server.mjs'); // a file listed by mistake must not stop the server
process.env.PI_CONSOLE_PLUGINS = [good, broken, empty, twin, ctx, fileEntry].join(path.delimiter);

const { pluginDirs } = await import('./util.mjs');
const { createApi } = await import('./api.mjs');
const { loadPlugins } = await import('./plugins.mjs');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

async function withApi(fn) {
  const api = createApi();
  const server = http.createServer((req, res) => api(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`, api.token);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('PI_CONSOLE_PLUGINS: absolute folders only', () => {
  assert.deepEqual(pluginDirs(''), []);
  assert.throws(() => pluginDirs('plugins'), /must be an absolute path/);
});

test('a plugin that fails is reported, and the console runs without it', async () => {
  await withApi(async (base, token) => {
    const info = await (await fetch(`${base}/api/info`, { headers: { 'X-Pi-Console-Token': token } })).json();
    assert.deepEqual(info.plugins, [{ id: 'demo', name: 'Demo' }, { id: 'ctx', name: 'ctx' }]);
    const errors = Object.fromEntries(info.pluginErrors.map((e) => [path.basename(e.dir), e.error]));
    assert.match(errors.broken, /needs SOMETHING set/);
    assert.match(errors.empty, /no server\.mjs/);
    assert.match(errors.twin, /already loaded/);
    assert.match(errors['server.mjs'], /no server\.mjs/);
  });
});

test('plugin routes need the token and the write header, like every core route', async () => {
  await withApi(async (base, token) => {
    const auth = { 'X-Pi-Console-Token': token };
    assert.equal((await fetch(`${base}/api/plugins/demo/hello`)).status, 401);
    assert.deepEqual(await (await fetch(`${base}/api/plugins/demo/hello`, { headers: auth })).json(), { hello: 'world' });
    const noHeader = await fetch(`${base}/api/plugins/demo/echo`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{"a":1}' });
    assert.equal(noHeader.status, 403);
    const echo = await fetch(`${base}/api/plugins/demo/echo`, { method: 'POST', headers: { ...auth, 'X-Pi-Console': '1', 'Content-Type': 'application/json' }, body: '{"a":1}' });
    assert.deepEqual(await echo.json(), { got: { a: 1 } });
    assert.equal((await fetch(`${base}/api/plugins/demo/nothing`, { headers: auth })).status, 404);
    assert.equal((await fetch(`${base}/api/plugins/broken/hello`, { headers: auth })).status, 404);
    assert.equal((await fetch(`${base}/api/plugins/demo/teapot`, { headers: auth })).status, 418);
  });
});

test('a session can only take context from a loaded plugin that offers it', async () => {
  await withApi(async (base, token) => {
    const r = await fetch(`${base}/api/live/create`, {
      method: 'POST',
      headers: { 'X-Pi-Console-Token': token, 'X-Pi-Console': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ plugin: 'demo', contextKey: 'x', cwd: root }),
    });
    assert.equal(r.status, 404);
    assert.match((await r.json()).error, /no plugin "demo" that starts sessions/);
  });
});

test('a plugin that never finishes loading is given up on, so it cannot hold the API', async () => {
  const { loaded, errors } = await loadPlugins([hang, good], { timeoutMs: 100 });
  assert.deepEqual(loaded.map((p) => p.id), ['demo']);
  assert.match(errors[0].error, /did not finish loading/);
});

test("a plugin's session context is used, and checked like the caller's own", async () => {
  await withApi(async (base, token) => {
    const r = await fetch(`${base}/api/live/create`, {
      method: 'POST',
      headers: { 'X-Pi-Console-Token': token, 'X-Pi-Console': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ plugin: 'ctx', contextKey: 'x' }),
    });
    assert.equal(r.status, 400, 'the relative cwd from the plugin is refused');
    assert.match((await r.json()).error, /cwd must be an absolute folder/);
  });
});
