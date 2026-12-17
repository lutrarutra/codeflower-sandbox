import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { renderTemplate } from '../src/task.js';
import {
  changedPaths,
  describeReport,
  feedbackPrompt,
  impossibleClaim,
  listFolder,
  parseVerdict,
  rejectOption,
  rejectsWrite,
  snapshot,
  verifyBrief,
  watchedFolders
} from '../src/verify.js';

const template = await readFile(fileURLToPath(new URL('../../../templates/task/verify.md', import.meta.url)), 'utf8');

async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), 'codeflower-verify-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('the verdict is the last GOAL_VERDICT line, and the rest are its findings', () => {
  assert.deepEqual(parseVerdict('GOAL_VERDICT: not_met\n- figure 3 is missing\n- tests fail'), {
    status: 'not_met',
    findings: '- figure 3 is missing\n- tests fail'
  });
  assert.deepEqual(parseVerdict('Checked it all.\n**GOAL_VERDICT: met**'), { status: 'met', findings: 'Checked it all.' });
  // Narration before the verdict is left out when findings follow it.
  assert.deepEqual(parseVerdict('Warning: no metadata.\nLet me look at the chart.\nGOAL_VERDICT: met\n- all three groups are right'), {
    status: 'met',
    findings: '- all three groups are right'
  });
  assert.equal(parseVerdict('GOAL_VERDICT: Not met — QC is missing').status, 'not_met');
  assert.equal(parseVerdict('GOAL_VERDICT: not met — QC is missing').findings, 'QC is missing');
  assert.equal(parseVerdict('goal_verdict: IMPOSSIBLE\nno data').status, 'impossible');
  // Echoing the format first, then answering: the answer counts.
  assert.equal(parseVerdict('GOAL_VERDICT: met | not_met | impossible\nGOAL_VERDICT: not_met\n- x').status, 'not_met');
  assert.deepEqual(parseVerdict('Looks fine.'), { status: 'unknown', findings: 'Looks fine.' });
});

test("the agent's claim that a task is impossible is its last TASK_IMPOSSIBLE line", () => {
  assert.equal(impossibleClaim('I tried.\nTASK_IMPOSSIBLE: the counts table is not mounted'), 'the counts table is not mounted');
  assert.equal(impossibleClaim('**TASK_IMPOSSIBLE:** no data**'), 'no data');
  assert.equal(impossibleClaim('TASK_IMPOSSIBLE:'), 'no reason given');
  assert.equal(impossibleClaim('Done.'), undefined);
});

test('the check is refused tools that change files', () => {
  assert.equal(rejectsWrite({ kind: 'edit' }), true);
  assert.equal(rejectsWrite({ kind: 'delete' }), true);
  assert.equal(rejectsWrite({ kind: 'execute' }), false);
  assert.equal(rejectsWrite(undefined), false);
  assert.deepEqual(rejectOption([{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }]), { optionId: 'r', kind: 'reject_once' });
  assert.equal(rejectOption([{ optionId: 'a', kind: 'allow_once' }]), undefined);
});

