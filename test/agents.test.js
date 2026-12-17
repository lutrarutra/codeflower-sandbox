import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const installer = fileURLToPath(new URL('../bin/codeflower-agents', import.meta.url));

// A folder's files as a gzipped tarball under `top/`, as npm packs them.
function tarball(directory, files, top = 'package') {
  const root = mkdtempSync(join(directory, 'pack-'));
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, top, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
    if (content.startsWith('#!')) chmodSync(path, 0o755);
  }
  const file = join(directory, `${top}-${Math.random().toString(36).slice(2)}.tgz`);
  execFileSync('tar', ['-czf', file, '-C', root, top === '.' ? '.' : top]);
  return readFileSync(file);
}

// A registry with packages (name@version: tarball) and other files (path: bytes).
async function registry(t, packages, files = {}) {
  let base;
  const server = createServer((request, response) => {
    const url = decodeURIComponent(request.url);
    if (files[url]) {
      response.writeHead(200, { 'content-length': files[url].length });
      return response.end(files[url]);
    }
    const tarballMatch = /^\/tarballs\/(.+)$/.exec(url);
    if (tarballMatch && packages[tarballMatch[1]]) {
      const data = packages[tarballMatch[1]].data;
      response.writeHead(200, { 'content-length': data.length });
      return response.end(data);
    }
    const metadata = /^\/(.+)\/([^/]+)$/.exec(url);
    const key = metadata && `${metadata[1]}@${metadata[2]}`;
    if (key && packages[key]) {
      const { data, integrity } = packages[key];
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(
        JSON.stringify({
          dist: { tarball: `${base}/tarballs/${encodeURIComponent(key)}`, integrity: integrity ?? `sha512-${createHash('sha512').update(data).digest('base64')}` }
        })
      );
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  return base;
}

function setup(t, agents) {
  const directory = mkdtempSync(join(tmpdir(), 'codeflower-agents-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, 'store');
  const manifest = join(directory, 'agents.json');
  writeFileSync(manifest, JSON.stringify({ platform: 'linux-arm64', store, agents }));
  return { directory, store, manifest };
}

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [installer, ...args], { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('installs npm agents at the pinned versions into the store, with progress, and lists them', async (t) => {
  const { directory, store, manifest } = setup(t, {
    codex: { name: 'Codex', version: '1.2.3' },
    copilot: { name: 'Copilot', version: '2.0.0' }
  });
  const codex = tarball(directory, {
    'package.json': '{"name":"@openai/codex","version":"1.2.3-linux-arm64"}',
    'vendor/aarch64-unknown-linux-musl/bin/codex': '#!/bin/sh\necho codex\n',
    'vendor/aarch64-unknown-linux-musl/codex-resources/voice/model.bin': 'big'
  });
  // Copilot unpacks itself where COPILOT_CACHE_HOME says.
  const copilot = tarball(directory, {
    'package.json': '{"name":"@github/copilot-linux-arm64","version":"2.0.0"}',
    copilot: '#!/bin/sh\n[ "$COPILOT_SEA_EXTRACT_ONLY" = 1 ] && mkdir -p "$COPILOT_CACHE_HOME/pkg/linux-arm64/2.0.0"\n'
  });
  const base = await registry(t, {
    '@openai/codex@1.2.3-linux-arm64': { data: codex },
    '@github/copilot-linux-arm64@2.0.0': { data: copilot }
  });
  const env = { CODEFLOWER_AGENTS_MANIFEST: manifest, CODEFLOWER_NPM_REGISTRY: base };

  const listed = await run(['list', '--json'], env);
  assert.deepEqual(JSON.parse(listed.stdout).map((row) => [row.id, row.folder, row.installed]), [
    ['codex', '1.2.3-linux-arm64', false],
    ['copilot', '2.0.0-linux-arm64', false]
  ]);

  const result = await run(['install', 'codex', 'copilot', '--progress'], env);
  assert.equal(result.code, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.ok(lines.some((line) => /^progress codex \d+ \d+$/.test(line)));
  assert.ok(lines.includes('done codex 1.2.3-linux-arm64'));
  assert.ok(lines.includes('done copilot 2.0.0-linux-arm64'));

  const codexFolder = join(store, 'codex', '1.2.3-linux-arm64');
  assert.equal(readFileSync(join(codexFolder, 'VERSION'), 'utf8'), '1.2.3\n');
  assert.ok(existsSync(join(codexFolder, 'package/vendor/aarch64-unknown-linux-musl/bin/codex')));
  assert.ok(!existsSync(join(codexFolder, 'package/vendor/aarch64-unknown-linux-musl/codex-resources/voice')), 'no voice mode');
  assert.ok(existsSync(join(store, 'copilot', '2.0.0-linux-arm64', 'cache/pkg/linux-arm64/2.0.0')), 'Copilot unpacked next to itself');

  // Installed already: nothing to download again.
  const again = await run(['install', 'codex'], { ...env, CODEFLOWER_NPM_REGISTRY: 'http://127.0.0.1:9' });
  assert.equal(again.code, 0);
  assert.match(again.stderr, /already installed/);
  assert.deepEqual(JSON.parse((await run(['list', '--json'], env)).stdout).map((row) => row.installed), [true, true]);
});

test('Claude Code: the SDK with its CLI beside it, the SDK reaching the runtime packages; an older download is adopted', async (t) => {
  const { directory, store, manifest } = setup(t, { claude: { name: 'Claude Code', version: '0.3.1' } });
  const base = await registry(t, {
    '@anthropic-ai/claude-agent-sdk@0.3.1': { data: tarball(directory, { 'package.json': '{"version":"0.3.1"}' }) },
    '@anthropic-ai/claude-agent-sdk-linux-arm64@0.3.1': { data: tarball(directory, { claude: '#!/bin/sh\n' }) }
  });
  const env = { CODEFLOWER_AGENTS_MANIFEST: manifest, CODEFLOWER_NPM_REGISTRY: base, CODEFLOWER_RUNTIME_MODULES: '/runtime/node_modules' };
  assert.equal((await run(['install', 'claude'], env)).code, 0);
  const folder = join(store, 'claude', '0.3.1-linux-arm64');
  assert.ok(existsSync(join(folder, 'sdk/package.json')));
  assert.equal(lstatSync(join(folder, 'claude')).mode & 0o111, 0o111);
  assert.ok(!existsSync(join(folder, 'cli')));
  assert.equal(readlinkSync(join(folder, 'sdk/node_modules')), '/runtime/node_modules');

  // The app's own download, from before: the layout without VERSION or the link.
  rmSync(join(folder, 'VERSION'));
  rmSync(join(folder, 'sdk/node_modules'));
  const adopted = await run(['install', 'claude', '--progress'], { ...env, CODEFLOWER_NPM_REGISTRY: 'http://127.0.0.1:9' });
  assert.equal(adopted.code, 0, adopted.stdout);
  assert.equal(readFileSync(join(folder, 'VERSION'), 'utf8'), '0.3.1\n');
  assert.equal(readlinkSync(join(folder, 'sdk/node_modules')), '/runtime/node_modules');
});

test("Antigravity: its archive's program, checked against the image's sha512", async (t) => {
  const { directory, store } = setup(t, {});
  const archive = tarball(directory, { antigravity: '#!/bin/sh\necho agy\n', 'README.md': 'x' }, '.');
  const base = await registry(t, {}, { '/agy.tgz': archive });
  const pins = (sha512) => {
    const manifest = join(directory, `agents-${sha512.slice(0, 4)}.json`);
    writeFileSync(
      manifest,
      JSON.stringify({ platform: 'linux-arm64', store, agents: { antigravity: { name: 'Antigravity', version: '1.5.0', url: `${base}/agy.tgz`, sha512 } } })
    );
    return { CODEFLOWER_AGENTS_MANIFEST: manifest };
  };
  const wrong = await run(['install', 'antigravity', '--progress'], pins('0'.repeat(128)));
  assert.equal(wrong.code, 1);
  assert.match(wrong.stdout, /^error antigravity the download does not match the image's sha512$/m);
  assert.ok(!existsSync(join(store, 'antigravity', '1.5.0-linux-arm64')), 'nothing half-installed');

  const right = await run(['install', 'antigravity'], pins(createHash('sha512').update(archive).digest('hex')));
  assert.equal(right.code, 0, right.stderr);
  const folder = join(store, 'antigravity', '1.5.0-linux-arm64');
  assert.ok(existsSync(join(folder, 'antigravity')));
  assert.ok(!existsSync(join(folder, 'README.md')));
  assert.equal(readFileSync(join(folder, 'VERSION'), 'utf8'), '1.5.0\n');
});

test("a package that does not match the registry's integrity is refused; unknown agents are named", async (t) => {
  const { directory, manifest } = setup(t, { opencode: { name: 'OpenCode', version: '1.0.0' } });
  const base = await registry(t, {
    'opencode-linux-arm64@1.0.0': { data: tarball(directory, { 'bin/opencode': '#!/bin/sh\n' }), integrity: `sha512-${'A'.repeat(86)}==` }
  });
  const env = { CODEFLOWER_AGENTS_MANIFEST: manifest, CODEFLOWER_NPM_REGISTRY: base };
  const result = await run(['install', 'opencode'], env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /does not match the registry's integrity hash/);
  assert.match((await run(['install', 'nonsense'], env)).stderr, /unknown agent nonsense: use opencode/);
});

test("dsh: its lockfile's packages for this platform, each checked, without what the bridge never loads", async (t) => {
  const { directory, store, manifest } = setup(t, { dsh: { name: 'DeepSeek Harness', version: '0.2.0', lockfile: 'dsh-lock.json' } });
  const packs = {
    dsh: tarball(directory, { 'package.json': '{"name":"@deepseek-ai/dsh"}', 'lib/bin.js': 'console.log(1)\n', 'lib/bin.js.map': '{}', 'lib/index.d.ts': '' }),
    zod: tarball(directory, { 'package.json': '{"name":"zod"}' }),
    nested: tarball(directory, { 'package.json': '{"name":"zod","version":"3"}' }),
    arm: tarball(directory, { 'package.json': '{}', 'koffi.node': 'x' }),
    x64: tarball(directory, { 'package.json': '{}' }),
    musl: tarball(directory, { 'package.json': '{}' }),
    web: tarball(directory, { 'package.json': '{}' }),
    pty: tarball(directory, { 'package.json': '{}', 'prebuilds/linux-arm64/pty.node': 'x', 'prebuilds/darwin-arm64/pty.node': 'x' })
  };
  const files = Object.fromEntries(Object.entries(packs).map(([key, data]) => [`/t/${key}.tgz`, data]));
  const base = await registry(t, {}, files);
  const entry = (key, extra = {}) => ({
    version: '1.0.0',
    resolved: `https://registry.npmjs.org/t/${key}.tgz`,
    integrity: `sha512-${createHash('sha512').update(packs[key]).digest('base64')}`,
    ...extra
  });
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': { name: 'codeflower-agent-dsh' },
      'node_modules/@deepseek-ai/dsh': entry('dsh', { bin: { dsh: 'lib/bin.js' } }),
      'node_modules/zod': entry('zod'),
      'node_modules/@deepseek-ai/dsh/node_modules/zod': entry('nested'),
      'node_modules/@koromix/koffi-linux-arm64': entry('arm', { os: ['linux'], cpu: ['arm64'], libc: ['glibc'], optional: true }),
      'node_modules/@koromix/koffi-linux-x64': entry('x64', { os: ['linux'], cpu: ['x64'], optional: true }),
      'node_modules/@img/sharp-linuxmusl-arm64': entry('musl', { os: ['linux'], cpu: ['arm64'], libc: ['musl'], optional: true }),
      'node_modules/@koromix/koffi-win32': entry('x64', { os: ['!linux'], optional: true }),
      'node_modules/@deepseek-ai/dsh-web-app': entry('web'),
      'node_modules/@deepseek-ai/dsh-web-app/node_modules/zod': entry('web'),
      'node_modules/node-pty': entry('pty'),
      'node_modules/typescript': entry('web', { dev: true })
    }
  };
  writeFileSync(join(directory, 'dsh-lock.json'), JSON.stringify(lock));
  const env = { CODEFLOWER_AGENTS_MANIFEST: manifest, CODEFLOWER_NPM_REGISTRY: base };
  const result = await run(['install', 'dsh'], env);
  assert.equal(result.code, 0, result.stderr);
  const modules = join(store, 'dsh', '0.2.0-linux-arm64', 'node_modules');
  assert.ok(existsSync(join(modules, '@deepseek-ai/dsh/lib/bin.js')));
  assert.ok(lstatSync(join(modules, '@deepseek-ai/dsh/lib/bin.js')).mode & 0o100, 'the bin is executable');
  assert.ok(!existsSync(join(modules, '@deepseek-ai/dsh/lib/bin.js.map')));
  assert.ok(!existsSync(join(modules, '@deepseek-ai/dsh/lib/index.d.ts')));
  assert.equal(readFileSync(join(modules, '@deepseek-ai/dsh/node_modules/zod/package.json'), 'utf8'), '{"name":"zod","version":"3"}');
  assert.ok(existsSync(join(modules, '@koromix/koffi-linux-arm64/koffi.node')));
  for (const left of ['@koromix/koffi-linux-x64', '@img/sharp-linuxmusl-arm64', '@koromix/koffi-win32', '@deepseek-ai/dsh-web-app', 'typescript', 'node-pty/prebuilds/darwin-arm64']) {
    assert.ok(!existsSync(join(modules, left)), `${left} is left out`);
  }
  assert.ok(existsSync(join(modules, 'node-pty/prebuilds/linux-arm64/pty.node')));
  assert.equal(readFileSync(join(store, 'dsh', '0.2.0-linux-arm64', 'VERSION'), 'utf8'), '0.2.0\n');
  // Its scratch folder (in the store, to rename within one file system) is gone.
  assert.deepEqual(readdirSync(join(store, 'dsh')), ['0.2.0-linux-arm64']);

  // A package whose download does not match leaves nothing behind.
  rmSync(join(store, 'dsh'), { recursive: true, force: true });
  lock.packages['node_modules/zod'].integrity = `sha512-${'A'.repeat(86)}==`;
  writeFileSync(join(directory, 'dsh-lock.json'), JSON.stringify(lock));
  const bad = await run(['install', 'dsh'], env);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /zod 1\.0\.0: the download does not match the lockfile's integrity hash/);
  assert.ok(!existsSync(join(store, 'dsh', '0.2.0-linux-arm64')));
  assert.deepEqual(readdirSync(join(store, 'dsh')), []);
});

test("Pi: its lockfile with npm, whose bundled packages come inside npm's tarball; only this system's terminal build", async (t) => {
  const { directory, store, manifest } = setup(t, { pi: { name: 'Pi', version: '1.10.0', lockfile: 'pi-lock.json' } });
  const packs = {
    pi: tarball(directory, { 'package.json': '{"name":"@earendil-works/pi-coding-agent"}', 'dist/cli.js': 'x', 'dist/cli.js.map': '{}' }),
    tui: tarball(directory, {
      'package.json': '{}',
      'native/linux/prebuilds/linux-arm64/x.node': 'x',
      'native/linux/prebuilds/linux-x64/x.node': 'x',
      'native/darwin/prebuilds/darwin-arm64/x.node': 'x'
    }),
    npm: tarball(directory, { 'package.json': '{"name":"npm"}', 'bin/npm-cli.js': 'x', 'node_modules/abbrev/package.json': '{"name":"abbrev"}' })
  };
  const files = Object.fromEntries(Object.entries(packs).map(([key, data]) => [`/t/${key}.tgz`, data]));
  const base = await registry(t, {}, files);
  const entry = (key, extra = {}) => ({
    version: '1.0.0',
    resolved: `https://registry.npmjs.org/t/${key}.tgz`,
    integrity: `sha512-${createHash('sha512').update(packs[key]).digest('base64')}`,
    ...extra
  });
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': { name: 'codeflower-agent-pi' },
      'node_modules/@earendil-works/pi-coding-agent': entry('pi', { bin: { pi: 'dist/cli.js' } }),
      'node_modules/@earendil-works/pi-tui': entry('tui'),
      'node_modules/npm': entry('npm'),
      // No tarball of its own: it is inside npm's.
      'node_modules/npm/node_modules/abbrev': { version: '1.0.0', inBundle: true }
    }
  };
  writeFileSync(join(directory, 'pi-lock.json'), JSON.stringify(lock));
  const result = await run(['install', 'pi'], { CODEFLOWER_AGENTS_MANIFEST: manifest, CODEFLOWER_NPM_REGISTRY: base });
  assert.equal(result.code, 0, result.stderr);
  const modules = join(store, 'pi', '1.10.0-linux-arm64', 'node_modules');
  assert.ok(existsSync(join(modules, '@earendil-works/pi-coding-agent/dist/cli.js')));
  assert.ok(!existsSync(join(modules, '@earendil-works/pi-coding-agent/dist/cli.js.map')));
  assert.ok(existsSync(join(modules, 'npm/node_modules/abbrev/package.json')));
  assert.ok(existsSync(join(modules, '@earendil-works/pi-tui/native/linux/prebuilds/linux-arm64/x.node')));
  for (const left of ['native/linux/prebuilds/linux-x64', 'native/darwin']) {
    assert.ok(!existsSync(join(modules, '@earendil-works/pi-tui', left)), `${left} is left out`);
  }
});

test('a dropped download is tried again', async (t) => {
  const { directory, store, manifest } = setup(t, { opencode: { name: 'OpenCode', version: '1.0.0' } });
  const data = tarball(directory, { 'bin/opencode': '#!/bin/sh\n' });
  let requests = 0;
  const server = createServer((request, response) => {
    if (request.url.startsWith('/opencode-linux-arm64/')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ dist: { tarball: `http://127.0.0.1:${server.address().port}/t.tgz`, integrity: `sha512-${createHash('sha512').update(data).digest('base64')}` } }));
    }
    requests++;
    response.writeHead(200, { 'content-length': data.length });
    if (requests === 1) {
      response.write(data.subarray(0, 10));
      return response.socket.destroy();
    }
    response.end(data);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const result = await run(['install', 'opencode'], { CODEFLOWER_AGENTS_MANIFEST: manifest, CODEFLOWER_NPM_REGISTRY: `http://127.0.0.1:${server.address().port}` });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests, 2);
  assert.ok(existsSync(join(store, 'opencode', '1.0.0-linux-arm64', 'package/bin/opencode')));
});
