import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { terminalAuthCommand } from './agents.js';
import { readCodexLimits } from './codex-limits.js';
import { describeLeftOut, failedMcpServers, mcpServersFor } from './mcp.js';
import { agentEnvironment, createRecorder, endChild } from './server.js';
import { createSessionInfo } from './session-info.js';
import { createSessionStore, readJson, sessionKey, writeJsonAtomically } from './sessions.js';
import { createUsage, dshTokens } from './usage.js';
import { createSubagentSettings, mergeMeta, settingsEffects } from './subagents/settings.js';
import { createSubagentTracker } from './subagents/tracker.js';
import {
  changedPaths,
  describeReport,
  feedbackPrompt,
  impossibleClaim,
  listFolder,
  parseVerdict,
  readProgress,
  rejectOption,
  rejectsWrite,
  snapshot,
  verifyBrief,
  watchedFolders
} from './verify.js';

// A task runs the agent without VS Code: the runner is its ACP client. It
// gives the agent the task, answers what a user would (permissions allowed,
// questions declined), and after each round has the work checked: by a fresh
// session of the same agent that looks at the results (verify.js), or with
// `verify: self` by asking the agent itself. The loop is the runner's, the
// same for every agent; the agent's own /goal is used only when asked for.

export const EXIT_CODES = { completed: 0, failed: 1, unmet: 2, not_signed_in: 3, cancelled: 130 };

const DEFAULT_ROUNDS = 3;
// How long the verifier may take for one check.
const VERIFY_TURN_MS = 10 * 60_000;
const VERDICT_REMINDER = 'Answer with the verdict line alone now: GOAL_VERDICT: met | not_met | impossible';
// The app stops the sandbox 15 s after asking; the turn's end must be recorded before.
const CANCEL_GRACE_MS = 8_000;
const STATUS_PATTERN = /TASK_STATUS:\s*(complete|incomplete|impossible)\b[\s:—–-]*(.*)/i;
const AUTH_INITIALIZE_ID = 'task-auth-initialize';
const METHOD_NOT_FOUND = -32601;
const CONTINUATIONS = {
  restart: 'Starting over: the earlier attempt stopped before it started a session',
  interrupted: 'Continuing the session after an interruption',
  error: 'Continuing the session after an error',
  unmet: 'Continuing the session: the task was not done',
  completed: 'Continuing the finished session'
};

export const STATUS_PROMPT = [
  'Before this run ends: is the task completely done?',
  'Answer with exactly one line and do nothing else:',
  'TASK_STATUS: complete | incomplete | impossible — one sentence why'
].join('\n');

