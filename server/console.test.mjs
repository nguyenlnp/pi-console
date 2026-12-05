// node --test server/  — everything runs in temp folders; the real ~/.pi is never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-console-test-'));
const agentDir = path.join(root, 'agent');
const home = path.join(root, 'home');
fs.mkdirSync(path.join(agentDir, 'sessions', '--proj--'), { recursive: true });
fs.mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_CONSOLE_DATA = path.join(root, 'data');
process.env.USERPROFILE = home;
process.env.HOME = home;

const { paths } = await import('./util.mjs');
const meta = await import('./meta.mjs');
const mcp = await import('./mcp.mjs');
const skills = await import('./skills.mjs');
const sessions = await import('./sessions.mjs');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('paths point at the temp agent dir', () => {
  assert.equal(paths.piAgentDir, agentDir);
  assert.equal(paths.mcpFile, path.join(agentDir, 'mcp.json'));
});

test('groups nest, refuse cycles, and hand children up on delete', async () => {
  const a = await meta.createGroup('A');
  const b = await meta.createGroup('B', a.id);
  await assert.rejects(meta.editGroup(a.id, { parentId: b.id }), /inside itself/);
  await meta.placeSession('s1', { groupId: b.id });
  await meta.deleteGroup(b.id);
  const m = await meta.getMeta();
  assert.deepEqual(m.placements.s1, { groupId: a.id });
  assert.equal(m.groups.length, 1);
});

test('session nesting refuses self and cycles', async () => {
  await assert.rejects(meta.placeSession('x', { parentSessionId: 'x' }), /itself/);
  await meta.placeSession('child', { parentSessionId: 'parent' });
  await assert.rejects(meta.placeSession('parent', { parentSessionId: 'child' }), /own child/);
  await meta.placeSession('child', null);
  assert.equal((await meta.getMeta()).placements.child, undefined);
});

test('mcp: secrets stay server-side and masked values keep the stored secret', async () => {
  await mcp.saveMcp({ name: 'docs', config: { command: 'npx', args: ['-y', 'x'], env: { TOKEN: 'super-secret', REF: '${MY_VAR}' } } });
  const listed = await mcp.listMcp();
  assert.equal(listed.servers[0].env.TOKEN, '••••');
  assert.equal(listed.servers[0].env.REF, '${MY_VAR}');
  await mcp.saveMcp({ name: 'docs', originalName: 'docs', config: { command: 'npx', args: ['-y', 'x'], env: { TOKEN: '••••', REF: '${MY_VAR}' }, exposure: 'direct' } });
  const raw = JSON.parse(fs.readFileSync(paths.mcpFile, 'utf8'));
  assert.equal(raw.mcpServers.docs.env.TOKEN, 'super-secret');
  assert.equal(raw.mcpServers.docs.exposure, 'direct');
  await mcp.patchMcp({ name: 'docs', enabled: false });
  assert.equal(JSON.parse(fs.readFileSync(paths.mcpFile, 'utf8')).mcpServers.docs.enabled, false);
  await assert.rejects(mcp.saveMcp({ name: 'bad name!', config: { command: 'x' } }), /letters/);
  await assert.rejects(mcp.saveMcp({ name: 'sse', config: { url: 'https://x.dev/sse' } }), /SSE/);
  await mcp.removeMcp({ name: 'docs' });
  assert.deepEqual(JSON.parse(fs.readFileSync(paths.mcpFile, 'utf8')).mcpServers, {});
  assert.ok(fs.readdirSync(paths.backupsDir).some((f) => f.startsWith('mcp-user.')));
});