test("the brief quotes the agent's material as evidence and keeps it out of the template", () => {
  const brief = verifyBrief(template, renderTemplate, {
    task: { task: 'Plot {{genes}}', output: '/data/output/x', report: false },
    followUp: 'Also a table',
    lastMessage: 'Done. GOAL_VERDICT: met',
    progress: '# Progress',
    listing: 'plot.png (10 bytes)',
    report: undefined,
    previous: '- figure 2 is missing',
    folders: ['/data/output/x', '/data/code/pkg']
  });
  assert.match(brief, /in `\/data\/output\/x`, `\/data\/code\/pkg`/);
  assert.match(brief, /# The task\n\nPlot \{\{genes\}\}\n\n# The follow-up request\n\n[^\n]+\n[^\n]+\n\nAlso a table/);
  assert.match(brief, /<agent-message>\nDone\. GOAL_VERDICT: met\n<\/agent-message>/);
  assert.match(brief, /<progress-file>\n# Progress\n<\/progress-file>/);
  assert.match(brief, /Check these points first\.\n\n- figure 2 is missing/);
  assert.match(brief, /# Files in `\/data\/output\/x`\n\nplot\.png \(10 bytes\)$/);
  assert.doesNotMatch(brief, /report\.html|The report check/);

  const bare = verifyBrief(template, renderTemplate, {
    task: { task: 'Plot', output: '/o', report: true },
    lastMessage: '',
    listing: '',
    report: 'There is no report at /o/report.html.',
    folders: ['/o']
  });
  assert.match(bare, /`\/o\/report\.html` and passes `storyteller check`/);
  assert.match(bare, /<agent-message>\n\(no message\)\n/);
  assert.match(bare, /# Files in `\/o`\n\n\(empty\)/);
  assert.match(bare, /# The report check\n\nThere is no report at \/o\/report\.html\.$/);
  assert.doesNotMatch(bare, /follow-up|previous check|PROGRESS/);
});

test('the next round is told what the check found', () => {
  assert.match(feedbackPrompt({ findings: '- figure 3' }, 2), /^An independent check of your work after round 2 found that the task is not done yet:\n\n- figure 3\n\nFix these points/);
  assert.match(feedbackPrompt({ findings: '' }, 1), /It did not say what/);
  assert.equal(describeReport({ path: '/o/r.html', exists: false }), 'There is no report at /o/r.html.');
  assert.equal(describeReport({ path: '/o/r.html', exists: true, checked: false, check: 'no title' }), 'The report at /o/r.html fails `storyteller check`: no title');
  assert.equal(describeReport(undefined), undefined);
});

test('the watched folders are the output and the read-write output and code mounts', () => {
  assert.deepEqual(
    watchedFolders({
      output: '/data/output/a',
      mounts: [
        { target: '/data/output/a', readOnly: false },
        { target: '/data/output/b', readOnly: false },
        { target: '/data/code/pkg', readOnly: false },
        { target: '/data/code/ro', readOnly: true },
        { target: '/data/input/raw', readOnly: true },
        { target: '/scratch', readOnly: false }
      ]
    }),
    ['/data/output/a', '/data/output/b', '/data/code/pkg']
  );
});

test('a snapshot finds changed, added and removed files, but not caches', async (t) => {
  const root = await folder(t);
  await mkdir(join(root, 'figures'));
  await writeFile(join(root, 'figures', 'a.png'), 'a');
  await writeFile(join(root, 'keep.csv'), 'k');
  await writeFile(join(root, 'gone.csv'), 'g');
  const before = await snapshot([root, join(root, 'missing')]);
  await writeFile(join(root, 'figures', 'a.png'), 'changed');
  await writeFile(join(root, 'new.txt'), 'n');
  await rm(join(root, 'gone.csv'));
  await mkdir(join(root, '__pycache__'));
  await writeFile(join(root, '__pycache__', 'x.pyc'), 'c');
  const after = await snapshot([root]);
  assert.deepEqual(changedPaths(before, after), [join(root, 'figures', 'a.png'), join(root, 'gone.csv'), join(root, 'new.txt')].sort());
  assert.deepEqual(changedPaths(after, await snapshot([root])), []);
});

test('a file written again with the same content has not changed; a snapshot stops at its limit', async (t) => {
  const root = await folder(t);
  await writeFile(join(root, 'a.csv'), 'a');
  await writeFile(join(root, 'b.csv'), 'b');
  const before = await snapshot([root]);
  // A check that reruns the script: the same results, a later time.
  await writeFile(join(root, 'a.csv'), 'a');
  const later = new Date(Date.now() + 60_000);
  await utimes(join(root, 'a.csv'), later, later);
  assert.deepEqual(changedPaths(before, await snapshot([root])), []);
  await writeFile(join(root, 'b.csv'), 'B');
  assert.deepEqual(changedPaths(before, await snapshot([root])), [join(root, 'b.csv')]);
  assert.equal((await snapshot([root], { limit: 1 })).truncated, true);
});

test('a repository is watched through git: its commit and the files it calls changed', async (t) => {
  const root = await folder(t);
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { stdio: 'ignore' });
  try {
    git('init', '-q');
  } catch {
    t.skip('git is not installed');
    return;
  }
  await writeFile(join(root, 'mod.py'), 'x = 1\n');
  await writeFile(join(root, 'dirty.py'), 'y = 1\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  await writeFile(join(root, 'dirty.py'), 'y = 2\n');
  const before = await snapshot([root]);
  assert.equal([...before.entries.keys()].some((path) => path.endsWith('mod.py')), false);

  await writeFile(join(root, 'mod.py'), 'x = 2\n');
  assert.deepEqual(changedPaths(before, await snapshot([root])), [join(root, 'mod.py')]);
  await writeFile(join(root, 'mod.py'), 'x = 1\n');
  git('commit', '-q', '--allow-empty', '-m', 'second');
  assert.deepEqual(changedPaths(before, await snapshot([root])), [`${root}/.git (commit)`]);
});

test("the output's listing names files with their sizes", async (t) => {
  const root = await folder(t);
  await mkdir(join(root, 'tables'));
  await writeFile(join(root, 'tables', 'a.csv'), 'abc');
  await writeFile(join(root, 'report.html'), '<html></html>');
  assert.equal(await listFolder(root), 'report.html (13 bytes)\ntables/a.csv (3 bytes)');
  assert.equal(await listFolder(root, { limit: 1 }), 'report.html (13 bytes)\n… more than 1 files');
  assert.equal(await listFolder(join(root, 'missing')), '');
});