const SECTION_PATTERN = /\{\{([#^])(\w+)\}\}([\s\S]*?)\{\{\/\2\}\}/g;

/**
 * Fills a template: {{#name}}…{{/name}} is kept only when the value is set,
 * {{^name}}…{{/name}} only when it is not, and {{name}} is replaced by it.
 * Values are inserted last, so their text is never read as a template.
 */
export function renderTemplate(template, values) {
  let text = template;
  for (let previous; previous !== text; ) {
    previous = text;
    text = text.replace(SECTION_PATTERN, (_, kind, name, body) => ((kind === '#') === Boolean(values[name]) ? body : ''));
  }
  return text
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\{\{(\w+)\}\}/g, (placeholder, name) => (name in values ? String(values[name] ?? '') : placeholder))
    .trim();
}

/** The task instructions for a run, with or without the report part. */
export function renderInstructions(template, { output, report }) {
  return renderTemplate(template, { output, report });
}

/**
 * Why a task's session is continued, from how the attempt before ended:
 * restart when no session was ever started, interrupted when the attempt
 * was stopped or killed before it recorded a result.
 */
export function continuationKind(session, previous) {
  if (!session) return 'restart';
  switch (previous?.status) {
    case 'completed':
      return 'completed';
    case 'unmet':
      return 'unmet';
    case 'failed':
    case 'not_signed_in':
      return 'error';
    default:
      return 'interrupted';
  }
}

/** The first prompt of a continued session: why it continues, the task, and the instructions again. */
export function continuationPrompt(template, { kind, task, followUp, message, instructions }) {
  return renderTemplate(template, {
    interrupted: kind === 'interrupted',
    error: kind === 'error',
    unmet: kind === 'unmet',
    completed: kind === 'completed',
    followUp: followUp ?? '',
    message: message || 'no reason was recorded.',
    task: task.task.trim(),
    output: task.output,
    report: task.report,
    instructions
  });
}

/** What the agent is told when the run wraps up (time, rounds, or interrupted). */
export function wrapUpPrompt(template, task, reason) {
  return renderTemplate(template, {
    time: reason === 'time',
    rounds: reason === 'rounds',
    interrupt: reason === 'interrupt',
    output: task.output,
    report: task.report
  });
}

/** The last TASK_STATUS line of an answer, or `unknown`. */
export function parseStatus(text) {
  const lines = text.split('\n').filter((line) => STATUS_PATTERN.test(line));
  const match = lines.length ? STATUS_PATTERN.exec(lines.at(-1)) : null;
  if (!match) return { status: 'unknown', reason: text.trim().slice(0, 300) };
  return { status: match[1].toLowerCase(), reason: match[2].trim() };
}

function reportPath(task) {
  return join(task.output, 'report.html');
}

/** What the agent is asked first: its goal when it has one, else the task itself. */
export function firstPrompt(task, { goal, instructions, systemPrompt }) {
  const done = task.report ? `\n\nDone only when a finalized storyteller report of the work is at ${reportPath(task)}.` : '';
  const condition = `${task.task.trim()}${done}`;
  if (goal && condition.length <= goal.maxLength) return { text: `/goal ${condition}`, goal: true };
  const preface = systemPrompt ? '' : `${instructions}\n\n# The task\n\n`;
  return { text: `${preface}${condition}`, goal: false };
}

/**
 * The session settings a task asks for: the model and effort by their
 * category, which all three agents share, and others by their id.
 */
export function requestedSettings(task) {
  const wanted = [];
  if (task.model) wanted.push({ category: 'model', flag: '--model', value: task.model });
  if (task.effort) wanted.push({ category: 'thought_level', flag: '--effort', value: task.effort });
  for (const [id, value] of Object.entries(task.options ?? {})) wanted.push({ id, flag: `--option ${id}`, value });
  return wanted;
}

// A select option's values, also inside groups (dsh groups models by provider).
function choices(option) {
  return (option.options ?? []).flatMap((choice) => choice.options ?? [choice]);
}

// How a value is named on the command line: dsh's are [provider, model].
function valueName(value) {
  return Array.isArray(value) ? String(value.at(-1)) : String(value);
}

/** The choice of a config option that a command-line value names, if any. */
export function findChoice(option, wanted) {
  const name = wanted.toLowerCase();
  return choices(option).find((choice) =>
    [valueName(choice.value), Array.isArray(choice.value) ? choice.value.join('/') : '', choice.name ?? ''].some(
      (candidate) => candidate.toLowerCase() === name
    )
  );
}

/** The model, effort and other settings a session runs with, by name. */
export function currentSettings(configOptions, ids = []) {
  const settings = {};
  for (const option of configOptions) {
    const key = option.category === 'model' ? 'model' : option.category === 'thought_level' ? 'effort' : option.id;
    if (key === 'model' || key === 'effort' || ids.includes(option.id)) settings[key] = valueName(option.currentValue);
  }
  return settings;
}

// The first line of findings, for a message: a heading that ends in a colon
// takes the line after it along.
export function firstLine(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((line) => line.replace(/\*\*|__|`/g, '').trim().replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean);
  const [first = '', second] = lines;
  return (first.endsWith(':') && second ? `${first} ${second}` : first).slice(0, 300);
}

/** What a continued task is told about how its last attempt ended: the last check's findings when it had one. */
export function previousMessage(previous) {
  const verdict = previous?.verdicts?.at(-1);
  if (verdict?.status === 'not_met' && verdict.findings) return `${previous.message ?? ''}\n\nThe last check found:\n\n${verdict.findings}`.trim();
  return previous?.message;
}

function continuePrompt(first, reason) {
  if (first.goal) return first.text;
  return `The task is not done yet${reason ? ` (${reason})` : ''}. Continue working on it until it is.`;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function terminalAuthMethod(method) {
  return Boolean(method?._meta?.['terminal-auth']) || method?.type === 'terminal';
}

async function initializeForSignIn(agent, environment, workspace, signal) {
  const command = await agent.command();
  const child = spawn(command[0], command.slice(1), {
    env: agentEnvironment(environment, agent.env),
    cwd: workspace,
    stdio: ['pipe', 'pipe', 'inherit']
  });
  let buffer = '';
  let initialized = false;
  let resolveResponse;
  let rejectResponse;
  const response = new Promise((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const onAbort = () => rejectResponse(new Error('Sign-in was interrupted.'));
  child.once('error', rejectResponse);
  child.once('close', (code, sig) => {
    if (!initialized) {
      rejectResponse(new Error(`${command[0]} exited before reporting sign-in methods (${sig ?? `status ${code}`})`));
    }
  });
  child.stdin.once('error', rejectResponse);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const frame = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!frame) continue;
      let message;
      try {
        message = JSON.parse(frame);
      } catch (error) {
        rejectResponse(new Error(`Invalid ACP frame while checking sign-in methods: ${error.message}`));
        return;
      }
      if (message.id !== AUTH_INITIALIZE_ID || message.method !== undefined) continue;
      initialized = true;
      if (message.error) {
        rejectResponse(new Error(message.error.message ?? 'The agent could not initialize for sign-in.'));
      } else {
        resolveResponse(message.result ?? {});
      }
    }
  });

  const abort = new Promise((_, reject) => {
    if (signal?.aborted) reject(new Error('Sign-in was interrupted.'));
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: AUTH_INITIALIZE_ID,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            auth: { terminal: true },
            _meta: { 'terminal-auth': true }
          },
          clientInfo: { name: 'codeflower-task-sign-in', version: '1' }
        }
      })}\n`
    );
    return await Promise.race([response, abort]);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    endChild(child);
    let timer;
    await Promise.race([closed, new Promise((resolve) => (timer = setTimeout(resolve, 6000)))]);
    clearTimeout(timer);
  }
}

async function runTerminalSignIn(command, { agent, environment, workspace, ptyHelper, input, out, signal }) {
  if (!Array.isArray(ptyHelper) || ptyHelper.length === 0) {
    throw new Error('This task runner cannot open a terminal for sign-in.');
  }
  const child = spawn(ptyHelper[0], [...ptyHelper.slice(1), ...command], {
    env: agentEnvironment(environment, agent.env),
    cwd: workspace,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const forwardInput = (data) => {
    if (child.stdin.writable) child.stdin.write(data);
  };
  const endInput = () => {
    if (child.stdin.writable) child.stdin.end();
  };
  const forwardOutput = (data) => out.write(data.toString());
  child.stdout.on('data', forwardOutput);
  child.stderr.on('data', forwardOutput);
  input.on('data', forwardInput);
  input.once('end', endInput);
  input.once('close', endInput);
  input.resume();
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.once('close', (code, sig) => resolve({ code, signal: sig }));
  });
  const onAbort = () => endChild(child);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await finished;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    input.removeListener('data', forwardInput);
    input.removeListener('end', endInput);
    input.removeListener('close', endInput);
    input.pause();
    endChild(child);
  }
}

/** Runs `storyteller check` on the report, if it is there. */
function checkReport(path, environment) {
  const storyteller = join(environment.VIRTUAL_ENV ?? '/codeflower-state/env/venv', 'bin', 'storyteller');
  return new Promise((resolve) => {
    const child = spawn(storyteller, ['check', path], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.once('error', (error) => resolve({ ok: false, output: error.message }));
    child.once('close', (code) => resolve({ ok: code === 0, output: output.trim() }));
  });
}

// The most permissive option the agent offers: nobody is there to choose.
function allowOption(options = []) {
  return (
    options.find((option) => option.kind === 'allow_always') ??
    options.find((option) => option.kind === 'allow_once') ??
    options[0]
  );
}

/** One line of progress for an update, or undefined. */
function describeUpdate(update) {
  switch (update?.sessionUpdate) {
    case 'agent_message_chunk':
      return update.content?.type === 'text' ? { type: 'text', text: update.content.text } : undefined;
    case 'tool_call':
      return { type: 'tool', title: update.title ?? update.kind ?? 'tool' };
    case 'plan':
      return { type: 'plan', entries: (update.entries ?? []).map((entry) => entry.content) };
    default:
      return undefined;
  }
}

// The settings an attempt may change for itself.
const ATTEMPT_SETTINGS = ['maxRounds', 'model', 'effort', 'options', 'progress', 'verify', 'nativeGoal'];

/**
 * Reads what one attempt at a task needs from the task's folder:
 *
 *   tasks/<id>/task.json               the task, written once by the app
 *   tasks/<id>/session.json            its session, once one was started
 *   tasks/<id>/attempts/<n>/attempt.json   this attempt's follow-up and settings
 *   tasks/<id>/attempts/<n>/result.json    how it ended
 */
export async function readAttempt(attemptFile) {
  const directory = resolve(dirname(attemptFile), '..', '..');
  const attempt = JSON.parse(await readFile(attemptFile, 'utf8'));
  if (!Number.isInteger(attempt.attempt) || attempt.attempt < 1) {
    throw new Error(`${attemptFile} has no attempt number`);
  }
  const task = JSON.parse(await readFile(join(directory, 'task.json'), 'utf8'));
  for (const key of ATTEMPT_SETTINGS) {
    if (attempt[key] !== undefined && attempt[key] !== '') task[key] = attempt[key];
  }
  const previous =
    attempt.attempt > 1 ? await readJson(join(directory, 'attempts', String(attempt.attempt - 1), 'result.json')) : undefined;
  return {
    task,
    attempt,
    sessionFile: join(directory, 'session.json'),
    session: await readJson(join(directory, 'session.json')),
    previous,
    resultFile: join(dirname(attemptFile), 'result.json')
  };
}

/**
 * Runs one attempt at a task to its end and returns its result; the result is
 * also written next to the attempt file as result.json. The first attempt
 * starts a session; later ones continue it, or start it when none was.
 */
export async function runTask({
  agentName,
  agent,
  attemptFile,
  sessionsDirectory,
  instanceId,
  workspace,
  templates,
  environment = process.env,
  signal,
  wrapUpSignal,
  onWrapUp,
  out = process.stdout,
  authOut = process.stderr,
  input = process.stdin,
  interactive = false,
  ptyHelper,
  // MCP servers from the app's config (mcp.js).
  mcpServers = [],
  // The agent's own plugins (plugins.js).
  plugins,
  // How long the verifier may take for one check (tests make it short).
  verifyTimeoutMs = VERIFY_TURN_MS,
  log = (message) => process.stderr.write(`${message}\n`)
}) {
  const { task, attempt, sessionFile, session: saved, previous, resultFile } = await readAttempt(attemptFile);
  const followUp = typeof attempt.followUp === 'string' && attempt.followUp.trim() ? attempt.followUp.trim() : undefined;
  const kind = attempt.attempt > 1 ? continuationKind(saved, previous) : undefined;
  const attached = task.progress === 'json';
  const verifyMode = task.verify === 'self' ? 'self' : 'agent';
  const progressEvent = (type, fields = {}) => {
    if (attached) out.write(`${JSON.stringify({ codeflowerTask: true, type, ...fields })}\n`);
  };
  const writeProgress = (text) => {
    if (attached) progressEvent('text', { text });
    else out.write(text);
  };
  const usage = createUsage({
    costEstimate: agent.costEstimate === true,
    cumulativeTokens: agent.cumulativeTokens === true
  });
  const usageSnapshot = () => {
    const { sessions: _sessions, ...account } = usage.snapshot();
    return account;
  };
  const reportUsage = () => progressEvent('stats', { usage: usageSnapshot() });
  const startedAt = new Date().toISOString();
  const result = {
    status: 'failed',
    agent: agentName,
    attempt: attempt.attempt,
    ...(kind ? { continuation: { kind, followUp: Boolean(followUp) } } : {}),
    startedAt,
    rounds: 0
  };
  const finish = async (fields) => {
    Object.assign(result, fields, { usage: usageSnapshot(), endedAt: new Date().toISOString() });
    await writeJsonAtomically(resultFile, result);
    return result;
  };

  let cancelledByFile = false;
  const isCancelled = () => Boolean(signal?.aborted || cancelledByFile);

  if (!(await agent.signedIn())) {
    if (!interactive || !ptyHelper?.length) {
      return finish({
        status: 'not_signed_in',
        message: `${agent.label} is not signed in for this project. Run this task in a terminal to sign in, or sign in with "codeflower sandbox" before running it in batch.`
      });
    }
    try {
      const initialized = await initializeForSignIn(agent, environment, workspace, signal);
      const methods = (Array.isArray(initialized.authMethods) ? initialized.authMethods : []).filter(terminalAuthMethod);
      if (methods.length !== 1) {
        const detail = methods.length ? 'offers more than one terminal sign-in method' : 'offers no terminal sign-in method';
        return finish({
          status: 'not_signed_in',
          message: `${agent.label} ${detail}. Sign in with "codeflower sandbox" before running this task.`
        });
      }

      authOut.write(`\n${agent.label} is not signed in. Starting ${methods[0].name ?? methods[0].id}…\n`);
      const command = await terminalAuthCommand(agent, methods[0]);
      progressEvent('auth-start', { text: `Signing in to ${agent.label}…` });
      const finished = await runTerminalSignIn(command, {
        agent,
        environment,
        workspace,
        ptyHelper,
        input,
        out: authOut,
        signal
      });
      if (isCancelled()) {
        return finish({ status: 'cancelled', message: 'Sign-in was interrupted.' });
      }
      if (finished.code !== 0) {
        return finish({
          status: 'not_signed_in',
          message: `Sign-in ended ${finished.signal ? `after signal ${finished.signal}` : `with code ${finished.code ?? 128}`}.`
        });
      }
      if (!(await agent.signedIn())) {
        return finish({
          status: 'not_signed_in',
          message: `The sign-in command completed, but ${agent.label} is still not signed in for this project.`
        });
      }
      progressEvent('auth-end');
      authOut.write('Signed in. Starting the task…\n');
    } catch (error) {
      if (isCancelled()) {
        return finish({ status: 'cancelled', message: 'Sign-in was interrupted.' });
      }
      return finish({ status: 'failed', message: `Could not sign in to ${agent.label}: ${error.message}` });
    }
  }

  const instructions = renderInstructions(templates.instructions, task);
  const store = createSessionStore({ directory: sessionsDirectory, instanceId, harness: agentName, log });
  const recorder = createRecorder(store, log);
  const sessionInfo = createSessionInfo({ directory: environment.CODEFLOWER_SESSION_INFO_DIR, agent: agent.label, log });
  const command = await agent.command();
  const usageFd = agent.usageFd;
  const pluginEnvironment = (await plugins?.activate()) ?? {};
  // The project's subagent settings, as chats get them (subagents/settings.js).
  const subagentAdapter = agent.subagents;
  const subagentSettings = subagentAdapter
    ? await createSubagentSettings({ file: join(dirname(sessionsDirectory), 'subagents', `${agentName}.json`), log })
    : undefined;
  const subagentEffects = subagentSettings
    ? settingsEffects(subagentAdapter.spec.settings, subagentSettings.get(), { ...environment, ...agent.env })
    : { sessionMeta: {}, env: {} };
  const sessionMeta = mergeMeta(agent.sessionMeta, subagentEffects.sessionMeta);
  const child = spawn(command[0], command.slice(1), {
    env: agentEnvironment(environment, {
      ...agent.env,
      ...subagentEffects.env,
      ...pluginEnvironment,
      ...(usageFd ? { CODEFLOWER_USAGE_FD: String(usageFd) } : {})
    }),
    cwd: workspace,
    stdio: usageFd ? ['pipe', 'pipe', 'inherit', ...Array(usageFd - 3).fill('ignore'), 'pipe'] : ['pipe', 'pipe', 'inherit']
  });

  const calls = new Map();
  let nextId = 1;
  let sessionId;
  // The verifier's sessions, and the session whose turn runs now.
  const verifierSessions = new Set();
  let turnSession;
  const pendingUsageReports = [];
  const usageReport = (line) => {
    let report;
    try {
      report = JSON.parse(line);
    } catch (error) {
      log(`Invalid usage report from ${agentName}: ${error.message}`);
      return;
    }
    if (typeof report?.sessionId !== 'string') {
      log(`Invalid usage report from ${agentName}: missing sessionId`);
      return;
    }
    if (sessionId) usage.reported(verifierSessions.has(report.sessionId) ? report.sessionId : sessionId, dshTokens(report.usage));
    else pendingUsageReports.push(report);
  };
  if (usageFd) {
    child.stdio[usageFd].on('error', () => {});
    createInterface({ input: child.stdio[usageFd] }).on('line', usageReport);
  }
  const applyPendingUsageReports = () => {
    for (const report of pendingUsageReports.splice(0)) usage.reported(sessionId, dshTokens(report.usage));
  };

  let limitsReading;
  let limitsReadAt = 0;
  // The login's limits, for the agents whose limits come no other way: Codex's
  // from a separate app-server, Copilot's from a separate headless process.
  const readLimits = agent.readLimits
    ? () => agent.readLimits({ env: agentEnvironment(environment, agent.env) }).then((result) => usage.accountLimits(result))
    : agent.limitsCommand
      ? () =>
          readCodexLimits(agent.limitsCommand(), agentEnvironment(environment, agent.env)).then((response) =>
            usage.codexRateLimits(response)
          )
      : undefined;
  const refreshLimits = () => {
    if (!readLimits || usage.authKind === 'api_key' || limitsReading) return;
    if (Date.now() - limitsReadAt < 60_000) return;
    limitsReadAt = Date.now();
    limitsReading = readLimits()
      .then(() => reportUsage())
      .catch((error) => log(`Could not read ${agent.label}'s rate limits: ${error.message}`))
      .finally(() => {
        limitsReading = undefined;
      });
  };

  let turnText = '';
  let ended;
  const agentEnded = new Promise((resolve) => (ended = resolve));
  child.once('error', (error) => ended(error));
  child.once('close', (code, sig) => ended(new Error(`${agentName} exited (${sig ?? `status ${code}`})`)));

  const write = (message) => {
    recorder.fromClient(message);
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  // `record: false` keeps a request out of the recorder: a verifier's session
  // start, which is recorded as a child of the task's session instead.
  const call = (method, params, { record = true } = {}) => {
    const id = `task-${nextId++}`;
    const reply = new Promise((resolve, reject) => calls.set(id, { resolve, reject }));
    const message = { jsonrpc: '2.0', id, method, params };
    if (record) write(message);
    else if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
    return Promise.race([reply, agentEnded.then((error) => Promise.reject(error))]);
  };

  const answer = (message) => {
    if (message.method === 'session/request_permission') {
      const title = message.params?.toolCall?.title;
      // The verifier checks; it does not change files, where the agent asks.
      if (verifierSessions.has(message.params?.sessionId) && rejectsWrite(message.params?.toolCall)) {
        const refusal = rejectOption(message.params?.options);
        writeProgress(`  (refused to the check: ${title ?? message.params?.toolCall?.kind})\n`);
        return refusal ? { outcome: { outcome: 'selected', optionId: refusal.optionId } } : { outcome: { outcome: 'cancelled' } };
      }
      const option = allowOption(message.params?.options);
      if (title) writeProgress(`  (allowed: ${title})\n`);
      return option
        ? { outcome: { outcome: 'selected', optionId: option.optionId } }
        : { outcome: { outcome: 'cancelled' } };
    }
    if (message.method === 'elicitation/create') {
      writeProgress('  (question declined: nobody is there to answer)\n');
      return { action: 'decline' };
    }
    return undefined;
  };

  // The task's subagents, recorded as chats of their own beside it, as the
  // bridge does for chats; only the task's own updates make its answer.
  const subagents = createSubagentTracker({
    onChange: (summary) =>
      void recorder.setSubagent(summary.sessionId, {
        ...summary,
        key: sessionKey(agentName, summary.sessionId),
        parentKey: sessionKey(agentName, summary.parentId)
      })
  });

  // A loaded session's history comes back as updates: it is recorded already.
  let replaying = false;
  const fromAgent = (message) => {
    if (replaying && message.method === 'session/update') return;
    if (message.method === 'session/update' && typeof message.params?.sessionId === 'string') {
      const translated = subagentAdapter?.translate(message.params.update, message.params.sessionId);
      for (const { sessionId: target, update } of translated ?? [{ sessionId: message.params.sessionId, update: message.params.update }]) {
        subagents.observe(target, update);
        if (update?.sessionUpdate === 'subagent_update' && typeof update.sessionId === 'string') void recorder.openChild(update.sessionId, target);
        relayUpdate({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: target, update } });
      }
      return;
    }
    relayUpdate(message);
  };
  const relayUpdate = (message) => {
    recorder.fromAgent(message);
    if (message.method === undefined) {
      const pending = calls.get(message.id);
      if (!pending) return;
      calls.delete(message.id);
      if (message.error) {
        pending.reject(Object.assign(new Error(message.error.message ?? 'ACP error'), { code: message.error.code, data: message.error.data }));
      }
      else pending.resolve(message.result);
      return;
    }
    if (message.method === 'session/update') {
      const target = message.params?.sessionId;
      if (target !== (turnSession ?? sessionId)) return;
      const update = message.params?.update;
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        turnText += update.content.text;
      }
      if (update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
        sessionInfo.settings(target, { configOptions: update.configOptions });
      }
      if (update?.sessionUpdate === 'usage_update') {
        usage.update(target, update);
        reportUsage();
      }
      const progress = describeUpdate(update);
      if (progress) {
        if (attached) progressEvent(progress.type, progress);
        else if (progress.type === 'text') out.write(progress.text);
        else if (progress.type === 'tool') out.write(`\n▸ ${progress.title}\n`);
        else out.write(`\n▸ plan: ${progress.entries.join(' · ')}\n`);
      }
      return;
    }
    if (message.method === '_auth/status_update') {
      usage.auth(message.params?.authStatus);
      reportUsage();
      return;
    }
    if (message.method === '_claude/sdkMessage' && message.params?.message?.type === 'rate_limit_event') {
      usage.claudeRateLimit(message.params.message.rate_limit_info);
      reportUsage();
      return;
    }
    if (message.id !== undefined) {
      const response = answer(message);
      write(
        response === undefined
          ? { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }
          : { jsonrpc: '2.0', id: message.id, result: response }
      );
    }
  };

  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const frame = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!frame) continue;
      try {
        fromAgent(JSON.parse(frame));
      } catch (error) {
        log(`Invalid ACP frame from ${agentName}: ${error.message}`);
      }
    }
  });


  // Runs one turn, in the task's session or a verifier's (`session`). A cancel,
  // by the signal, for the wrap-up or at `timeoutMs`, asks the agent to stop
  // and waits a little for the turn's end, so the transcript records it.
  let interruptTurn;
  const prompt = async (text, phase, { session = sessionId, header, timeoutMs } = {}) => {
    turnText = '';
    if (isCancelled()) return { stopReason: 'cancelled', text: '' };
    if (attached) {
      progressEvent('phase', { phase });
    } else {
      out.write(`\n━━ ${header ?? text.split('\n')[0].slice(0, 120)}\n`);
    }
    turnSession = session;
    sessionInfo.turn(session, true);
    const turn = call('session/prompt', { sessionId: session, prompt: [{ type: 'text', text }] });
    let timer;
    let deadline;
    let timedOut = false;
    const stopped = new Promise((resolve) => {
      interruptTurn = () => {
        interruptTurn = undefined;
        write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: session } });
        timer = setTimeout(resolve, CANCEL_GRACE_MS, { stopReason: 'cancelled' });
      };
    });
    if (timeoutMs) {
      deadline = setTimeout(() => {
        timedOut = true;
        interruptTurn?.();
      }, timeoutMs);
    }
    const onAbort = () => interruptTurn?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const done = await Promise.race([turn, stopped]);
      if (done && done.stopReason !== 'cancelled') {
        usage.turnEnded(session, done);
        reportUsage();
        refreshLimits();
      }
      return { stopReason: done?.stopReason ?? null, text: turnText, timedOut };
    } finally {
      interruptTurn = undefined;
      turnSession = undefined;
      sessionInfo.turn(session, false);
      clearTimeout(timer);
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      writeProgress('\n');
    }
  };

  // Set when the run is wrapping up: its time is almost up, its rounds are, or interrupted.
  let wrapUp;
  let wrapUpTimer;
  let settled;

  const triggerWrapUp = (reason = 'interrupt') => {
    if (wrapUp) return;
    wrapUp = { reason, at: new Date().toISOString() };
    onWrapUp?.(reason);
    interruptTurn?.();
  };

  if (wrapUpSignal) {
    if (wrapUpSignal.aborted) triggerWrapUp('interrupt');
    else wrapUpSignal.addEventListener('abort', () => triggerWrapUp('interrupt'), { once: true });
  }

  const attemptDir = dirname(attemptFile);
  const wrapUpTriggerFile = join(attemptDir, 'wrap-up');
  const cancelTriggerFile = join(attemptDir, 'cancel');

  const checkTriggers = async () => {
    if (await exists(cancelTriggerFile)) {
      cancelledByFile = true;
      interruptTurn?.();
      return;
    }
    if (!wrapUp && (await exists(wrapUpTriggerFile))) {
      let reason = 'interrupt';
      try {
        const content = (await readFile(wrapUpTriggerFile, 'utf8')).trim();
        if (content) reason = content;
      } catch {}
      triggerWrapUp(reason);
    }
  };
  const triggerInterval = setInterval(checkTriggers, 200);

  const settle = (fields) => (settled ??= close(fields));
  const close = async (fields) => {
    clearInterval(triggerInterval);
    clearTimeout(wrapUpTimer);
    await limitsReading;
    await recorder.flush().catch(() => {});
    await recorder.closeAll();
    await recorder.flush().catch(() => {});
    await sessionInfo.flush();
    endChild(child);
    if (sessionId) fields.sessionKey = sessionKey(agentName, sessionId);
    if (wrapUp) fields.wrapUp = wrapUp;
    return finish(fields);
  };
  const cancelled = (stopReason) => settle({ status: 'cancelled', ...(stopReason ? { stopReason } : {}) });
  // Whether this run set the agent's own goal, and the last check's verdict.
  let goalSet = false;
  let lastVerdict;

  // The report, if the task wants one: whether it is there and, when
  // `check`, whether it passes `storyteller check`.
  const reportState = async (check) => {
    if (!task.report) return undefined;
    const report = { path: reportPath(task), exists: await exists(reportPath(task)) };
    if (report.exists && check) {
      const checked = await checkReport(report.path, environment);
      Object.assign(report, { checked: checked.ok, check: checked.output });
    }
    return report;
  };

  // `verify: self`: asks the agent whether the task is done and checks its
  // report. The report is also checked on the last turn, to say how far it got.
  const evaluate = async (last) => {
    const check = await prompt(STATUS_PROMPT, 'Checking completion');
    if (isCancelled() || check.stopReason === 'cancelled') return { cancelled: true, stopReason: check.stopReason };
    let { status, reason } = parseStatus(check.text);
    const report = await reportState(false);
    if (status === 'complete' && report && !report.exists) {
      status = 'incomplete';
      reason = `there is no report at ${report.path}`;
    }
    if (report?.exists && (status === 'complete' || status === 'impossible' || last)) {
      Object.assign(report, await reportState(true));
      if (status === 'complete' && !report.checked) {
        status = 'incomplete';
        reason = `storyteller check failed${report.check ? `: ${report.check}` : ''}`;
      }
    }
    return { status, reason, report };
  };

  // The last turn of a run that has to stop: the agent writes up what there is.
  const wrapUpAndSettle = async (reason) => {
    wrapUp ??= { reason: reason ?? 'interrupt', at: new Date().toISOString() };
    onWrapUp?.(wrapUp.reason);
    if (attached) progressEvent('wrap-up', { reason: wrapUp.reason });
    else out.write(`\n━━ wrapping up: ${wrapUp.reason === 'time' ? 'the time is almost up' : wrapUp.reason === 'interrupt' ? 'interrupted' : 'out of rounds'}\n`);
    // A goal the agent still pursues would send it back to work after the
    // wrap-up's turn, against the wrap-up's "no new work": clear it first
    // where the agent can (a continued session may hold an earlier one).
    if (agent.goal?.clear && (goalSet || saved)) {
      const cleared = await prompt(agent.goal.clear, 'Wrapping up');
      if (isCancelled() || cleared.stopReason === 'cancelled') return await cancelled(cleared.stopReason);
    }
    const work = await prompt(wrapUpPrompt(templates.wrapUp, task, wrapUp.reason), 'Wrapping up');
    if (isCancelled() || work.stopReason === 'cancelled') return await cancelled(work.stopReason);
    if (work.stopReason !== 'end_turn') {
      return await settle({ status: 'failed', stopReason: work.stopReason, message: `The agent stopped: ${work.stopReason}` });
    }
    const limit = wrapUp.reason === 'time' ? 'The time limit was near' : wrapUp.reason === 'interrupt' ? 'Interrupted' : `Still not done after ${result.rounds} rounds`;
    if (verifyMode === 'agent') {
      // Not checked again: the wrap-up writes up what there is, it does not finish the task.
      const report = await reportState(true);
      const missing = lastVerdict?.status === 'not_met' ? firstLine(lastVerdict.findings) : undefined;
      return await settle({
        status: 'unmet',
        stopReason: work.stopReason,
        message: `${limit}; wrapped up${missing ? `. The last check found: ${missing}` : ', before a check found it done'}`,
        ...(report ? { report } : {})
      });
    }
    const outcome = await evaluate(true);
    if (outcome.cancelled) return await cancelled(outcome.stopReason);
    return await settle({
      status: outcome.status === 'complete' ? 'completed' : 'unmet',
      stopReason: work.stopReason,
      message: outcome.status === 'complete' ? outcome.reason : `${limit}; wrapped up: ${outcome.reason}`,
      ...(outcome.report ? { report: outcome.report } : {})
    });
  };

  try {
    const answered = await call('initialize', {
      protocolVersion: 1,
      // A task runs unattended: an agent that tells people from automation
      // (Copilot) hears so from its taskClientCapabilities.
      clientCapabilities: mergeMeta(
        {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...subagentAdapter?.clientCapabilities
        },
        agent.taskClientCapabilities
      ),
      clientInfo: { name: 'codeflower-task', version: '1' }
    });
    // With the agent's own corrections, as windows get it (index.js's adjustResult).
    const initialized = agent.adjustResult?.(answered) ?? answered;
    sessionInfo.reported(initialized?.agentInfo);
    const closesSessions = Boolean(initialized?.agentCapabilities?.sessionCapabilities?.close);
    const systemPrompt = Boolean(initialized?.agentCapabilities?.sessionCapabilities?.systemPrompt);
    const mcp = mcpServersFor(mcpServers, initialized, { path: agentEnvironment(environment, agent.env).PATH, workspace });
    if (mcp.skipped.length) log(`MCP servers left out for ${agent.label}: ${describeLeftOut(mcp.skipped)}`);
    agent.useMcpServers?.(mcp.servers);
    // A session start that fails on an MCP server (dsh) is tried again without
    // it, as the bridge does for chats.
    const startSession = async (method, params, options) => {
      for (;;) {
        try {
          return await call(method, { ...params, mcpServers: mcp.servers }, options);
        } catch (error) {
          const failed = failedMcpServers(error, mcp.servers);
          if (!failed.length) throw error;
          mcp.servers = mcp.servers.filter((server) => !failed.includes(server.name));
          log(`MCP server${failed.length > 1 ? 's' : ''} ${failed.join(', ')} did not start in ${agent.label}; the task goes on without`);
          writeProgress(`  (MCP server ${failed.join(', ')} did not start; going on without it)\n`);
        }
      }
    };
    const authKind = await agent.authKind?.();
    usage.guessAuth(authKind);

    let session;
    if (saved) {
      // A later attempt: the same session, never a new one in its place.
      if (saved.agent !== agentName) {
        return await settle({ status: 'failed', message: `The task's session belongs to ${saved.agent}, not ${agentName}.` });
      }
      const holder = await store.foreignLease(saved.nativeSessionId);
      if (holder) {
        return await settle({
          status: 'failed',
          message: `The task's session is open on another worker (${holder.instanceId}). Close its chat in VS Code, or wait for the other run to end, then continue the task again.`
        });
      }
      sessionId = saved.nativeSessionId;
      const params = {
        sessionId,
        cwd: saved.cwd ?? workspace,
        ...(Object.keys(sessionMeta).length ? { _meta: sessionMeta } : {})
      };
      replaying = true;
      try {
        try {
          session = await startSession('session/resume', params);
        } catch (error) {
          if (error.code !== METHOD_NOT_FOUND) throw error;
          session = await startSession('session/load', params);
        }
      } catch (error) {
        return await settle({ status: 'failed', message: `${agent.label} could not continue the task's session: ${error.message}` });
      } finally {
        replaying = false;
      }
      session ??= {};
    } else {
      session = await startSession('session/new', {
        cwd: workspace,
        ...(Object.keys(sessionMeta).length ? { _meta: sessionMeta } : {}),
        ...(systemPrompt ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: instructions }] } } : {})
      });
      sessionId = session.sessionId;
      // Before any work: a later attempt continues this session, and without
      // this file knows that no work was asked for.
      try {
        await writeJsonAtomically(sessionFile, {
          agent: agentName,
          nativeSessionId: sessionId,
          sessionKey: sessionKey(agentName, sessionId),
          cwd: workspace,
          attempt: attempt.attempt,
          createdAt: new Date().toISOString()
        });
      } catch (error) {
        return await settle({ status: 'failed', message: `Could not record the task's session: ${error.message}` });
      }
    }
    usage.opened(sessionId);
    applyPendingUsageReports();
    reportUsage();
    refreshLimits();

    // The model first: it can change which efforts there are. An error names
    // the setting the agent does not offer.
    const wanted = requestedSettings(task);
    const applySettings = async (target, options) => {
      let configOptions = options ?? [];
      for (const want of wanted) {
        const option = configOptions.find((candidate) =>
          want.id ? candidate.id === want.id : candidate.category === want.category
        );
        if (!option) {
          const what = want.id
            ? `setting ${want.id} (it has ${configOptions.map((candidate) => candidate.id).join(', ') || 'none'})`
            : want.category === 'model'
              ? 'model choice'
              : 'effort setting';
          return { error: `${want.flag}: ${agent.label} has no ${what}` };
        }
        const choice = findChoice(option, want.value);
        if (!choice) {
          const offered = choices(option).map((candidate) => valueName(candidate.value)).join(', ');
          return { error: `${want.flag} ${want.value}: ${agent.label} offers ${offered}` };
        }
        const updated = await call('session/set_config_option', { sessionId: target, configId: option.id, value: choice.value });
        configOptions = updated?.configOptions ?? configOptions;
      }
      return { configOptions };
    };
    const applied = await applySettings(sessionId, session.configOptions);
    if (applied.error) return await settle({ status: 'failed', message: applied.error });
    const { configOptions } = applied;
    sessionInfo.settings(sessionId, { configOptions, models: session.models });
    result.settings = currentSettings(
      configOptions,
      wanted.filter((want) => want.id).map((want) => want.id)
    );
    const described = Object.entries(result.settings).map(([key, value]) => `${key} ${value}`).join(' · ');
    if (attached) progressEvent('settings', { settings: result.settings });
    else if (described) out.write(`${described}\n`);

    // The agent's own goal only when asked for: the runner's loop is the same for every agent.
    if (task.nativeGoal && !agent.goal) {
      return await settle({ status: 'failed', message: `--native-goal: ${agent.label} has no /goal command` });
    }
    const goal = task.nativeGoal ? agent.goal : undefined;

    // A continued session is told why it continues; later rounds go back to the
    // goal, which is the follow-up when there is one.
    let first;
    let next;
    if (saved) {
      first = firstPrompt(followUp ? { ...task, task: followUp } : task, { goal, instructions, systemPrompt: true });
      next = continuationPrompt(templates.continue, { kind, task, followUp, message: previousMessage(previous), instructions });
    } else {
      const asked = followUp ? { ...task, task: `${task.task.trim()}\n\n# Follow-up request from the user\n\n${followUp}` } : task;
      first = firstPrompt(asked, { goal, instructions, systemPrompt });
      next = first.text;
      goalSet = first.goal;
      if (goal && !first.goal) log('The task is too long for a goal; it runs as a plain prompt.');
    }
    if (kind) {
      if (attached) progressEvent('continuation', { kind, followUp: Boolean(followUp) });
      else out.write(`${CONTINUATIONS[kind]}${followUp ? ', with a follow-up' : ''}\n`);
    }

    const wrapUpAt = Date.parse(attempt.wrapUpAt ?? '');
    if (Number.isFinite(wrapUpAt)) {
      wrapUpTimer = setTimeout(() => {
        triggerWrapUp('time');
      }, Math.max(0, wrapUpAt - Date.now()));
    }

    const rounds = Number.isInteger(task.maxRounds) && task.maxRounds > 0 ? task.maxRounds : DEFAULT_ROUNDS;
    const folders = watchedFolders(task);

    // One check by a fresh session of the agent: its text, its session's key,
    // or why it has none. Recorded as a child of the task's session.
    const runVerifier = async (round, brief) => {
      let verifier;
      try {
        verifier = await startSession(
          'session/new',
          { cwd: workspace, ...(Object.keys(sessionMeta).length ? { _meta: sessionMeta } : {}) },
          { record: false }
        );
      } catch (error) {
        return { error: `${agent.label} could not start a session for the check: ${error.message}` };
      }
      const id = verifier.sessionId;
      verifierSessions.add(id);
      const key = sessionKey(agentName, id);
      const startedAt = new Date().toISOString();
      const summary = (fields) => ({
        sessionId: id,
        parentId: sessionId,
        key,
        parentKey: sessionKey(agentName, sessionId),
        title: `Check after round ${round}`,
        description: 'Checks whether the task is done',
        startedAt,
        ...fields
      });
      await recorder.openChild(id, sessionId);
      void recorder.setSubagent(id, summary({ state: 'running' }));
      usage.opened(id);
      const settings = await applySettings(id, verifier.configOptions);
      if (settings.error) log(`The check runs without the task's settings: ${settings.error}`);
      sessionInfo.settings(id, { configOptions: settings.configOptions ?? verifier.configOptions ?? [], models: verifier.models });
      const phase = `Round ${round}/${rounds} · checking`;
      let answer = await prompt(brief, phase, { session: id, header: `checking the work of round ${round}`, timeoutMs: verifyTimeoutMs });
      if (answer.stopReason === 'end_turn' && parseVerdict(answer.text).status === 'unknown') {
        const reminder = await prompt(VERDICT_REMINDER, phase, { session: id, header: 'asking the check for its verdict', timeoutMs: verifyTimeoutMs });
        answer = { ...reminder, text: `${answer.text}\n${reminder.text}` };
      }
      void recorder.setSubagent(
        id,
        summary({ state: answer.stopReason === 'end_turn' ? 'completed' : 'cancelled', endedAt: new Date().toISOString(), lastMessage: answer.text.slice(-500) })
      );
      // Done with: where the agent can, it lets go of the session's resources.
      if (closesSessions && !isCancelled()) {
        let timer;
        await Promise.race([
          call('session/close', { sessionId: id }).catch(() => {}),
          new Promise((resolve) => (timer = setTimeout(resolve, 5000)))
        ]);
        clearTimeout(timer);
      }
      return { ...answer, sessionKey: key };
    };

    // `verify: agent`: the report first, then the verifier, whose changes to
    // the watched folders make its verdict count for nothing.
    const verify = async (round, work) => {
      const claim = impossibleClaim(work.text);
      const report = await reportState(true);
      const verdict = { round, ...(claim ? { claim } : {}), ...(report ? { report } : {}) };
      if (!claim && report && (!report.exists || !report.checked)) {
        return { ...verdict, status: 'not_met', by: 'report', findings: describeReport(report) };
      }
      const brief = verifyBrief(templates.verify, renderTemplate, {
        task,
        followUp,
        lastMessage: work.text,
        progress: await readProgress(workspace),
        listing: await listFolder(task.output),
        report: describeReport(report),
        previous: lastVerdict?.status === 'not_met' ? lastVerdict.findings : undefined,
        folders
      });
      const tries = [];
      for (;;) {
        const before = await snapshot(folders);
        const answer = await runVerifier(round, brief);
        if (answer.error) return { ...verdict, status: 'not_met', by: 'error', findings: '', error: answer.error };
        if (isCancelled() || (answer.stopReason === 'cancelled' && !answer.timedOut)) {
          return { cancelled: true, stopReason: answer.stopReason };
        }
        const changed = changedPaths(before, await snapshot(folders));
        tries.push(answer.sessionKey);
        if (changed.length) {
          log(`The check changed ${changed.length} file(s): ${changed.slice(0, 5).join(', ')}`);
          writeProgress(`  (the check changed files, so it does not count: ${changed.slice(0, 3).join(', ')}${changed.length > 3 ? ', …' : ''})\n`);
          if (tries.length < 2) continue;
          return {
            ...verdict,
            status: 'not_met',
            by: 'changed',
            sessionKeys: tries,
            changed,
            findings: [
              'The check could not be completed: it changed these files, which it must not. Make sure they are as they should be:',
              ...changed.map((path) => `- ${path}`)
            ].join('\n')
          };
        }
        const parsed = answer.timedOut ? { status: 'unknown', findings: '' } : parseVerdict(answer.text);
        const record = { ...verdict, sessionKeys: tries, by: 'verifier', ...(answer.timedOut ? { timedOut: true } : {}) };
        if (parsed.status === 'impossible' && claim) return { ...record, status: 'impossible', findings: parsed.findings };
        if (parsed.status === 'met') {
          // A task that said it was impossible still needs its report.
          if (report && (!report.exists || !report.checked)) return { ...record, status: 'not_met', findings: describeReport(report) };
          return { ...record, status: 'met', findings: parsed.findings };
        }
        if (parsed.status === 'unknown') return { ...record, status: 'not_met', unparsed: true, findings: '' };
        return { ...record, status: 'not_met', findings: parsed.findings };
      }
    };

    for (let round = 1; ; round += 1) {
      if (wrapUp) return await wrapUpAndSettle(wrapUp.reason);
      result.rounds = round;
      const work = await prompt(next, `Round ${round}/${rounds} · working`);
      if (isCancelled()) return await cancelled(work.stopReason);
      if (work.stopReason === 'cancelled') return await (wrapUp ? wrapUpAndSettle(wrapUp.reason) : cancelled(work.stopReason));
      if (work.stopReason !== 'end_turn') {
        return await settle({ status: 'failed', stopReason: work.stopReason, message: `The agent stopped: ${work.stopReason}` });
      }

      if (verifyMode === 'self') {
        const outcome = await evaluate(round >= rounds);
        if (isCancelled()) return await cancelled(outcome.stopReason);
        if (outcome.cancelled) return await (wrapUp ? wrapUpAndSettle(wrapUp.reason) : cancelled(outcome.stopReason));
        const { status, reason, report } = outcome;
        if (status === 'complete' || status === 'impossible') {
          return await settle({ status: status === 'complete' ? 'completed' : 'unmet', stopReason: work.stopReason, message: reason, ...(report ? { report } : {}) });
        }
        if (round >= rounds) return await wrapUpAndSettle('rounds');
        if (wrapUp) return await wrapUpAndSettle(wrapUp.reason);
        if (attached) progressEvent('round', { round: round + 1, maxRounds: rounds, reason });
        else out.write(`\n━━ not done yet (${reason}); round ${round + 1} of ${rounds}\n`);
        next = continuePrompt(first, reason);
        continue;
      }

      const verdict = await verify(round, work);
      if (isCancelled()) return await cancelled(verdict.stopReason);
      if (verdict.cancelled) return await (wrapUp ? wrapUpAndSettle(wrapUp.reason) : cancelled(verdict.stopReason));
      const { report, ...recorded } = verdict;
      (result.verdicts ??= []).push(recorded);
      lastVerdict = verdict;
      if (verdict.error) log(verdict.error);
      if (verdict.status === 'met' || verdict.status === 'impossible') {
        const message =
          verdict.status === 'met'
            ? firstLine(verdict.findings) || 'The check found the task done.'
            : verdict.claim;
        return await settle({ status: verdict.status === 'met' ? 'completed' : 'unmet', stopReason: work.stopReason, message, ...(report ? { report } : {}) });
      }
      const reason = verdict.error ?? (firstLine(verdict.findings) || 'the check did not say what is missing');
      if (round >= rounds) return await wrapUpAndSettle('rounds');
      if (wrapUp) return await wrapUpAndSettle(wrapUp.reason);
      if (attached) progressEvent('round', { round: round + 1, maxRounds: rounds, reason });
      else out.write(`\n━━ not done yet (${reason}); round ${round + 1} of ${rounds}\n`);
      next = verdict.findings ? feedbackPrompt(verdict, round) : continuePrompt({ goal: false }, verdict.error ? undefined : reason);
    }
  } catch (error) {
    return await settle({ status: isCancelled() ? 'cancelled' : 'failed', message: error.message });
  }
}