test('skills: frontmatter, -path switch-off, and !pattern with + override', async () => {
  const mk = (name, desc) => {
    const d = path.join(home, '.agents', 'skills', name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'SKILL.md'), `---\nname: ${name}\ndescription: >\n  ${desc}\n  over two lines\n---\n# ${name}\n`);
    return d;
  };
  const keep = mk('pdf-tools', 'Read PDFs.');
  const auto = mk('slack-automation', 'Automate Slack.');
  const nd = path.join(home, '.agents', 'skills', 'no-desc');
  fs.mkdirSync(nd, { recursive: true });
  fs.writeFileSync(path.join(nd, 'SKILL.md'), '---\nname: no-desc\n---\n# no description\n');
  let s = await skills.listSkills();
  assert.equal(s.total, 3);
  assert.equal(s.skills.find((k) => k.name === 'pdf-tools').description, 'Read PDFs. over two lines');
  assert.equal(s.loaded, 2, 'a skill without a description is not loaded');

  await skills.setSkillsEnabled([keep], false);
  let settings = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8'));
  assert.ok(settings.skills.some((p) => p.startsWith('-') && p.endsWith('pdf-tools')));
  s = await skills.listSkills();
  assert.equal(s.skills.find((k) => k.name === 'pdf-tools').enabled, false);

  await skills.setSkillsEnabled([keep], true);
  await skills.setPattern('!**/*-automation', true);
  s = await skills.listSkills();
  assert.equal(s.skills.find((k) => k.name === 'slack-automation').enabled, false);
  await skills.setSkillsEnabled([auto], true); // a pattern hides it, so this must add +path
  settings = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8'));
  assert.ok(settings.skills.some((p) => p.startsWith('+') && p.endsWith('slack-automation')));
  s = await skills.listSkills();
  assert.equal(s.skills.find((k) => k.name === 'slack-automation').enabled, true);
});

test('sessions: summary, transcript on the active branch, rename like /name', async () => {
  const file = path.join(agentDir, 'sessions', '--proj--', '2026-01-01T00-00-00-000Z_abc.jsonl');
  const lines = [
    { type: 'session', version: 3, id: 'abc', timestamp: '2026-01-01T00:00:00.000Z', cwd: root },
    { type: 'message', id: 'a1', parentId: null, timestamp: 't', message: { role: 'user', content: 'first question' } },
    { type: 'message', id: 'a2', parentId: 'a1', timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }], provider: 'p', model: 'm', usage: { totalTokens: 10, cost: { total: 0.5 } } } },
    { type: 'message', id: 'b2', parentId: 'a1', timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'new answer' }], provider: 'p', model: 'm2', usage: { totalTokens: 5, cost: { total: 0.25 } } } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const [s] = await sessions.scanSessions();
  assert.equal(s.id, 'abc');
  assert.equal(s.title, 'first question');
  assert.equal(s.cost, 0.75);
  assert.equal(s.model, 'p/m2');
  const t = await sessions.readTranscript(file);
  assert.deepEqual(t.messages.map((m) => m.content?.[0]?.text ?? m.content), ['first question', 'new answer']);
  assert.equal(t.offBranchEntries, 1);
  await sessions.renameSessionFile(file, '  Renamed   session ');
  const last = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').pop());
  assert.equal(last.type, 'session_info');
  assert.equal(last.parentId, 'b2');
  assert.equal(last.name, 'Renamed session');
  const [s2] = await sessions.scanSessions();
  assert.equal(s2.title, 'Renamed session');
  assert.throws(() => sessions.assertSessionFile(path.join(root, 'elsewhere.jsonl')), /not a session file/);
});

