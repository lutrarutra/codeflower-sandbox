// The outside verifier of a `codeflower task` (task.js). After each round a
// fresh session of the same agent checks the work: it gets a brief, not the
// conversation, may read files and run commands, and answers with a verdict.
// It must not change the results: the folders it could change are compared
// before and after its turn.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const VERDICT_PATTERN = /GOAL_VERDICT[*_\s]*:[*_`\s]*(not[ _-]?met|met|impossible)\b/i;
const IMPOSSIBLE_PATTERN = /TASK_IMPOSSIBLE[*_\s]*:[*_\s]*(.*)/i;
// What a brief quotes of the agent's own text, at most.
const QUOTE_LIMIT = 20_000;
const LISTING_LIMIT = 200;
const FINDINGS_LIMIT = 6_000;
// Folders whose changes are no one's work: caches tests and tools write.
const IGNORED = new Set([
  '.git',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.ipynb_checkpoints',
  '.Rproj.user',
  '.Rhistory',
  'node_modules',
  '.cache',
  '.DS_Store'
]);
// The sandbox's read-write folders whose files are results: the outputs and the code.
const WATCHED_PREFIXES = ['/data/output/', '/data/code/'];
export const SNAPSHOT_LIMIT = 20_000;
// Files up to this size are compared by their content, so a check that reruns
// a script whose results come out the same has changed nothing.
const HASH_LIMIT = 8 * 1024 * 1024;

/**
 * The verdict in a verifier's answer: its last GOAL_VERDICT line, and what
 * follows it as its findings (what is missing, when not met), else what
 * precedes it.
 * `unknown` when there is none.
 */
export function parseVerdict(text) {
  const lines = String(text ?? '').split('\n');
  let index = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (VERDICT_PATTERN.test(lines[i])) {
      index = i;
      break;
    }
  }
  if (index === -1) return { status: 'unknown', findings: String(text ?? '').trim().slice(0, FINDINGS_LIMIT) };
  const word = VERDICT_PATTERN.exec(lines[index])[1].toLowerCase();
  const status = word === 'met' ? 'met' : word === 'impossible' ? 'impossible' : 'not_met';
  const rest = lines[index].slice(lines[index].search(VERDICT_PATTERN)).replace(VERDICT_PATTERN, '').replace(/^[*_`\s—–:-]+/, '');
  // What follows the verdict; a check that put it last said it before.
  const after = [rest, ...lines.slice(index + 1)].join('\n').trim();
  const findings = after || lines.slice(0, index).join('\n').trim();
  return { status, findings: findings.slice(0, FINDINGS_LIMIT) };
}

/** Why the working agent says the task cannot be done: its last TASK_IMPOSSIBLE line, if any. */
export function impossibleClaim(text) {
  const lines = String(text ?? '').split('\n').filter((line) => IMPOSSIBLE_PATTERN.test(line));
  if (!lines.length) return undefined;
  return IMPOSSIBLE_PATTERN.exec(lines.at(-1))[1].replace(/[*_`]+$/, '').trim() || 'no reason given';
}

/** Whether a permission request is for a tool that changes files, which a verifier is refused. */
export function rejectsWrite(toolCall) {
  return ['edit', 'delete', 'move'].includes(toolCall?.kind);
}

/** The most restrictive option the agent offers: a refusal, else cancel. */
export function rejectOption(options = []) {
  return options.find((option) => option.kind === 'reject_once') ?? options.find((option) => option.kind === 'reject_always');
}

function quote(text) {
  const trimmed = String(text ?? '').trim();
  return trimmed.length > QUOTE_LIMIT ? `…${trimmed.slice(-QUOTE_LIMIT)}` : trimmed;
}

/** The verifier's brief, from templates/task/verify.md. */
export function verifyBrief(template, render, { task, followUp, lastMessage, progress, listing, report, previous, folders }) {
  return render(template, {
    task: task.task.trim(),
    followUp: followUp ?? '',
    output: task.output,
    folders: folders.map((folder) => `\`${folder}\``).join(', '),
    reportWanted: task.report,
    lastMessage: quote(lastMessage) || '(no message)',
    progress: progress ? quote(progress) : '',
    listing: listing || '(empty)',
    report: report ?? '',
    previous: previous ?? ''
  });
}

/** What the next round of the working session is told: what the verifier found missing. */
export function feedbackPrompt(verdict, round) {
  const items = verdict.findings?.trim() || 'It did not say what; check the task again point by point.';
  return [
    `An independent check of your work after round ${round} found that the task is not done yet:`,
    '',
    items,
    '',
    'Fix these points, check the rest of the task again, and keep the results and the deliverables up to date.'
  ].join('\n');
}

/** The report check's result as the brief and the records state it. */
export function describeReport(report) {
  if (!report) return undefined;
  if (!report.exists) return `There is no report at ${report.path}.`;
  if (report.checked === false) return `The report at ${report.path} fails \`storyteller check\`${report.check ? `: ${report.check}` : '.'}`;
  if (report.checked) return `The report at ${report.path} passes \`storyteller check\`.`;
  return `There is a report at ${report.path}.`;
}

