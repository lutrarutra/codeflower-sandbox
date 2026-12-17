import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const checker = fileURLToPath(new URL('../bin/codeflower-export-check', import.meta.url));

// The script's own interpreter is the image's; here any Python 3 does.
const python = ['python3', 'python'].find((name) => spawnSync(name, ['--version']).status === 0);
const skip = python ? false : 'needs python3';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codeflower-export-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'state');
  const data = join(dir, 'data');
  const workspace = join(state, 'workspace');
  const write = (path, text) => {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), text);
  };
  mkdirSync(join(data, 'input', 'toy'), { recursive: true });
  writeFileSync(join(data, 'input', 'toy', 'm.csv'), 'a,b\n1,2\n');
  const env = { ...process.env, CODEFLOWER_TEST_STATE: state, CODEFLOWER_TEST_DATA: data };
  const run = (...args) => {
    const result = spawnSync(python, ['-I', checker, '--size-limit', '1K', ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const check = () => JSON.parse(run('--json'));
  return { workspace, write, run, check };
}

// A small project with one of each thing the check knows.
function project(write) {
  write('scripts/00_get.py', "urllib.request.urlretrieve('https://example.org/raw.csv', 'data/raw.csv')\n");
  write('scripts/01_clean.py', "df = pd.read_csv('/data/input/toy/m.csv')\ndf.to_parquet('data/clean.parquet')\n" +
    "df.to_csv('/data/output/gone/x.csv')\n");
  write('scripts/02_old.py', "pd.read_csv('/Users/me/Desktop/x.csv')\n");
  write('scripts/model.pkl', 'pickle');
  write('scripts/big.bin', 'x'.repeat(2000));
  write('scripts/__pycache__/x.pyc', 'cache');
  write('analysis.py', 'print(1)\n');
  write('plot.png', 'png');
  write('data/raw.csv', 'a\n');
  write('data/clean.parquet', 'pq');
  write('data/orphan.h5ad', 'h5');
  write('figures/a.png', 'png');
  write('results/summary.csv', 'a\n');
  write('logs/.keep', '');
  write('private/notes.txt', 'mine');
  write('.codeflowerignore', 'private/\n');
}

test('the check sorts the workspace as the export does and names what is in the wrong place', { skip }, (t) => {
  const { write, check } = setup(t);
  project(write);
  const result = check();

  assert.deepEqual(result.parts.results, { files: 2, bytes: 5, export: '--with-results' });
  assert.equal(result.parts.data.files, 5); // data/ (3), logs/.keep, and scripts/big.bin over the limit
  assert.equal(result.cache.files, 1);
  const found = result.problems.map((problem) => `${problem.kind} ${problem.path}`);
  for (const expected of ['large scripts/big.bin', 'data-in-code scripts/model.pkl', 'script-at-top analysis.py',
    'figure-in-code plot.png', 'host-path scripts/02_old.py:1', 'not-mounted /data/output/gone',
    'no-source data/orphan.h5ad', 'recipe env/exports', `note EXPORT.md`]) {
    assert.ok(found.includes(expected), `${expected} not in ${found.join('; ')}`);
  }
  assert.ok(!found.some((problem) => problem.includes('data/raw.csv') || problem.includes('data/clean.parquet')),
    'data the scripts name has a source');

  const rows = Object.fromEntries(result.stays_behind.map((row) => [row.path, row]));
  assert.deepEqual(Object.keys(rows).sort(), ['/data/input/toy/', 'data/', 'figures/', 'logs/', 'private/',
    'results/', 'scripts/big.bin']);
  assert.equal(rows['data/'].files, 3);
  assert.equal(rows['data/'].how, '? rerun `scripts/` in order');
  assert.equal(rows['private/'].reason, 'ignored');
  assert.equal(rows['/data/input/toy/'].how, '');
  assert.equal(rows['/data/input/toy/'].bytes, 8);
  assert.deepEqual(result.mounts_named, { input: ['toy'], output: ['gone'] });
});

test('--write keeps the table in EXPORT.md and what the agent wrote in it', { skip }, (t) => {
  const { workspace, write, run, check } = setup(t);
  project(write);
  run('--write');
  const note = join(workspace, 'EXPORT.md');
  let text = readFileSync(note, 'utf8');
  assert.match(text, /^# Exporting this project/);
  assert.match(text, /<!-- codeflower-export-check: begin -->\n\| Path \| Size \| Why \| How to get it \|/);
  assert.match(text, /^\| `data\/` \| 6 B, 3 files \| data folder \| \? rerun `scripts\/` in order \|$/m);

  // The agent checks a guess, writes a how with a bar in it, and adds a row inside data/.
  text = text.replace('| `data/` | 6 B, 3 files | data folder | ? rerun `scripts/` in order |',
    '| `data/` | 6 B, 3 files | data folder | run `scripts/00_get.py` \\| then `01_clean.py` |\n' +
    '| `data/orphan.h5ad` | | | ask the user: from the clinic |')
    .replace('## What it is\n', '## What it is\n\nA toy.\n');
  writeFileSync(note, text);
  run('--write');
  text = readFileSync(note, 'utf8');
  assert.match(text, /A toy\./);
  assert.match(text, /^\| `data\/` \| 6 B, 3 files \| data folder \| run `scripts\/00_get.py` \\\| then `01_clean.py` \|$/m);
  assert.match(text, /^\| `data\/orphan.h5ad` \| \| inside a folder above \| ask the user: from the clinic \|$/m);
  assert.equal(text.match(/codeflower-export-check: begin/g).length, 1);

  const found = check().problems.map((problem) => `${problem.kind} ${problem.path}`);
  assert.ok(!found.includes('how data/'), 'a checked how is not a problem');
  assert.ok(!found.includes('no-source data/orphan.h5ad'), 'a row of its own gives it a source');
  assert.ok(found.includes('how figures/'), 'a guess still is');
  assert.ok(found.includes('how /data/input/toy/'));
});