test('archive: bulk flags, cleanup rule, and hand-unarchived sessions stay out of the auto rule', async () => {
  const now = Date.parse('2026-06-01T00:00:00Z');
  const day = 86_400_000;
  const mk = (id, ageDays, userCount, extra = {}) => ({ id, updatedMs: now - ageDays * day, userCount, liveId: null, activeElsewhere: false, ...extra });
  const list = [mk('old-empty', 40, 0), mk('old-busy', 40, 9), mk('new-empty', 2, 0), mk('old-live', 40, 0, { liveId: 'x' }), mk('old-pinned', 40, 0), mk('old-grouped', 40, 0)];
  const g = await meta.createGroup('Keep');
  await meta.placeSession('old-grouped', { groupId: g.id });
  await meta.setFlag('pinned', 'old-pinned', true);
  let m = await meta.getMeta();
  const ids = (rule, opts) => meta.cleanupCandidates(list, m, rule, { now, ...opts }).map((s) => s.id).sort();
  assert.deepEqual(ids({ days: 30, maxPrompts: 0 }), ['old-empty']);
  assert.deepEqual(ids({ days: 30, maxPrompts: null }), ['old-busy', 'old-empty']);
  assert.deepEqual(ids({ days: 30, maxPrompts: null, includePlaced: true }), ['old-busy', 'old-empty', 'old-grouped']);
  assert.throws(() => meta.cleanRule({ days: 0 }), /days/);

  await meta.setFlagMany('archived', ['old-empty', 'old-busy'], true);
  await meta.setFlagMany('archived', ['old-busy'], false); // by hand: keep it
  m = await meta.getMeta();
  assert.equal(m.archived['old-empty'], true);
  assert.equal(m.keep['old-busy'], true);
  assert.deepEqual(ids({ days: 30, maxPrompts: null }, { auto: true }), []);
  await assert.rejects(meta.setFlagMany('archived', ['bad id!'], true), /bad session id/);
});

test('folders: create on disk, list once, remove from the list only', async () => {
  const dir = path.join(root, 'work', 'new-app');
  await assert.rejects(meta.addFolder(dir), /does not exist/);
  await assert.rejects(meta.addFolder('relative/path', { create: true }), /full folder path/);
  const r = await meta.addFolder(dir, { create: true });
  assert.equal(r.created, true);
  assert.ok(fs.statSync(dir).isDirectory());
  await meta.addFolder(dir);
  assert.equal((await meta.getMeta()).folders.filter((f) => f.path.toLowerCase() === dir.toLowerCase()).length, 1);
  await meta.removeFolder(dir);
  assert.equal((await meta.getMeta()).folders.length, 0);
  assert.ok(fs.existsSync(dir), 'removing from the list never deletes the folder');
});

