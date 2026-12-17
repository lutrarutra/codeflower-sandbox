import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  continuationKind,
  continuationPrompt,
  findChoice,
  firstLine,
  firstPrompt,
  parseStatus,
  renderInstructions,
  requestedSettings,
  runTask
} from '../src/task.js';

const fakeAgent = fileURLToPath(new URL('../fixtures/fake-acp.js', import.meta.url));
const fakePty = fileURLToPath(new URL('../fixtures/fake-pty.js', import.meta.url));
const template = 'Headless.{{#report}} Report to {{output}}/report.html.{{/report}}{{^report}} No report.{{/report}}';
const templateDirectory = fileURLToPath(new URL('../../../templates/task/', import.meta.url));
const templates = {
  instructions: template,
  continue: await readFile(join(templateDirectory, 'continue.md'), 'utf8'),
  wrapUp: await readFile(join(templateDirectory, 'wrap-up.md'), 'utf8'),
  verify: await readFile(join(templateDirectory, 'verify.md'), 'utf8')
};

function fakeAgentDefinition(options = {}) {
  const { signedIn = true, args = [], usageFd } = options;
  const goal = 'goal' in options ? options.goal : { maxLength: 4000 };
  return {
    label: 'Fake',
    async command() {
      return [process.execPath, fakeAgent, ...args];
    },
    env: {},
    usageFd,
    goal,
    async signedIn() {
      return typeof signedIn === 'function' ? signedIn() : signedIn;
    }
  };
}

