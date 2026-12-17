import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const exporter = fileURLToPath(new URL('../bin/codeflower-env-export', import.meta.url));
const restorer = fileURLToPath(new URL('../bin/codeflower-env-restore', import.meta.url));

// The scripts' own interpreter is the image's; here any Python 3 with uv beside it does.
const python = ['python3', 'python'].find((name) => spawnSync(name, ['--version']).status === 0);
const skip = python && spawnSync('uv', ['--version']).status === 0 ? false : 'needs python3 and uv';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codeflower-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'state');
  const code = join(dir, 'code');
  const venv = join(state, 'env', 'venv');
  mkdirSync(join(state, 'workspace'), { recursive: true });
  const env = { ...process.env, CODEFLOWER_TEST_STATE: state, CODEFLOWER_TEST_CODE: code,
    CODEFLOWER_TEST_PYTHON: python, VIRTUAL_ENV: venv, CONDA_ENVS_DIRS: join(state, 'env', 'conda'),
    CODEFLOWER_IMAGE_REF: 'codeflower-sandbox:test' };
  delete env.R_LIBS_USER;
  const run = (script, ...args) => spawnSync(python, ['-I', script, ...args], { env, encoding: 'utf8' });
  return { dir, state, code, venv, env, run };
}

// A package in a code folder, installed editable: the recipe must point at the folder, not at a path.
function writePackage(code) {
  const pkg = join(code, 'mypkg');
  mkdirSync(join(pkg, 'src', 'mypkg'), { recursive: true });
  writeFileSync(join(pkg, 'pyproject.toml'), `[build-system]
requires = ["setuptools>=61"]
build-backend = "setuptools.build_meta"

[project]
name = "mypkg"
version = "0.1.0"
`);
  writeFileSync(join(pkg, 'src', 'mypkg', '__init__.py'), 'VALUE = 42\n');
  return pkg;
}

test('export writes the recipe without editables, and restore rebuilds the venv', { skip }, (t) => {
  const { state, code, venv, env, run } = setup(t);
  const pkg = writePackage(code);
  assert.equal(spawnSync('uv', ['venv', '-q', '--python', python, venv]).status, 0);
  const installed = spawnSync('uv', ['pip', 'install', '-q', '--python', join(venv, 'bin', 'python'), 'six==1.16.0', '-e', pkg],
    { env, encoding: 'utf8' });
  assert.equal(installed.status, 0, installed.stderr);

  const exported = run(exporter);
  assert.equal(exported.status, 0, exported.stderr);
  const exports = join(state, 'env', 'exports');
  const pins = readFileSync(join(exports, 'venv-requirements.txt'), 'utf8');
  assert.match(pins, /^six==1\.16\.0$/m);
  assert.doesNotMatch(pins, /mypkg|^-e/m);
  const editables = JSON.parse(readFileSync(join(exports, 'editables.json'), 'utf8'));
  assert.deepEqual(editables.map(({ env: where, editable, code: folder, subpath }) => ({ where, editable, folder, subpath })),
    [{ where: 'venv', editable: true, folder: 'mypkg', subpath: '' }]);
  const environment = JSON.parse(readFileSync(join(exports, 'environment.json'), 'utf8'));
  assert.equal(environment.format, 1);
  assert.match(environment.platform, /^linux\//);
  assert.equal(environment.image.ref, 'codeflower-sandbox:test');
  assert.equal(environment.files['venv-requirements.txt'], 'venv');
  assert.ok(existsSync(join(exports, 'exported-at')));

  // Another computer: no venv, the same code folder.
  rmSync(join(state, 'env', 'venv'), { recursive: true, force: true });
  const restored = run(restorer);
  assert.equal(restored.status, 0, restored.stderr);
  const check = spawnSync(join(venv, 'bin', 'python'), ['-c', 'import six, mypkg; print(mypkg.VALUE)'], { encoding: 'utf8' });
  assert.equal(check.stdout.trim(), '42', check.stderr);
  const record = JSON.parse(readFileSync(join(exports, 'restore.json'), 'utf8'));
  assert.deepEqual(record.parts.map((part) => [part.part, part.status]),
    [['the project venv', 'ok'], ['editable mypkg', 'ok']]);
});

test('a part that fails leaves the others restored, and a missing code folder is skipped', { skip }, (t) => {
  const { state, venv, run } = setup(t);
  const exports = join(state, 'env', 'exports');
  mkdirSync(exports, { recursive: true });
  writeFileSync(join(exports, 'venv-requirements.txt'), 'six==1.16.0\n');
  writeFileSync(join(exports, 'conda-broken.yml'), 'name: broken\ndependencies:\n  - this-package-does-not-exist-anywhere==0\n');
  writeFileSync(join(exports, 'editables.json'), JSON.stringify([{ env: 'venv', editable: true, code: 'gone', subpath: '' }]));

  const restored = run(restorer);
  assert.equal(restored.status, 1);
  assert.match(restored.stderr, /Not restored: conda environment broken/);
  assert.equal(spawnSync(join(venv, 'bin', 'python'), ['-c', 'import six']).status, 0);
  const record = JSON.parse(readFileSync(join(exports, 'restore.json'), 'utf8'));
  assert.deepEqual(record.parts.map((part) => [part.part, part.status]),
    [['the project venv', 'ok'], ['conda environment broken', 'failed'], ['editable gone', 'skipped']]);
  assert.match(record.parts[2].detail, /mount the code folder gone/);
});

test('without a recipe there is nothing to restore', { skip }, (t) => {
  const { run } = setup(t);
  const restored = run(restorer);
  assert.equal(restored.status, 0);
  assert.match(restored.stderr, /No environment recipe/);
});