test('sessions: cost by local day and model', async () => {
  const file = path.join(agentDir, 'sessions', '--proj--', '2026-02-01T00-00-00-000Z_cost.jsonl');
  const at = (iso) => Date.parse(iso);
  const lines = [
    { type: 'session', version: 3, id: 'cost', timestamp: '2026-02-01T10:00:00.000Z', cwd: root },
    { type: 'message', id: 'c1', parentId: null, timestamp: '2026-02-01T10:00:01.000Z', message: { role: 'user', content: 'hi' } },
    { type: 'message', id: 'c2', parentId: 'c1', timestamp: '2026-02-01T10:00:02.000Z', message: { role: 'assistant', content: [], provider: 'p', model: 'a', timestamp: at('2026-02-01T10:00:02Z'), usage: { totalTokens: 10, cost: { total: 0.1 } } } },
    { type: 'message', id: 'c3', parentId: 'c2', timestamp: '2026-02-05T10:00:02.000Z', message: { role: 'assistant', content: [], provider: 'p', model: 'b', timestamp: at('2026-02-05T10:00:02Z'), usage: { totalTokens: 20, cost: { total: 0.2 } } } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const s = (await sessions.scanSessions()).find((x) => x.id === 'cost');
  const local = (iso) => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  assert.deepEqual(s.days[local('2026-02-01T10:00:02Z')], { 'p/a': [0.1, 10] });
  assert.deepEqual(s.days[local('2026-02-05T10:00:02Z')], { 'p/b': [0.2, 20] });
});

test('settings: set nested keys, unset prunes empty objects, rename a legacy key', async () => {
  const settings = await import('./settings.mjs');
  fs.writeFileSync(paths.settingsFile, JSON.stringify({ models: ['a/b'], skills: ['x'] }));
  await settings.patchSettings({ set: { 'compaction.enabled': false, 'retry.provider.maxRetries': 2 } });
  let raw = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8'));
  assert.equal(raw.compaction.enabled, false);
  assert.equal(raw.retry.provider.maxRetries, 2);
  await settings.patchSettings({ unset: ['retry.provider.maxRetries'] });
  raw = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8'));
  assert.equal(raw.retry, undefined, 'empty parents are removed');
  const got = await settings.patchSettings({ rename: { from: 'models', to: 'enabledModels' } });
  assert.deepEqual(got.values.enabledModels, ['a/b']);
  assert.equal(got.values.models, undefined);
  assert.deepEqual(got.values.skills, ['x'], 'untouched keys stay');
  await assert.rejects(settings.patchSettings({ set: { lastChangelogVersion: '1' } }), /cannot set/);
  await assert.rejects(settings.patchSettings({ scope: 'project', cwd: root, set: { httpProxy: 'http://x' } }), /user settings/);
  fs.rmSync(paths.settingsFile);
});

test('endpoints: literal keys masked, masked saves keep them, refs shown', async () => {
  const ep = await import('./endpoints.mjs');
  await ep.saveEndpoint({ id: 'ollama', config: { baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', apiKey: 'secret-1', headers: { 'X-A': 'h-secret', 'X-B': '$MY_VAR' }, models: [{ id: 'm1' }] } });
  let l = await ep.listEndpoints();
  assert.equal(l.providers[0].config.apiKey, '••••');
  assert.equal(l.providers[0].config.headers['X-A'], '••••');
  assert.equal(l.providers[0].config.headers['X-B'], '$MY_VAR');
  await ep.saveEndpoint({ id: 'ollama', originalId: 'ollama', config: { ...l.providers[0].config, name: 'Ollama' } });
  const raw = JSON.parse(fs.readFileSync(path.join(agentDir, 'models.json'), 'utf8'));
  assert.equal(raw.providers.ollama.apiKey, 'secret-1');
  assert.equal(raw.providers.ollama.headers['X-A'], 'h-secret');
  await assert.rejects(ep.saveEndpoint({ id: 'bad', config: { baseUrl: 'ftp://x', api: 'openai-completions' } }), /http/);
  await assert.rejects(ep.saveEndpoint({ id: 'new', config: { name: 'x' } }), /base URL/);
  await ep.removeEndpoint('ollama');
  assert.deepEqual((await ep.listEndpoints()).providers, []);
});

test('providers: an API key through Pi login lands in auth.json, is described without the secret, and logs out', { skip: !paths.piCli && 'Pi CLI not installed' }, async () => {
  const pv = await import('./providers.mjs');
  const flow = await pv.startFlow({ providerId: 'groq', type: 'api_key' });
  let f = flow;
  for (let i = 0; i < 50 && !f.prompt; i++) {
    await new Promise((r) => setTimeout(r, 50));
    f = pv.getFlow(flow.id);
  }
  assert.equal(f.prompt.type, 'secret');
  await pv.answerFlow(flow.id, { promptId: f.prompt.id, value: 'gsk_test_0123456789abcd', source: 'paste' });
  for (let i = 0; i < 50 && f.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 50));
    f = pv.getFlow(flow.id);
  }
  assert.equal(f.status, 'done');
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, 'auth.json'), 'utf8')).groq.key, 'gsk_test_0123456789abcd');
  const list = await pv.listProviders();
  const groq = list.providers.find((p) => p.id === 'groq');
  assert.equal(groq.configured, true);
  assert.equal(groq.stored.keyKind, 'literal');
  assert.ok(!JSON.stringify(list).includes('gsk_test_0123456789abcd'), 'the key never leaves the server');
  assert.ok(groq.env.some((e) => e.name === 'GROQ_API_KEY'));
  await pv.logout('groq');
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, 'auth.json'), 'utf8')).groq, undefined);
  const cmd = await pv.testCommand(process.platform === 'win32' ? 'echo sk-from-command' : "printf 'sk-from-command'");
  assert.equal(cmd.ok, true);
  assert.equal(cmd.length, 15);
  assert.ok(!JSON.stringify(cmd).includes('sk-from-command'));
});