async function setup(t, task, checkExit = 0) {
  const root = await mkdtemp(join(tmpdir(), 'codeflower-task-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, 'output');
  const taskDirectory = join(root, 'tasks', 'one');
  await mkdir(taskDirectory, { recursive: true });
  await mkdir(join(root, 'workspace'));
  await mkdir(join(root, 'claude-home'));
  // A stand-in for the venv's storyteller command.
  const venv = join(root, 'venv');
  await mkdir(join(venv, 'bin'), { recursive: true });
  await writeFile(join(venv, 'bin', 'storyteller'), `#!/bin/sh\necho "checked $2"\nexit ${checkExit}\n`);
  await chmod(join(venv, 'bin', 'storyteller'), 0o755);
  await writeFile(join(taskDirectory, 'task.json'), JSON.stringify({ output, report: true, maxRounds: 2, ...task }));
  return { root, output, taskDirectory, venv };
}

// Runs attempt `number` (default 1) at the task of `context`.
async function attempt(context, agentOptions, extra = {}) {
  const { number = 1, attempt: fields = {}, ...runOptions } = extra;
  const attemptFile = join(context.taskDirectory, 'attempts', String(number), 'attempt.json');
  await mkdir(dirname(attemptFile), { recursive: true });
  await writeFile(attemptFile, JSON.stringify({ attempt: number, ...fields }));
  const claudeHome = join(context.root, 'claude-home');
  const signedIn =
    agentOptions?.signedIn === 'login-file'
      ? async () => {
          try {
            await stat(join(claudeHome, '.credentials.json'));
            return true;
          } catch {
            return false;
          }
        }
      : agentOptions?.signedIn;
  let printed = '';
  let authOutput = '';
  const result = await runTask({
    agentName: 'claude',
    agent: fakeAgentDefinition({ ...agentOptions, signedIn }),
    attemptFile,
    sessionsDirectory: join(context.root, 'sessions'),
    instanceId: 'instance-1',
    workspace: join(context.root, 'workspace'),
    templates,
    environment: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, VIRTUAL_ENV: context.venv },
    out: { write: (text) => (printed += text) },
    authOut: { write: (text) => (authOutput += text) },
    log: () => {},
    ...runOptions
  });
  const written = JSON.parse(await readFile(join(dirname(attemptFile), 'result.json'), 'utf8'));
  assert.deepEqual(written, result);
  return { ...context, result, printed, authOutput };
}

async function run(t, task, agentOptions, extra = {}) {
  const { checkExit = 0, ...rest } = extra;
  return attempt(await setup(t, task, checkExit), agentOptions, rest);
}

async function transcript(root, key) {
  const text = await readFile(join(root, 'sessions', key, 'transcript.jsonl'), 'utf8');
  return text.trim().split('\n').map((line) => JSON.parse(line));
}

function agentText(entries) {
  return entries
    .filter((entry) => entry.kind === 'update' && entry.update?.sessionUpdate === 'agent_message_chunk')
    .map((entry) => entry.update.content.text)
    .join('\n');
}

test('instructions keep the report part only when a report is wanted', () => {
  assert.equal(renderInstructions(template, { output: '/data/output/x', report: true }), 'Headless. Report to /data/output/x/report.html.');
  assert.equal(renderInstructions(template, { output: '/data/output/x', report: false }), 'Headless. No report.');
});

test('the status line is read from the end of the answer', () => {
  assert.deepEqual(parseStatus('Looking.\nTASK_STATUS: complete — figures and report done'), {
    status: 'complete',
    reason: 'figures and report done'
  });
  assert.deepEqual(parseStatus('task_status: Incomplete - QC left'), { status: 'incomplete', reason: 'QC left' });
  assert.equal(parseStatus('I think so').status, 'unknown');
});

test('a message takes the first line of the findings, with a heading the line after it', () => {
  assert.equal(firstLine('- figure 3 is missing\n- tests fail'), 'figure 3 is missing');
  assert.equal(firstLine('**Why not met:**\n- **Missing:** `sd.csv` is not there'), 'Why not met: Missing: sd.csv is not there');
  assert.equal(firstLine('All deliverables present and correct:\n- `means.csv` matches'), 'All deliverables present and correct: means.csv matches');
  assert.equal(firstLine(''), '');
});

test('a task becomes a goal unless it is too long or the agent has none', () => {
  const task = { task: 'task: cluster', output: '/data/output/r', report: true };
  assert.equal(
    firstPrompt(task, { goal: { maxLength: 4000 }, instructions: 'I', systemPrompt: true }).text,
    '/goal task: cluster\n\nDone only when a finalized storyteller report of the work is at /data/output/r/report.html.'
  );
  const long = firstPrompt({ ...task, task: 'x'.repeat(5000) }, { goal: { maxLength: 4000 }, instructions: 'I', systemPrompt: true });
  assert.equal(long.goal, false);
  const plain = firstPrompt({ ...task, report: false }, { goal: undefined, instructions: 'I', systemPrompt: false });
  assert.deepEqual(plain, { text: 'I\n\n# The task\n\ntask: cluster', goal: false });
});

test('a task runs as a recorded session, with permissions allowed and questions declined', async (t) => {
  const { root, output, result, printed } = await run(t, { task: 'task: cluster the cells' });
  assert.equal(result.status, 'completed');
  assert.equal(result.rounds, 1);
  assert.equal(result.sessionKey, 'claude-session-1');
  assert.deepEqual(result.report, {
    path: join(output, 'report.html'),
    exists: true,
    checked: true,
    check: `checked ${join(output, 'report.html')}`
  });
  assert.match(printed, /allowed: Run analysis\.py/);

  const entries = await transcript(root, result.sessionKey);
  assert.equal(entries[0].kind, 'prompt');
  // A plain prompt: the agent's own /goal only with nativeGoal.
  assert.match(entries[0].prompt[0].text, /^task: cluster the cells/);
  assert.deepEqual(entries.find((entry) => entry.kind === 'permission_outcome').outcome, {
    outcome: 'selected',
    optionId: 'always'
  });
  assert.equal(entries.find((entry) => entry.kind === 'question_outcome').action, 'decline');
  assert.match(agentText(entries), /system prompt given/);
  // The check ran in a session of its own, recorded as a child of the task's.
  assert.equal(entries.filter((entry) => entry.kind === 'prompt').length, 1);
  assert.equal(result.message, 'All parts are done.');
  assert.deepEqual(
    result.verdicts.map(({ round, status, by, sessionKeys }) => ({ round, status, by, sessionKeys })),
    [{ round: 1, status: 'met', by: 'verifier', sessionKeys: ['claude-session-2'] }]
  );
  const meta = JSON.parse(await readFile(join(root, 'sessions', 'claude-session-2', 'meta.json'), 'utf8'));
  assert.equal(meta.parentKey, 'claude-session-1');
  assert.equal(meta.subagent.title, 'Check after round 1');
  assert.equal(meta.subagent.state, 'completed');
  const check = await transcript(root, 'claude-session-2');
  assert.match(check[0].prompt[0].text, /^You are checking another agent's work/);
  assert.match(check[0].prompt[0].text, /# The task\n\ntask: cluster the cells/);
  assert.match(check[0].prompt[0].text, /<agent-message>\nworked \(always/);
  assert.match(check[0].prompt[0].text, /report\.html \(13 bytes\)/);
  assert.match(check[0].prompt[0].text, /passes `storyteller check`/);

  // The session is released for VS Code to continue it.
  await assert.rejects(stat(join(root, 'sessions', result.sessionKey, 'lease.json')));
});

test('attached task progress is structured and includes usage and quota updates', async (t) => {
  const { result, printed } = await run(t, { task: 'task: use tokens', report: false, progress: 'json' });
  const events = printed.trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(events.every((event) => event.codeflowerTask));
  assert.ok(events.some((event) => event.type === 'text'));
  assert.ok(events.some((event) => event.type === 'settings'));
  const stats = events.filter((event) => event.type === 'stats').at(-1).usage;
  assert.equal(stats.auth.plan, 'max');
  assert.equal(stats.totals.tokens.totalTokens, 170);
  assert.equal(stats.totals.cost.amount, 0.25);
  assert.equal(stats.limits[0].label, '5-hour');
  assert.equal(result.usage.totals.tokens.totalTokens, 170);
});

test('attached task progress includes dsh token reports from its usage pipe', async (t) => {
  const { result } = await run(
    t,
    { task: 'task: use tokens', report: false, progress: 'json' },
    { usageFd: 3 }
  );
  assert.equal(result.usage.totals.tokens.totalTokens, 19);
});

test("a task's session gets the config's MCP servers the agent supports and that start", async (t) => {
  const logged = [];
  const { root, result } = await run(t, { task: 'task: cluster' }, {}, {
    mcpServers: [
      { name: 'broken', command: '/opt/failing-mcp', args: [], env: [] },
      { name: 'node', command: 'node', args: [], env: [] },
      { type: 'sse', name: 'events', url: 'https://mcp.example.org/sse', headers: [] }
    ],
    log: (message) => logged.push(message)
  });
  assert.equal(result.status, 'completed');
  assert.match(agentText(await transcript(root, result.sessionKey)), /, mcp \/\S*\/node\)/);
  assert.ok(logged.includes('MCP servers left out for Fake: events (the agent does not support sse servers)'));
  // A server that fails the session start is left out, and the task goes on.
  assert.ok(logged.includes('MCP server broken did not start in Fake; the task goes on without'));
});

test('an agent without a system prompt gets the instructions in its first prompt', async (t) => {
  const { root, result } = await run(t, { task: 'task: cluster', report: false }, { goal: undefined, args: ['--no-system-prompt'] });
  assert.equal(result.status, 'completed');
  assert.equal(result.report, undefined);
  const entries = await transcript(root, result.sessionKey);
  assert.equal(entries[0].prompt[0].text, 'Headless. No report.\n\n# The task\n\ntask: cluster');
});

test('a task that stays unfinished wraps up and ends unmet after its rounds', async (t) => {
  const { root, result } = await run(t, { task: 'task: never done' });
  assert.equal(result.status, 'unmet');
  assert.equal(result.rounds, 2);
  assert.equal(result.wrapUp.reason, 'rounds');
  assert.equal(result.message, 'Still not done after 2 rounds; wrapped up. The last check found: figure 2 is missing (looked in the output folder)');
  assert.deepEqual(result.verdicts.map((verdict) => verdict.status), ['not_met', 'not_met']);
  const prompts = (await transcript(root, result.sessionKey)).filter((entry) => entry.kind === 'prompt');
  // The task, what the check found, the wrap-up: no status checks in the task's session.
  assert.equal(prompts.length, 3);
  assert.match(prompts[1].prompt[0].text, /^An independent check of your work after round 1 found/);
  assert.match(prompts[1].prompt[0].text, /- figure 1 is missing \(looked in the output folder\)\n- more to do/);
  assert.match(prompts[2].prompt[0].text, /^This run is out of rounds\. Do not start new work/);
  assert.match(prompts[2].prompt[0].text, /storyteller check reports\/task\.html/);
  // The second check had the first's findings to check first.
  const second = await transcript(root, result.verdicts[1].sessionKeys[0]);
  assert.match(second[0].prompt[0].text, /# What the previous check found\n\nCheck these points first\.\n\n- figure 1 is missing/);
  assert.match(agentText(second), /rechecked: - figure 1 is missing/);
});

test('with nativeGoal the task is the agent\'s goal, which the wrap-up clears first', async (t) => {
  const { root, result } = await run(t, { task: 'task: never done', nativeGoal: true }, { goal: { maxLength: 4000, clear: '/goal clear' } });
  assert.equal(result.status, 'unmet');
  assert.equal(result.wrapUp.reason, 'rounds');
  const prompts = (await transcript(root, result.sessionKey)).filter((entry) => entry.kind === 'prompt');
  // Goal, what the check found, clear, wrap-up.
  assert.equal(prompts.length, 4);
  assert.match(prompts[0].prompt[0].text, /^\/goal task: never done/);
  assert.match(prompts[1].prompt[0].text, /^An independent check/);
  assert.equal(prompts[2].prompt[0].text, '/goal clear');
  assert.match(prompts[3].prompt[0].text, /^This run is out of rounds\. Do not start new work/);
});

test('without nativeGoal the wrap-up sends no clear, and an agent without /goal refuses nativeGoal', async (t) => {
  const { root, result } = await run(t, { task: 'task: never done' }, { goal: { maxLength: 4000, clear: '/goal clear' } });
  const prompts = (await transcript(root, result.sessionKey)).filter((entry) => entry.kind === 'prompt');
  assert.ok(prompts.every((entry) => !entry.prompt[0].text.startsWith('/goal')));

  const refused = await run(t, { task: 'task: x', nativeGoal: true }, { goal: undefined });
  assert.equal(refused.result.status, 'failed');
  assert.equal(refused.result.message, '--native-goal: Fake has no /goal command');
  assert.equal(refused.result.rounds, 0);
});

test('verify self asks the agent itself, as before', async (t) => {
  const { root, result } = await run(t, { task: 'task: never done', verify: 'self' });
  assert.equal(result.status, 'unmet');
  assert.match(result.message, /after 2 rounds; wrapped up: more to do/);
  assert.equal(result.verdicts, undefined);
  const prompts = (await transcript(root, result.sessionKey)).filter((entry) => entry.kind === 'prompt');
  // Task, status check, continue, status check, wrap-up, status check.
  assert.equal(prompts.length, 6);
  assert.match(prompts[1].prompt[0].text, /^Before this run ends/);
  assert.equal(prompts[2].prompt[0].text, 'The task is not done yet (more to do). Continue working on it until it is.');
  assert.deepEqual(await readdir(join(root, 'sessions')), ['claude-session-1']);
});

test('a task whose time is almost up is cut short and wraps up', async (t) => {
  const { root, result, printed } = await run(t, { task: 'task: hang, never done', report: false }, undefined, {
    attempt: { wrapUpAt: new Date(Date.now() + 300).toISOString() }
  });
  assert.equal(result.status, 'unmet');
  assert.equal(result.rounds, 1);
  assert.equal(result.wrapUp.reason, 'time');
  assert.equal(result.message, 'The time limit was near; wrapped up, before a check found it done');
  assert.match(printed, /wrapping up: the time is almost up/);
  const entries = await transcript(root, result.sessionKey);
  assert.equal(entries.find((entry) => entry.kind === 'turn_end').stopReason, 'cancelled');
  const prompts = entries.filter((entry) => entry.kind === 'prompt').map((entry) => entry.prompt[0].text);
  assert.match(prompts[1], /^This run's time is almost up\./);
  assert.match(prompts[1], /README\.md/);
});

test('a task that is interrupted during execution wraps up graciously', async (t) => {
  const wrapUpController = new AbortController();
  setTimeout(() => wrapUpController.abort('interrupt'), 300);
  const { root, result, printed } = await run(
    t,
    { task: 'task: hang, never done', report: false },
    undefined,
    { wrapUpSignal: wrapUpController.signal }
  );
  assert.equal(result.status, 'unmet');
  assert.equal(result.rounds, 1);
  assert.equal(result.wrapUp.reason, 'interrupt');
  assert.equal(result.message, 'Interrupted; wrapped up, before a check found it done');
  assert.match(printed, /wrapping up: interrupted/);
  const entries = await transcript(root, result.sessionKey);
  assert.equal(entries.find((entry) => entry.kind === 'turn_end').stopReason, 'cancelled');
  const prompts = entries.filter((entry) => entry.kind === 'prompt').map((entry) => entry.prompt[0].text);
  assert.match(prompts[1], /^This run was interrupted\./);
  assert.match(prompts[1], /README\.md/);
});

test('a task that receives a wrap-up file trigger wraps up graciously', async (t) => {
  const context = await setup(t, { task: 'task: hang, never done', report: false });
  const attemptDir = join(context.taskDirectory, 'attempts', '1');
  setTimeout(async () => {
    await writeFile(join(attemptDir, 'wrap-up'), 'interrupt\n');
  }, 300);
  const { root, result, printed } = await attempt(context);
  assert.equal(result.status, 'unmet');
  assert.equal(result.rounds, 1);
  assert.equal(result.wrapUp.reason, 'interrupt');
  assert.equal(result.message, 'Interrupted; wrapped up, before a check found it done');
  assert.match(printed, /wrapping up: interrupted/);
  const prompts = (await transcript(root, result.sessionKey))
    .filter((entry) => entry.kind === 'prompt')
    .map((entry) => entry.prompt[0].text);
  assert.match(prompts[1], /^This run was interrupted\./);
});

test('cancelling with a cancel file trigger during wrap up ends the task as cancelled', async (t) => {
  const context = await setup(t, { task: 'task: hang through wrap-up, never done', report: false });
  const attemptDir = join(context.taskDirectory, 'attempts', '1');
  setTimeout(async () => {
    await writeFile(join(attemptDir, 'wrap-up'), 'interrupt\n');
    setTimeout(async () => {
      await writeFile(join(attemptDir, 'cancel'), 'cancel\n');
    }, 100);
  }, 300);
  const { result } = await attempt(context);
  assert.equal(result.status, 'cancelled');
});

test('a missing report keeps the task going', async (t) => {
  const { result } = await run(t, { task: 'task: but write no report file' });
  assert.equal(result.status, 'unmet');
  assert.match(result.message, /The last check found: There is no report at .+report\.html\.$/);
  assert.equal(result.report.exists, false);
  // The report decides without asking the check.
  assert.deepEqual(result.verdicts.map((verdict) => verdict.by), ['report', 'report']);
  assert.equal(result.verdicts[0].sessionKeys, undefined);
});

test('a report that fails storyteller check is not marked completed', async (t) => {
  const { result } = await run(t, { task: 'task: cluster' }, undefined, { checkExit: 1 });
  assert.equal(result.status, 'unmet');
  assert.match(result.message, /fails storyteller check: checked .+\/report\.html$/);
  assert.equal(result.report.checked, false);
  assert.match(result.report.check, /checked .+\/report\.html/);
});

test('an impossible task ends at once', async (t) => {
  const { result } = await run(t, { task: 'task: impossible' });
  assert.equal(result.status, 'unmet');
  assert.equal(result.rounds, 1);
  assert.equal(result.message, 'the data is missing');
});

test('a task stops when its agent is not signed in', async (t) => {
  const { result } = await run(t, { task: 'task: x' }, { signedIn: false });
  assert.equal(result.status, 'not_signed_in');
  assert.match(result.message, /codeflower sandbox/);
});

test('a task signs in through the agent terminal method before it starts', async (t) => {
  const { result, authOutput, printed } = await run(
    t,
    { task: 'task: cluster', progress: 'json' },
    { signedIn: 'login-file' },
    {
      interactive: true,
      ptyHelper: [process.execPath, fakePty],
      input: Readable.from(['LOGIN-CODE\n'])
    }
  );
  assert.equal(result.status, 'completed');
  assert.match(authOutput, /Starting Claude Subscription/);
  assert.match(authOutput, /Paste code here if prompted/);
  assert.match(authOutput, /Signed in\. Starting the task/);
  const authProgress = printed
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === 'auth-start' || event.type === 'auth-end')
    .map((event) => event.type);
  assert.deepEqual(authProgress, ['auth-start', 'auth-end']);
});

test('cancelling a task ends its turn and records it', async (t) => {
  const aborting = new AbortController();
  setTimeout(() => aborting.abort(), 300);
  const { root, result } = await run(t, { task: 'task: hang' }, undefined, { signal: aborting.signal });
  assert.equal(result.status, 'cancelled');
  const entries = await transcript(root, result.sessionKey);
  assert.equal(entries.at(-1).kind, 'turn_end');
  assert.equal(entries.at(-1).stopReason, 'cancelled');
  assert.deepEqual(await readdir(join(root, 'sessions', result.sessionKey)), ['meta.json', 'transcript.jsonl']);
});

test('model and effort are found by category, other settings by id', () => {
  assert.deepEqual(requestedSettings({ model: 'opus', effort: 'high', options: { fast: 'on' } }), [
    { category: 'model', flag: '--model', value: 'opus' },
    { category: 'thought_level', flag: '--effort', value: 'high' },
    { id: 'fast', flag: '--option fast', value: 'on' }
  ]);
  assert.deepEqual(requestedSettings({}), []);
  const grouped = {
    options: [{ group: 'acme', options: [{ value: ['acme', 'large'], name: 'Acme Large' }] }]
  };
  for (const name of ['large', 'acme/large', 'Acme Large', 'LARGE']) {
    assert.deepEqual(findChoice(grouped, name)?.value, ['acme', 'large'], name);
  }
  assert.equal(findChoice(grouped, 'small'), undefined);
});

test('a task sets the model before the effort and reports what it ran with', async (t) => {
  const { root, result, printed } = await run(
    t,
    { task: 'task: cluster', model: 'small', effort: 'Medium', options: { mode: 'plan' } },
    { args: ['--models'] }
  );
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.settings, { mode: 'plan', effort: 'medium', model: 'small' });
  assert.match(printed, /mode plan · effort medium · model small/);
  assert.ok((await transcript(root, result.sessionKey)).length > 0);
});

test("a task tells the agent's commands which agent and model run it", async (t) => {
  const context = await setup(t, { task: 'task: cluster', model: 'small' });
  const directory = join(context.root, 'session-info');
  const environment = { ...process.env, CLAUDE_CONFIG_DIR: join(context.root, 'claude-home'), VIRTUAL_ENV: context.venv };
  const { result } = await attempt(context, { args: ['--models'] }, {
    environment: { ...environment, CODEFLOWER_SESSION_INFO_DIR: directory }
  });
  const [file] = await readdir(directory);
  assert.equal(`claude-${file.replace(/\.json$/, '')}`, result.sessionKey);
  assert.deepEqual(JSON.parse(await readFile(join(directory, file), 'utf8')), { agent: 'Fake', model: 'Acme Small', turn: false });
});

test('a setting the agent does not offer stops the task before any prompt', async (t) => {
  // The small model has no high effort.
  const { result } = await run(t, { task: 'task: x', model: 'small', effort: 'high' }, { args: ['--models'] });
  assert.equal(result.status, 'failed');
  assert.equal(result.message, '--effort high: Fake offers low, medium');
  assert.equal(result.rounds, 0);

  const missing = await run(t, { task: 'task: x', model: 'large' });
  assert.equal(missing.result.message, '--model: Fake has no model choice');
  const unknown = await run(t, { task: 'task: x', options: { turbo: 'on' } });
  assert.equal(unknown.result.message, '--option turbo: Fake has no setting turbo (it has mode, effort)');
});

test('a continuation says why the session continues', () => {
  const task = { task: 'task: cluster', output: '/data/output/x', report: true };
  const render = (kind, extra = {}) => continuationPrompt(templates.continue, { kind, task, instructions: 'Headless.', ...extra });
  assert.equal(continuationKind(undefined, { status: 'completed' }), 'restart');
  assert.equal(continuationKind({}, undefined), 'interrupted');
  assert.equal(continuationKind({}, { status: 'cancelled' }), 'interrupted');
  assert.equal(continuationKind({}, { status: 'not_signed_in' }), 'error');
  assert.equal(continuationKind({}, { status: 'unmet' }), 'unmet');
  assert.equal(continuationKind({}, { status: 'completed' }), 'completed');

  assert.match(render('interrupted'), /was interrupted before it finished/);
  assert.match(render('error', { message: 'Usage limit reached.' }), /because of an error: Usage limit reached\./);
  assert.match(render('unmet', { message: 'Still not done after 3 rounds.' }), /before the task was done: Still not done after 3 rounds\./);
  assert.match(render('completed'), /go over it again: check the results and the report/);
  const followUp = render('completed', { followUp: 'Also {{plot}} the genes' });
  assert.match(followUp, /# Follow-up request from the user\n\nAlso \{\{plot\}\} the genes/);
  assert.doesNotMatch(followUp, /go over it again/);
  for (const text of [render('interrupted'), followUp]) {
    assert.match(text, /# The original task\n\ntask: cluster/);
    assert.match(text, /report of the work is at \/data\/output\/x\/report\.html/);
    assert.match(text, /\(repeated\)\n\nHeadless\.$/);
    assert.doesNotMatch(text.replace('{{plot}}', ''), /\{\{/);
  }
});

test('a task records its session before it works, and a later attempt continues it', async (t) => {
  const context = await setup(t, { task: 'task: cluster the cells' });
  const first = await attempt(context);
  assert.equal(first.result.status, 'completed');
  assert.equal(first.result.attempt, 1);
  const sessionFile = join(context.taskDirectory, 'session.json');
  const saved = JSON.parse(await readFile(sessionFile, 'utf8'));
  assert.equal(saved.nativeSessionId, 'session-1');
  assert.equal(saved.sessionKey, first.result.sessionKey);
  assert.equal((await stat(sessionFile)).mode & 0o777, 0o600);

  // Killed before it recorded a result: the next attempt continues the session.
  await rm(join(context.taskDirectory, 'attempts', '1', 'result.json'));
  const second = await attempt(context, undefined, { number: 2 });
  assert.equal(second.result.status, 'completed');
  assert.equal(second.result.attempt, 2);
  assert.equal(second.result.rounds, 1);
  assert.equal(second.result.sessionKey, first.result.sessionKey);
  assert.deepEqual(second.result.continuation, { kind: 'interrupted', followUp: false });
  assert.match(second.printed, /Continuing the session after an interruption/);

  const prompts = (await transcript(context.root, first.result.sessionKey)).filter((entry) => entry.kind === 'prompt');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].prompt[0].text, /^This `codeflower task` run continues/);
  assert.match(prompts[1].prompt[0].text, /interrupted/);
  assert.match(prompts[1].prompt[0].text, /task: cluster the cells/);
});

test('a finished task takes a follow-up, which the check judges', async (t) => {
  const context = await setup(t, { task: 'task: cluster the cells' });
  await attempt(context);
  // The fake numbers its sessions from 1 in every process: this attempt's checks get their own.
  const { result } = await attempt(context, undefined, {
    number: 2,
    attempt: { followUp: 'task: also plot the genes, never done', maxRounds: 2 },
    environment: { ...process.env, CLAUDE_CONFIG_DIR: join(context.root, 'claude-home'), VIRTUAL_ENV: context.venv, FAKE_ACP_FIRST_SESSION: '10' }
  });
  assert.equal(result.status, 'unmet');
  assert.equal(result.rounds, 2);
  assert.deepEqual(result.continuation, { kind: 'completed', followUp: true });
  const prompts = (await transcript(context.root, result.sessionKey)).filter((entry) => entry.kind === 'prompt');
  assert.match(prompts[1].prompt[0].text, /# Follow-up request from the user\n\ntask: also plot the genes, never done/);
  assert.match(prompts[2].prompt[0].text, /^An independent check of your work after round 1/);
  const check = await transcript(context.root, result.verdicts[0].sessionKeys[0]);
  assert.match(check[0].prompt[0].text, /# The follow-up request\n\n[^\n]+\n[^\n]+\n\ntask: also plot the genes, never done/);
});

test('session/load continues a session when the agent has no session/resume, without recording its replay', async (t) => {
  const context = await setup(t, { task: 'task: cluster the cells' });
  await attempt(context, { args: ['--no-resume'] });
  const { result } = await attempt(context, { args: ['--no-resume'] }, { number: 2 });
  assert.equal(result.status, 'completed');
  assert.equal(result.sessionKey, 'claude-session-1');
  const entries = await transcript(context.root, result.sessionKey);
  assert.doesNotMatch(agentText(entries), /replayed history/);
});

test('a session that cannot be continued fails the attempt instead of starting another', async (t) => {
  const context = await setup(t, { task: 'task: cluster the cells' });
  await attempt(context);
  const sessions = await readdir(join(context.root, 'sessions'));
  const { result } = await attempt(context, { args: ['--resume-fails'] }, { number: 2 });
  assert.equal(result.status, 'failed');
  assert.match(result.message, /could not continue the task's session: Session not found/);
  assert.equal(result.sessionKey, 'claude-session-1');
  assert.deepEqual(await readdir(join(context.root, 'sessions')), sessions);
});

test('a session open on another worker is not continued', async (t) => {
  const context = await setup(t, { task: 'task: cluster the cells' });
  await attempt(context);
  await writeFile(
    join(context.root, 'sessions', 'claude-session-1', 'lease.json'),
    JSON.stringify({ instanceId: 'vscode-worker', heartbeatAt: new Date().toISOString() })
  );
  const { result } = await attempt(context, undefined, { number: 2 });
  assert.equal(result.status, 'failed');
  assert.match(result.message, /open on another worker \(vscode-worker\)/);
});

test('an attempt after one that never started a session starts over', async (t) => {
  const context = await setup(t, { task: 'task: cluster the cells' });
  const first = await attempt(context, { signedIn: false });
  assert.equal(first.result.status, 'not_signed_in');
  const { result, printed } = await attempt(context, undefined, { number: 2 });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.continuation, { kind: 'restart', followUp: false });
  assert.match(printed, /Starting over/);
  const prompts = (await transcript(context.root, result.sessionKey)).filter((entry) => entry.kind === 'prompt');
  assert.match(prompts[0].prompt[0].text, /^task: cluster the cells/);
});

test('what the check found is the next round, until it finds the task done', async (t) => {
  const { root, result } = await run(t, { task: 'task: met in round 2', report: false, progress: 'json' });
  assert.equal(result.status, 'completed');
  assert.equal(result.rounds, 2);
  assert.deepEqual(result.verdicts.map((verdict) => verdict.status), ['not_met', 'met']);
  assert.equal(result.verdicts[0].findings, '- figure 1 is missing (looked in the output folder)\n- more to do');
  const prompts = (await transcript(root, result.sessionKey)).filter((entry) => entry.kind === 'prompt');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].prompt[0].text, /^An independent check of your work after round 1 found that the task is not done yet:\n\n- figure 1 is missing/);
  // Two checks, each a child of the task's session.
  const sessions = (await readdir(join(root, 'sessions'))).sort();
  assert.deepEqual(sessions, ['claude-session-1', 'claude-session-2', 'claude-session-3']);
});

test('the round events name the check and what it found', async (t) => {
  const { printed } = await run(t, { task: 'task: met in round 2', report: false, progress: 'json' });
  const events = printed.trim().split('\n').map((line) => JSON.parse(line));
  const phases = events.filter((event) => event.type === 'phase').map((event) => event.phase);
  assert.deepEqual(phases, ['Round 1/2 · working', 'Round 1/2 · checking', 'Round 2/2 · working', 'Round 2/2 · checking']);
  const round = events.find((event) => event.type === 'round');
  assert.deepEqual(round, { codeflowerTask: true, type: 'round', round: 2, maxRounds: 2, reason: 'figure 1 is missing (looked in the output folder)' });
});

test('an impossible task needs the agent to say so and the check to agree', async (t) => {
  const { result } = await run(t, { task: 'task: impossible' });
  assert.equal(result.status, 'unmet');
  assert.equal(result.rounds, 1);
  assert.equal(result.message, 'the data is missing');
  assert.equal(result.verdicts[0].status, 'impossible');
  assert.equal(result.verdicts[0].claim, 'the data is missing');

  // The check alone cannot end a task as impossible.
  const unclaimed = await run(t, { task: 'task: impossible but unclaimed', report: false, maxRounds: 1 });
  assert.equal(unclaimed.result.status, 'unmet');
  assert.equal(unclaimed.result.wrapUp.reason, 'rounds');
  assert.equal(unclaimed.result.verdicts[0].status, 'not_met');
  assert.equal(unclaimed.result.verdicts[0].findings, 'The data is indeed missing.');
});

test('a check without a verdict line is asked once more, then counts as not done', async (t) => {
  const { root, result } = await run(t, { task: 'task: checker mumbles', report: false });
  assert.equal(result.status, 'unmet');
  assert.deepEqual(result.verdicts.map((verdict) => [verdict.status, verdict.unparsed]), [['not_met', true], ['not_met', true]]);
  const check = (await transcript(root, result.verdicts[0].sessionKeys[0])).filter((entry) => entry.kind === 'prompt');
  assert.equal(check.length, 2);
  assert.match(check[1].prompt[0].text, /^Answer with the verdict line alone now/);
  const prompts = (await transcript(root, result.sessionKey)).filter((entry) => entry.kind === 'prompt');
  assert.equal(prompts[1].prompt[0].text, 'The task is not done yet (the check did not say what is missing). Continue working on it until it is.');
});

test('a check that changes the results is done again, and not counted when it does so twice', async (t) => {
  const once = await run(t, { task: 'task: checker writes once', report: false });
  assert.equal(once.result.status, 'completed');
  assert.equal(once.result.verdicts[0].sessionKeys.length, 2);
  assert.match(once.printed, /the check changed files, so it does not count: .+checker-1\.txt/);

  const twice = await run(t, { task: 'task: checker writes', report: false, maxRounds: 1 });
  assert.equal(twice.result.status, 'unmet');
  const [verdict] = twice.result.verdicts;
  assert.equal(verdict.by, 'changed');
  assert.deepEqual(verdict.changed, [join(twice.output, 'checker-2.txt')]);
  assert.match(verdict.findings, /^The check could not be completed: it changed these files/);
  assert.match(twice.result.message, /The last check found: The check could not be completed/);
});

test("the check's requests to edit are refused", async (t) => {
  const { root, result } = await run(t, { task: 'task: checker asks to edit', report: false });
  assert.equal(result.status, 'completed');
  const check = await transcript(root, result.verdicts[0].sessionKeys[0]);
  assert.deepEqual(check.find((entry) => entry.kind === 'permission_outcome').outcome, { outcome: 'selected', optionId: 'no' });
  assert.match(agentText(check), /edit no/);
});

test('a check that takes too long counts as not done', async (t) => {
  const { result } = await run(t, { task: 'task: checker stalls', report: false, maxRounds: 1 }, undefined, { verifyTimeoutMs: 200 });
  assert.equal(result.status, 'unmet');
  assert.equal(result.verdicts[0].timedOut, true);
  assert.equal(result.verdicts[0].status, 'not_met');
});

test('a wrap-up during the check stops it and writes up', async (t) => {
  const { root, result } = await run(t, { task: 'task: checker stalls', report: false }, undefined, {
    attempt: { wrapUpAt: new Date(Date.now() + 400).toISOString() }
  });
  assert.equal(result.status, 'unmet');
  assert.equal(result.wrapUp.reason, 'time');
  assert.equal(result.verdicts, undefined);
  assert.equal(result.message, 'The time limit was near; wrapped up, before a check found it done');
  const prompts = (await transcript(root, result.sessionKey)).filter((entry) => entry.kind === 'prompt');
  assert.match(prompts.at(-1).prompt[0].text, /^This run's time is almost up\./);
});

test('a continued task is told what the last check found', async (t) => {
  const context = await setup(t, { task: 'task: never done', report: false, maxRounds: 1 });
  const first = await attempt(context);
  assert.equal(first.result.status, 'unmet');
  await attempt(context, undefined, { number: 2 });
  const prompts = (await transcript(context.root, first.result.sessionKey)).filter((entry) => entry.kind === 'prompt');
  const continuation = prompts.find((entry) => entry.prompt[0].text.startsWith('This `codeflower task` run continues'));
  assert.match(continuation.prompt[0].text, /before the task was done: Still not done after 1 rounds; wrapped up\. The last check found: figure 1 is missing[^\n]*\n\nThe last check found:\n\n- figure 1 is missing/);
});
