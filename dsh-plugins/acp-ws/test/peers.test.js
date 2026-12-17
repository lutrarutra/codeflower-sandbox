import assert from 'node:assert/strict';
import test from 'node:test';
import { createActivity, scopedActivity, unscope } from '../src/activity.js';
import { chatMessagesEnabled, createPeers } from '../src/peers.js';
import { splitChatMessages } from '../src/chat-messages.js';

// A runtime as peers.js uses it (server.js), recording what it was asked to do.
function fakeRuntime(name, { steerable = false } = {}) {
  const runtime = {
    agent: { label: name.toUpperCase() },
    running: new Set(),
    steered: [],
    held: [],
    woken: [],
    sent: [],
    asked: [],
    answer: undefined,
    turns: new Map(),
    async chatState(sessionId) {
      return { running: runtime.running.has(sessionId), steerable, handoff: false };
    },
    async steer(sessionId, prompt) {
      if (!steerable || !runtime.running.has(sessionId)) return false;
      runtime.steered.push({ sessionId, prompt });
      return true;
    },
    hold(sessionId, item) {
      runtime.held.push({ sessionId, ...item });
      return true;
    },
    async wake(sessionId, prompt, options) {
      runtime.woken.push({ sessionId, prompt, ...options });
      return true;
    },
    noteSent(sessionId, entry) {
      runtime.sent.push({ sessionId, ...entry });
    },
    async askUser(sessionId, question) {
      runtime.asked.push({ sessionId, question });
      return runtime.answer;
    },
    turnCount: (sessionId) => runtime.turns.get(sessionId) ?? 0
  };
  return runtime;
}

