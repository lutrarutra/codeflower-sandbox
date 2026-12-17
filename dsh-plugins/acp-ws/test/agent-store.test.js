import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentStore } from '../src/agent-store.js';

const timing = { pollMs: 10, answerMs: 500, installMs: 5000 };

async function setup(t, { spool = false, installer = false, readOnly = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'store');
  await mkdir(store);
  const manifestPath = join(root, 'agents.json');
  await writeFile(
    manifestPath,
    JSON.stringify({
      platform: 'linux-arm64',
      store,
      agents: { codex: { name: 'Codex', version: '1.2.3' }, copilot: { name: 'Copilot', version: '9.0.0' } }
    })
  );
  let installerPath;
  if (installer) {
    // A codeflower-agents that reports progress and writes the folder.
    installerPath = join(root, 'codeflower-agents');
    await writeFile(
      installerPath,
      `#!${process.execPath}
const { mkdirSync, writeFileSync } = require('node:fs');
const id = process.argv[3];
if (id === 'copilot') { console.log('error copilot the download failed'); process.exit(1); }
console.log('progress ' + id + ' 5 10');
mkdirSync(${JSON.stringify(store)} + '/' + id + '/1.2.3-linux-arm64', { recursive: true });
writeFileSync(${JSON.stringify(store)} + '/' + id + '/1.2.3-linux-arm64/VERSION', '1.2.3\\n');
console.log('done ' + id + ' 1.2.3-linux-arm64');
`
    );
    await chmod(installerPath, 0o755);
  }
  if (readOnly) await chmod(store, 0o555);
  t.after(() => chmod(store, 0o755).catch(() => {}));
  const spoolPath = spool ? join(root, 'spool') : undefined;
  const previous = process.env.CODEFLOWER_AGENT_STORE;
  delete process.env.CODEFLOWER_AGENT_STORE;
  t.after(() => {
    if (previous !== undefined) process.env.CODEFLOWER_AGENT_STORE = previous;
  });
  const agentStore = createAgentStore({ manifestPath, spool: spoolPath, installer: installerPath ?? join(root, 'none'), timing });
  return { agentStore, store, spool: spoolPath, root };
}

const installedVersion = (store, id, version) => {
  const folder = join(store, id, `${version}-linux-arm64`);
  return mkdir(folder, { recursive: true }).then(() => writeFile(join(folder, 'VERSION'), `${version}\n`));
};

test('an agent the image pins is missing until its version is in the store', async (t) => {
  const { agentStore, store } = await setup(t);
  assert.match(agentStore.missing('codex', 'Codex'), /Codex is not installed in this sandbox: press Install, or run `codeflower agents install codex`/);
  assert.equal(agentStore.missing('other', 'Other'), undefined, "an agent the image does not pin is not the store's");

  // Another version, or a folder still being installed, is not it.
  await installedVersion(store, 'codex', '1.0.0');
  await mkdir(join(store, 'codex', '1.2.3-linux-arm64'), { recursive: true });
  assert.ok(agentStore.missing('codex'));

  await writeFile(join(store, 'codex', '1.2.3-linux-arm64', 'VERSION'), '1.2.3\n');
  assert.equal(agentStore.missing('codex'), undefined);
  assert.deepEqual(await agentStore.describe('codex'), {});
});

test('without a manifest (development), nothing is missing', async () => {
  const agentStore = createAgentStore({ manifestPath: '/nonexistent/agents.json', spool: undefined });
  assert.equal(agentStore.missing('claude'), undefined);
  assert.equal(agentStore.installable('claude'), false);
});

test('the app installs an agent the sandbox asks for, with progress', async (t) => {
  const { agentStore, store, spool } = await setup(t, { spool: true });
  assert.deepEqual(await agentStore.describe('codex'), {
    install: { available: true, version: '1.2.3', state: 'none' }
  });

  // The app: answers the request with progress, installs, then says done.
  let request;
  const app = (async () => {
    for (;;) {
      const names = await readdir(join(spool, 'requests')).catch(() => []);
      const name = names.find((entry) => entry.endsWith('.json'));
      if (name) {
        request = JSON.parse(await readFile(join(spool, 'requests', name), 'utf8'));
        await rm(join(spool, 'requests', name));
        await mkdir(join(spool, 'status'), { recursive: true });
        await writeFile(join(spool, 'status', 'codex.json'), JSON.stringify({ state: 'installing', received: 50, total: 100 }));
        await new Promise((resolve) => setTimeout(resolve, 50));
        await installedVersion(store, 'codex', '1.2.3');
        await writeFile(join(spool, 'status', 'codex.json'), JSON.stringify({ state: 'done' }));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })();

  const changes = [];
  const first = agentStore.install('codex', (id, state) => changes.push({ id, ...state }));
  const joined = agentStore.install('codex');
  assert.equal(joined, first, 'a second install joins the first');
  await first;
  await app;
  assert.deepEqual(request, { agent: 'codex', version: '1.2.3' });
  assert.ok(changes.some((change) => change.state === 'installing' && change.received === 50 && change.total === 100));
  assert.deepEqual(changes.at(-1), { id: 'codex', state: 'done' });
  assert.equal(agentStore.missing('codex'), undefined);
});

test("the app's error reaches the windows, and an app that never answers is reported", async (t) => {
  const { agentStore, spool } = await setup(t, { spool: true });
  await mkdir(join(spool, 'status'), { recursive: true });
  const failing = agentStore.install('copilot');
  // The status file is cleared at the request; the app's answer comes after.
  await new Promise((resolve) => setTimeout(resolve, 30));
  await writeFile(join(spool, 'status', 'copilot.json'), JSON.stringify({ state: 'error', message: 'no internet here' }));
  await assert.rejects(failing, /no internet here/);
  assert.deepEqual((await agentStore.describe('copilot')).install, {
    available: true,
    version: '9.0.0',
    state: 'error',
    message: 'no internet here'
  });

  await assert.rejects(agentStore.install('codex'), /did not answer/);
  assert.ok(!(await readdir(join(spool, 'requests'))).includes('codex.json'), 'the unanswered request is taken back');
});

test('without the app, a sandbox whose store is writable installs with codeflower-agents', async (t) => {
  const { agentStore } = await setup(t, { installer: true });
  const changes = [];
  await agentStore.install('codex', (id, state) => changes.push(state));
  assert.deepEqual(changes, [
    { state: 'installing', received: 0, total: 0 },
    { state: 'installing', received: 5, total: 10 },
    { state: 'done' }
  ]);
  assert.equal(agentStore.missing('codex'), undefined);
  await assert.rejects(agentStore.install('copilot'), /the download failed/);
});

test('a sandbox with neither the app nor a writable store says how to install', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root writes anywhere');
  const { agentStore } = await setup(t, { installer: true, readOnly: true });
  assert.equal((await agentStore.describe('codex')).install.available, false);
  await assert.rejects(agentStore.install('codex'), /cannot install Codex: run `codeflower agents install codex`/);
});