/**
 * The folders whose changes count against a verifier: the task's output and
 * the read-write output and code mounts.
 */
export function watchedFolders(task) {
  const folders = [task.output];
  for (const mount of task.mounts ?? []) {
    if (mount?.readOnly || typeof mount?.target !== 'string') continue;
    if (WATCHED_PREFIXES.some((prefix) => mount.target.startsWith(prefix))) folders.push(mount.target);
  }
  return [...new Set(folders.filter((folder) => typeof folder === 'string' && folder))];
}

function ignored(path) {
  return path.split(sep).some((part) => IGNORED.has(part));
}

// A file's state: its size and content, or for a large file its size and time.
async function stamp(path) {
  const info = await lstat(path);
  const kind = info.isDirectory() ? 'd' : info.isSymbolicLink() ? 'l' : 'f';
  if (kind === 'f' && info.size <= HASH_LIMIT) {
    try {
      return `${kind}:${info.size}:${createHash('sha1').update(await readFile(path)).digest('hex')}`;
    } catch {}
  }
  return `${kind}:${info.size}:${Math.round(info.mtimeMs)}`;
}

async function walk(root, entries, state) {
  const queue = [root];
  while (queue.length) {
    const folder = queue.shift();
    let children;
    try {
      children = await readdir(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (IGNORED.has(child.name)) continue;
      const path = join(folder, child.name);
      if (child.isDirectory()) {
        queue.push(path);
        continue;
      }
      if (state.count >= state.limit) {
        state.truncated = true;
        return;
      }
      try {
        entries.set(path, state.sizes ? `f:${(await lstat(path)).size}` : await stamp(path));
        state.count += 1;
      } catch {}
    }
  }
}

function git(root, args) {
  return new Promise((resolve) => {
    // No optional locks: `git status` would otherwise refresh the index, a write.
    const child = spawn('git', ['-c', 'safe.directory=*', '-C', root, ...args], {
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'ignore']
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (output += chunk));
    child.once('error', () => resolve(undefined));
    child.once('close', (code) => resolve(code === 0 ? output : undefined));
  });
}

// A repository at its top: its commit, and the stat of each file git calls changed.
async function gitState(root, entries, state) {
  // Only a folder that is a repository's top: a folder inside one is walked.
  const top = await git(root, ['rev-parse', '--show-toplevel']);
  if (top === undefined) return false;
  try {
    if ((await realpath(top.trim())) !== (await realpath(root))) return false;
  } catch {
    return false;
  }
  const head = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const status = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status === undefined) return false;
  entries.set(`${root}${sep}.git HEAD`, `head:${(head ?? '').trim()}`);
  const records = status.split('\0').filter(Boolean);
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    const code = record.slice(0, 2);
    const file = record.slice(3);
    // A rename's record is followed by its old name.
    if (code.includes('R') || code.includes('C')) i += 1;
    const path = join(root, file);
    if (ignored(relative(root, path))) continue;
    if (state.count >= state.limit) {
      state.truncated = true;
      break;
    }
    let info;
    try {
      info = await stamp(path);
    } catch {
      info = 'missing';
    }
    entries.set(path, `${code}:${info}`);
    state.count += 1;
  }
  return true;
}

/**
 * The state of the watched folders: a repository by its commit and the files
 * git calls changed, any other folder by the size and time of every file.
 */
export async function snapshot(folders, { limit = SNAPSHOT_LIMIT } = {}) {
  const entries = new Map();
  const state = { count: 0, limit, truncated: false };
  for (const folder of folders) {
    try {
      if (!(await lstat(folder)).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!(await gitState(folder, entries, state))) await walk(folder, entries, state);
    if (state.truncated) break;
  }
  return { entries, truncated: state.truncated };
}

/** The paths whose state differs between two snapshots. */
export function changedPaths(before, after) {
  const changed = [];
  for (const [path, value] of after.entries) if (before.entries.get(path) !== value) changed.push(path);
  for (const path of before.entries.keys()) if (!after.entries.has(path)) changed.push(path);
  return changed.map((path) => path.replace(/ HEAD$/, ' (commit)')).sort();
}

/** The output folder's files, one per line with their sizes, for the brief. */
export async function listFolder(folder, { limit = LISTING_LIMIT } = {}) {
  const entries = new Map();
  const state = { count: 0, limit, truncated: false, sizes: true };
  await walk(folder, entries, state);
  const lines = [...entries.keys()].sort().map((path) => {
    const size = Number(entries.get(path).split(':')[1]);
    return `${relative(folder, path)} (${size} bytes)`;
  });
  if (state.truncated) lines.push(`… more than ${limit} files`);
  return lines.join('\n');
}

/** The workspace's PROGRESS.md, if there is one. */
export async function readProgress(workspace) {
  try {
    return await readFile(join(workspace, 'PROGRESS.md'), 'utf8');
  } catch {
    return undefined;
  }
}