function setup({ enabled = true, chats = {} } = {}) {
  let clock = 1_000_000;
  const claude = fakeRuntime('claude', { steerable: true });
  const codex = fakeRuntime('codex');
  const runtimes = new Map([
    ['claude', claude],
    ['codex', codex]
  ]);
  const activity = createActivity();
  const info = {
    'claude-a': { harness: 'claude', title: 'Plots' },
    'codex-b': { harness: 'codex', title: 'Refactor' },
    'claude-orc': { harness: 'claude', title: 'Orchestrator', role: 'orchestrator' },
    'codex-exe': { harness: 'codex', title: 'Executor', role: 'executor' },
    'claude-sub': { harness: 'claude', title: 'A subagent', parentKey: 'claude-a' },
    ...chats
  };
  const peers = createPeers({
    enabled,
    runtimes,
    activity,
    unscope,
    info: async (key) => info[key],
    keyOf: (agent, sessionId) => `${agent}-${sessionId}`,
    workspace: '/w',
    now: () => clock
  });
  const turn = (agent, sessionId) => {
    scopedActivity(activity, agent).turnStarted(`${agent}-${sessionId}-turn`, sessionId);
    runtimes.get(agent).running.add(sessionId);
  };
  const edit = async (agent, sessionId, path, { chatSessionId = sessionId, id = `${Math.random()}`, codex: patch = false } = {}) => {
    const rawInput = patch ? { changes: { [path]: { type: 'update' } } } : { file_path: path, old_string: 'a', new_string: 'b' };
    peers.observe({ agent, chatSessionId, sessionId, cwd: '/w', update: { sessionUpdate: 'tool_call', toolCallId: id, title: `Edit ${path}`, kind: 'edit', status: 'pending', rawInput } });
    peers.observe({ agent, chatSessionId, sessionId, cwd: '/w', update: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' } });
    // The overlap check runs on its own; let it finish.
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { peers, claude, codex, turn, edit, advance: (ms) => (clock += ms) };
}

const noteOf = (prompt) => prompt[0]._meta['codeflower/notice'];

test('two chats editing one file: the one that can take it in its turn is told, once per pair and file', async () => {
  const { claude, codex, turn, edit, advance } = setup();
  turn('claude', 'a');
  turn('codex', 'b');
  await edit('claude', 'a', 'x.py');
  assert.equal(claude.steered.length + codex.held.length, 0, 'one writer alone hears nothing');
  advance(3 * 60_000);
  // Codex cannot take a message in its turn: Claude, which wrote it before, hears of it now.
  await edit('codex', 'b', '/w/x.py', { codex: true });
  assert.equal(claude.steered.length, 1);
  assert.equal(codex.held.length, 0);
  const note = claude.steered[0];
  assert.equal(note.sessionId, 'a');
  assert.deepEqual(noteOf(note.prompt), { title: 'Another chat edited this file', summary: 'x.py', steered: true });
  assert.match(note.prompt[0].text, /Another chat just edited x\.py, which you edited 3 min ago: ‘Refactor’ \(codex-b, CODEX\)/);
  // Again within the window: no second note.
  await edit('codex', 'b', 'x.py', { codex: true });
  assert.equal(claude.steered.length, 1);
});

test('the writer that can take it hears first; with no turn running, the note waits for its next prompt', async () => {
  const { claude, turn, edit, advance } = setup({ chats: { 'claude-c': { harness: 'claude', title: 'Tables' } } });
  turn('claude', 'a');
  await edit('codex', 'b', 'x.py');
  advance(60_000);
  await edit('claude', 'a', 'x.py');
  assert.equal(claude.steered.length, 1);
  assert.match(claude.steered[0].prompt[0].text, /^Another chat edited x\.py 1 min ago: ‘Refactor’ \(codex-b, CODEX\)\. Before you change it further, ask it/);

  await edit('codex', 'b', 'y.py');
  await edit('claude', 'c', 'y.py');
  assert.equal(claude.held.length, 1, 'nobody works: held for the chat that wrote it now');
  assert.equal(claude.held[0].sessionId, 'c');
  assert.deepEqual(noteOf(claude.held[0].prompt), { title: 'Another chat edited this file', summary: 'y.py', held: true });
});

test('a chat that writes a file several others wrote gets one note naming them all', async () => {
  const { claude, codex, edit, advance } = setup({ chats: { 'claude-c': { harness: 'claude', title: 'Tables' } } });
  await edit('codex', 'b', 'z.py');
  advance(2 * 60_000);
  await edit('claude', 'c', 'z.py');
  advance(60_000);
  await edit('codex', 'exe', 'z.py');
  claude.held.length = 0;
  codex.held.length = 0;
  await edit('claude', 'a', 'z.py');
  assert.equal(codex.held.length, 0);
  assert.equal(claude.held.length, 1);
  assert.equal(claude.held[0].sessionId, 'a');
  assert.equal(
    claude.held[0].text,
    [
      'Other chats edited z.py:',
      '- ‘Refactor’ (codex-b, CODEX), 3 min ago',
      '- ‘Tables’ (claude-c, CLAUDE), 1 min ago',
      '- an orchestrated chat, just now; it cannot be messaged',
      'Before you change it further, ask them what they are doing there with `codeflower-chat send KEY "…"`, or see what they do with `codeflower-chat who`.'
    ].join('\n')
  );
});

test("a patch given as text (Copilot's apply_patch) names the files it writes", async () => {
  const { peers, codex, edit } = setup();
  await edit('claude', 'a', 'notes/plan.md');
  const rawInput = '*** Begin Patch\n*** Update File: notes/plan.md\n@@\n+- step\n*** Add File: notes/new.md\n+hi\n*** End Patch\n';
  peers.observe({ agent: 'codex', chatSessionId: 'b', sessionId: 'b', cwd: '/w', update: { sessionUpdate: 'tool_call', toolCallId: 'p1', title: 'apply_patch', kind: 'edit', status: 'pending', rawInput } });
  peers.observe({ agent: 'codex', chatSessionId: 'b', sessionId: 'b', cwd: '/w', update: { sessionUpdate: 'tool_call_update', toolCallId: 'p1', status: 'completed' } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const row = (await peers.who('claude-a')).find((chat) => chat.key === 'codex-b');
  assert.deepEqual(row.edited.map((item) => item.path).sort(), ['notes/new.md', 'notes/plan.md']);
  // Nobody works: the chat that wrote it now hears with its next prompt.
  assert.equal(codex.held.length, 1);
  assert.match(codex.held[0].text, /^Another chat edited notes\/plan\.md just now: ‘Plots’ \(claude-a, CLAUDE\)/);
});

test('edits older than the window are forgotten', async () => {
  const { claude, codex, turn, edit, advance } = setup();
  turn('claude', 'a');
  await edit('codex', 'b', 'x.py');
  advance(31 * 60_000);
  await edit('claude', 'a', 'x.py');
  assert.equal(claude.steered.length + claude.held.length + codex.held.length, 0);
});

test("an executor's edits warn the others, and nothing ever goes to an executor or an orchestrator", async () => {
  const { claude, codex, turn, edit } = setup();
  turn('codex', 'exe');
  turn('claude', 'a');
  await edit('codex', 'exe', 'data.py');
  await edit('claude', 'a', 'data.py');
  assert.equal(claude.steered.length, 1);
  assert.match(claude.steered[0].prompt[0].text, /^An orchestrated chat edited data\.py just now; it cannot be messaged\./);
  assert.doesNotMatch(claude.steered[0].prompt[0].text, /codex-exe|Executor/);

  await edit('claude', 'a', 'more.py');
  await edit('codex', 'exe', 'more.py');
  assert.equal(codex.steered.length + codex.held.length, 0);
  assert.equal(claude.steered.length, 2);
  assert.match(claude.steered[1].prompt[0].text, /^An orchestrated chat just edited more\.py/);
});

test("a subagent's edits are its parent chat's", async () => {
  const { peers, claude, edit, turn } = setup();
  turn('codex', 'b');
  await edit('claude', 'sub', 'x.py', { chatSessionId: 'a' });
  const rows = await peers.who('codex-b');
  assert.deepEqual(rows.map((row) => [row.key, row.edited.map((edited) => edited.path)]), [['claude-a', ['x.py']]]);
  assert.equal(claude.held.length, 0);
});

test('who: working chats first, with their tool and edits; orchestrated ones without either, and not messageable', async () => {
  const { peers, turn, edit, advance } = setup();
  await edit('codex', 'b', 'old.py');
  advance(2 * 60_000);
  turn('claude', 'a');
  turn('codex', 'exe');
  turn('claude', 'orc');
  await edit('codex', 'exe', 'secret.py');
  await edit('claude', 'a', 'plot.py');
  const rows = await peers.who('claude-me');
  assert.deepEqual(
    rows.map(({ key, state, tool, edited, messageable, orchestrated }) => ({ key, state, tool, edited: edited.map((item) => item.path), messageable, orchestrated })),
    [
      { key: 'claude-a', state: 'working', tool: 'Edit plot.py', edited: ['plot.py'], messageable: true, orchestrated: undefined },
      { key: 'codex-exe', state: 'working', tool: undefined, edited: [], messageable: false, orchestrated: 'executor' },
      { key: 'claude-orc', state: 'working', tool: undefined, edited: [], messageable: false, orchestrated: 'orchestrator' },
      { key: 'codex-b', state: 'idle', tool: undefined, edited: ['old.py'], messageable: true, orchestrated: undefined }
    ]
  );
  const text = peers.whoText(rows);
  assert.match(text, /‘Plots’ \(claude-a, CLAUDE\): working · now: Edit plot\.py\n  edited: plot\.py \(just now\)/);
  assert.match(text, /‘Executor’ \(codex-exe, CODEX\): working · the executor of an orchestrated pair: cannot be messaged, and its tools and files are not shown/);
  assert.doesNotMatch(text, /secret\.py/);
  // The caller is left out; so is an orchestrator's own executor from its view.
  assert.equal((await peers.who('claude-a')).some((row) => row.key === 'claude-a'), false);
  assert.doesNotMatch(await peers.forOrchestrator('claude-orc', 'codex-exe'), /codex-exe/);
});

test('who: an idle chat that was active in the window is listed, so it can be messaged; older ones are not', async () => {
  const { peers, advance } = setup();
  peers.observe({ agent: 'codex', chatSessionId: 'b', sessionId: 'b', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } });
  // What an agent says of a chat a window opens is not work.
  peers.observe({ agent: 'claude', chatSessionId: 'a', sessionId: 'a', update: { sessionUpdate: 'available_commands_update', availableCommands: [] } });
  advance(3 * 60_000);
  const rows = await peers.who('claude-me');
  assert.deepEqual(rows.map(({ key, state, messageable }) => ({ key, state, messageable })), [{ key: 'codex-b', state: 'idle', messageable: true }]);
  assert.match(peers.whoText(rows), /‘Refactor’ \(codex-b, CODEX\): idle \(last active 3 min ago\)/);
  advance(30 * 60_000);
  assert.match(peers.whoText(await peers.who('claude-me')), /^No other chat .*Older chats: codeflower-chat list\.$/);
});

test('send: a working chat that takes messages gets it in its turn, without asking', async () => {
  const { peers, claude, codex, turn } = setup();
  turn('claude', 'a');
  const result = await peers.send({ agent: 'codex', sessionId: 'b', key: 'codex-b' }, { to: 'claude-a', message: 'Are you editing x.py?' });
  assert.equal(result.outcome, 'steered');
  assert.equal(codex.asked.length, 0);
  const { messages, rest } = splitChatMessages(claude.steered[0].prompt);
  assert.deepEqual(messages, [{ from: { kind: 'chat', key: 'codex-b', title: 'Refactor', agent: 'codex', steered: true }, text: 'Are you editing x.py?' }]);
  assert.deepEqual(rest, []);
  assert.match(claude.steered[0].prompt[0].text, /not from the user\. Answer it, if it asks something, with `codeflower-chat send codex-b "…"`, then carry on with your task/);
  assert.deepEqual(codex.sent, [{ sessionId: 'b', to: 'claude-a', what: 'chat', title: 'Plots', agent: 'claude', outcome: 'steered', text: 'Are you editing x.py?' }]);
});

test("send: otherwise the sender's user chooses to wake it, queue it, or skip it", async () => {
  const { peers, claude, codex, turn } = setup();
  const from = { agent: 'claude', sessionId: 'a', key: 'claude-a' };
  claude.answer = { outcome: { outcome: 'selected', optionId: 'wake' } };
  assert.equal((await peers.send(from, { to: 'codex-b', message: 'one' })).outcome, 'woken');
  assert.deepEqual(claude.asked[0].question.options.map((option) => option.name), ['Wake it now', "With the user's next message there", 'Skip']);
  assert.equal(codex.woken[0].sessionId, 'b');
  assert.equal(splitChatMessages(codex.woken[0].prompt).messages[0].from.steered, undefined);

  turn('codex', 'b');
  claude.answer = { outcome: { outcome: 'selected', optionId: 'wake' } };
  assert.equal((await peers.send(from, { to: 'codex-b', message: 'two' })).outcome, 'queued-turn');
  assert.equal(claude.asked[1].question.options[0].name, 'After its turn');

  claude.answer = { outcome: { outcome: 'selected', optionId: 'queue' } };
  assert.equal((await peers.send(from, { to: 'codex-b', message: 'three' })).outcome, 'held');
  assert.deepEqual(codex.held[0].from, { key: 'claude-a', title: 'Plots', agent: 'claude' });
  assert.equal(splitChatMessages(codex.held[0].prompt).messages[0].from.held, true);

  claude.answer = { outcome: { outcome: 'selected', optionId: 'skip' } };
  assert.equal((await peers.send(from, { to: 'codex-b', message: 'four' })).outcome, 'skipped');
  claude.answer = undefined;
  const unasked = await peers.send(from, { to: 'codex-b', message: 'five' });
  assert.equal(unasked.outcome, 'skipped');
  assert.match(unasked.text, /could not be asked/);
  assert.deepEqual(claude.sent.map((entry) => entry.outcome), ['woken', 'queued-turn', 'held', 'skipped', 'skipped']);

  // The command that sent it is gone before the user answered: its question is withdrawn, and nothing is sent.
  const gone = new AbortController();
  claude.askUser = (sessionId, question) =>
    new Promise((answer) => {
      claude.asked.push({ sessionId, question });
      question.signal.addEventListener('abort', () => answer({ outcome: { outcome: 'cancelled' } }));
    });
  const sending = peers.send(from, { to: 'codex-b', message: 'six' }, { signal: gone.signal });
  await new Promise((resolve) => setTimeout(resolve, 5));
  gone.abort();
  const stopped = await sending;
  assert.equal(stopped.outcome, 'skipped');
  assert.match(stopped.text, /stopped before the user answered/);
  assert.equal(codex.woken.length + codex.held.length, 3);
});

test('send: orchestrated chats, subagents, itself and unknown chats are refused; at most so many per turn', async () => {
  const { peers, claude } = setup();
  const from = { agent: 'claude', sessionId: 'a', key: 'claude-a' };
  await assert.rejects(peers.send(from, { to: 'codex-exe', message: 'hi' }), /orchestrated: it cannot be messaged/);
  await assert.rejects(peers.send(from, { to: 'claude-orc', message: 'hi' }), /orchestrated/);
  await assert.rejects(peers.send(from, { to: 'claude-sub', message: 'hi' }), /subagent's chat: message its chat, claude-a/);
  await assert.rejects(peers.send(from, { to: 'claude-a', message: 'hi' }), /That is this chat/);
  await assert.rejects(peers.send(from, { to: 'claude-zz', message: 'hi' }), /No chat claude-zz/);
  await assert.rejects(peers.send({ agent: 'codex', sessionId: 'exe', key: 'codex-exe' }, { to: 'claude-a', message: 'hi' }), /does not message other chats/);
  await assert.rejects(peers.handle({ agent: 'codex', sessionId: 'exe', key: 'codex-exe' }, { action: 'who' }), /works for its orchestrator only/);

  claude.answer = { outcome: { outcome: 'selected', optionId: 'skip' } };
  for (let index = 0; index < 10; index++) await peers.send(from, { to: 'codex-b', message: `m${index}` });
  await assert.rejects(peers.send(from, { to: 'codex-b', message: 'one more' }), /You sent 10 messages this turn/);
  claude.turns.set('a', 1);
  assert.equal((await peers.send(from, { to: 'codex-b', message: 'next turn' })).outcome, 'skipped');
});

test("off in the app's config: nothing is tracked, and who and send refuse", async () => {
  const { peers, claude, turn, edit } = setup({ enabled: false });
  turn('claude', 'a');
  await edit('codex', 'b', 'x.py');
  await edit('claude', 'a', 'x.py');
  assert.equal(claude.steered.length + claude.held.length, 0);
  await assert.rejects(peers.handle({ agent: 'claude', sessionId: 'a', key: 'claude-a' }, { action: 'who' }), /turned off in the app's config \(chat_messages\)/);
  assert.equal(chatMessagesEnabled({ CODEFLOWER_CHAT_MESSAGES: 'off' }), false);
  assert.equal(chatMessagesEnabled({}), true);
});
