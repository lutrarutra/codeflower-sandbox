import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadRegistry } from '../src/agents.js';
import { parseList, piPlugins, piSource } from '../src/agents/pi/plugins.js';

// A pi that installs as `pi install` does, into PI_CODING_AGENT_DIR, and lists
// what its settings name; it logs each run's arguments and environment.
const FAKE_PI = `
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const dir = process.env.PI_CODING_AGENT_DIR;
const [command, source] = process.argv.slice(2);
appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify({ args: process.argv.slice(2), dir, env: process.env }) + '\\n');
const settingsFile = join(dir, 'settings.json');
let settings = {};
try { settings = JSON.parse(readFileSync(settingsFile, 'utf8')); } catch {}
const folderOf = (source) => {
  if (source.startsWith('npm:')) return join(dir, 'npm', 'node_modules', source.slice(4, source.lastIndexOf('@')));
  if (source.startsWith('git:')) return join(dir, 'git', source.slice(4).split('@')[0]);
  return source;
};
if (command === 'install') {
  if (source.includes('broken')) { console.error('npm error 404 Not Found - broken'); process.exit(1); }
  const folder = folderOf(source);
  mkdirSync(folder, { recursive: true });
  const version = source.startsWith('npm:') ? source.slice(source.lastIndexOf('@') + 1) : '2.0.0';
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ version }));
  settings.packages = [...(settings.packages ?? []).filter((item) => item !== source), source];
  writeFileSync(settingsFile, JSON.stringify(settings));
} else if (command === 'list') {
  if (!(settings.packages ?? []).length) { console.log('No packages installed.'); process.exit(0); }
  console.log('User packages:');
  for (const item of settings.packages) console.log('  ' + item + '\\n    ' + folderOf(item));
}
`;

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codeflower-pi-plugins-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const dir = join(root, 'plugins');
  const npm = join(root, 'pi-npm');
  await mkdir(home, { recursive: true });
  await mkdir(dir, { recursive: true });
  const cli = join(root, 'cli.cjs');
  await writeFile(cli, FAKE_PI);
  const log = join(root, 'log.jsonl');
  const descriptor = (await loadRegistry()).find(({ descriptor }) => descriptor.id === 'pi').descriptor;
  const plugins = piPlugins({
    descriptor,
    home,
    environment: {
      PATH: process.env.PATH,
      FAKE_PI_LOG: log,
      CODEFLOWER_PI_CLI: cli,
      CODEFLOWER_PI_NPM: npm,
      CODEFLOWER_PI_NODE: process.execPath,
      CODEFLOWER_WORKSPACE: '/workspace',
      OPENROUTER_API_KEY: 'sk-cfproxy-x'
    }
  });
  const runs = async () =>
    (await readFile(log, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const settings = async () => JSON.parse(await readFile(join(home, 'settings.json'), 'utf8'));
  return { plugins, home, dir, npm, runs, settings };
}

const entry = (id, fields) => ({ id: `pi:${id}`, source: id, ...fields });
const NPM = entry('npm:pi-web-access@0.49.0', { kind: 'npm', package: 'pi-web-access', version: '0.49.0' });
const GITHUB = entry('github:someone/pi-tools#v2', { kind: 'github', repository: 'someone/pi-tools', ref: 'v2' });

test("an entry's source as `pi install` takes it", () => {
  assert.equal(piSource(NPM), 'npm:pi-web-access@0.49.0');
  assert.equal(piSource({ kind: 'npm', package: '@scope/x', version: '1.0.0' }), 'npm:@scope/x@1.0.0');
  assert.equal(piSource(GITHUB), 'git:github.com/someone/pi-tools@v2');
  assert.equal(piSource({ kind: 'github', repository: 'someone/pi-tools' }), 'git:github.com/someone/pi-tools');
  assert.equal(piSource({ kind: 'git', url: 'https://git.example/x.git', ref: 'abc' }), 'git:https://git.example/x.git@abc');
  assert.equal(piSource({ kind: 'path', path: '/data/pkg' }), '/data/pkg');
  assert.throws(() => piSource({ kind: 'marketplace' }), /does not take marketplace/);
});

test('`pi list`: the source and folder of each package', () => {
  const text = [
    'User packages:',
    '  npm:pi-web-access@0.49.0',
    '    /fetch/npm/node_modules/pi-web-access',
    '  git:github.com/someone/pi-tools@v2',
    '    /fetch/git/github.com/someone/pi-tools',
    '',
    'Project packages:',
    '  ./local',
    '    /workspace/local'
  ].join('\n');
  assert.deepEqual(parseList(text), [
    { source: 'npm:pi-web-access@0.49.0', scope: 'user', path: '/fetch/npm/node_modules/pi-web-access' },
    { source: 'git:github.com/someone/pi-tools@v2', scope: 'user', path: '/fetch/git/github.com/someone/pi-tools' },
    { source: './local', scope: 'project', path: '/workspace/local' }
  ]);
  assert.deepEqual(parseList('No packages installed.'), []);
});

test('fetch installs with pi into a folder of its own, with npm install scripts off and no keys', async (t) => {
  const { plugins, dir, npm, runs } = await setup(t);
  const broken = entry('npm:broken@1.0.0', { kind: 'npm', package: 'broken', version: '1.0.0' });
  const local = entry('path:/data/pkg', { kind: 'path', path: '/data/pkg' });
  const results = await plugins.fetch([NPM, GITHUB, broken, local], dir);
  assert.deepEqual(results, [
    { id: NPM.id, version: '0.49.0' },
    { id: GITHUB.id, version: '2.0.0' },
    { id: broken.id, error: 'npm error 404 Not Found - broken' },
    { id: local.id, version: 'unknown' }
  ]);
  const fetch = join(dir, 'fetch');
  const settings = JSON.parse(await readFile(join(fetch, 'settings.json'), 'utf8'));
  assert.deepEqual(settings.npmCommand, [process.execPath, join(npm, 'bin', 'npm-cli.js'), '--ignore-scripts']);
  const all = await runs();
  assert.deepEqual(
    all.map(({ args }) => args),
    [['install', 'npm:pi-web-access@0.49.0'], ['install', 'git:github.com/someone/pi-tools@v2'], ['install', 'npm:broken@1.0.0'], ['list']]
  );
  for (const { dir: agentDir, env } of all) {
    assert.equal(agentDir, fetch);
    assert.equal(env.OPENROUTER_API_KEY, undefined);
    assert.equal(env.CODEFLOWER_WORKSPACE, undefined);
    assert.equal(env.PI_OFFLINE, '1');
  }
});

test("activate lists the fetched folders in pi's settings and keeps the user's own packages", async (t) => {
  const { plugins, home, dir, npm, settings } = await setup(t);
  await plugins.fetch([NPM, GITHUB], dir);
  await writeFile(join(home, 'settings.json'), JSON.stringify({ quietStartup: true, packages: ['npm:own@1.0.0'] }));
  assert.deepEqual(await plugins.activate([NPM, GITHUB], dir), { env: {} });
  const npmFolder = join(dir, 'fetch', 'npm', 'node_modules', 'pi-web-access');
  const gitFolder = join(dir, 'fetch', 'git', 'github.com', 'someone', 'pi-tools');
  assert.deepEqual(await settings(), {
    quietStartup: true,
    packages: ['npm:own@1.0.0', npmFolder, gitFolder],
    npmCommand: [process.execPath, join(npm, 'bin', 'npm-cli.js')]
  });
  // The user's own packages are listed; those code flower manages are not.
  assert.deepEqual(await plugins.list(dir), [{ name: 'npm:own@1.0.0', enabled: true, origin: 'native' }]);

  // One switched off: only it goes.
  await plugins.activate([GITHUB], dir);
  assert.deepEqual((await settings()).packages, ['npm:own@1.0.0', gitFolder]);
  await plugins.activate([], dir);
  assert.deepEqual((await settings()).packages, ['npm:own@1.0.0']);

  // An npm the user chose stays theirs.
  await writeFile(join(home, 'settings.json'), JSON.stringify({ npmCommand: ['pnpm'] }));
  await plugins.activate([NPM], dir);
  assert.deepEqual(await settings(), { npmCommand: ['pnpm'], packages: [npmFolder] });
});

test('without pi in the store: fetch says so, and nothing is listed', async (t) => {
  const { dir, home } = await setup(t);
  const descriptor = (await loadRegistry()).find(({ descriptor }) => descriptor.id === 'pi').descriptor;
  const plugins = piPlugins({ descriptor, home, environment: {} });
  await assert.rejects(plugins.fetch([NPM], dir), /not installed/);
  assert.deepEqual(await plugins.list(dir), []);
  assert.deepEqual(await plugins.activate([], dir), { env: {} });
});
