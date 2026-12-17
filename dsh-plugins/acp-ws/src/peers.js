// Chats of one sandbox that work side by side, with any agents
// (docs/architecture.md, "Chats"): what the others do, messages between them,
// and a note when two edit the same file. It coordinates their work; it does
// not hand work from one to another.
//
// - who: the other chats that work, wait, or were active within WINDOW_MS:
//   their state, the tool they run now (its title) and the files they edited,
//   as the bridge saw their edit tools write them (not commands' writes).
//   Older chats are in `codeflower-chat list`.
// - send: a message to another chat. One that works where its agent takes
//   messages while it works (ACP steering) gets it in that turn; otherwise
//   the user is asked in the sending chat: wake it (a turn now, or after the
//   one it works on), queue it (it comes with the user's next message there),
//   or skip it. A reply is a message like any other.
// - notes: when a chat's edit tool writes a file another chat wrote within
//   WINDOW_MS, one of the two is told (in its running turn where it can be,
//   else with its next prompt), once per pair and file in the window. Nothing
//   is locked and nothing waits.
//
// An orchestrator and its executor (orchestrators.js) talk only to each
// other. Others see that they work but cannot message them. The executor,
// which alone sees the data, gets nothing of this and is never told
// anything; its edits only warn the others, without its tools' titles or
// its files in `who`.
//
// Off with CODEFLOWER_CHAT_MESSAGES=off (the app's `chat_messages: false`).
import { relative, resolve, isAbsolute } from 'node:path';
import { InvalidRequest } from './agents/support.js';
import { CHAT_NOTE_META, FROM_META } from './chat-messages.js';
import { isEdit, writtenPaths } from './orchestrators.js';

export const WINDOW_MS = 30 * 60_000;
export const MAX_SENDS_PER_TURN = 10;
// As chats.js takes a message: under the socket's 64 KiB a request may have.
export const MAX_MESSAGE_CHARS = 20_000;
const MAX_TOOLS_PER_SESSION = 200;
const NOTICE_META = 'codeflower/notice';
const NOTE_TITLE = 'Another chat edited this file';

const minutes = (ms) => {
  const value = Math.max(0, Math.round(ms / 60_000));
  return value < 1 ? 'just now' : value === 1 ? '1 min ago' : `${value} min ago`;
};
const isolated = (role) => role === 'orchestrator' || role === 'executor';
// The session updates that show a chat's agent at work.
const WORK_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);

/** Whether chat messages are on, from the worker's environment. */
export function chatMessagesEnabled(environment) {
  return String(environment?.CODEFLOWER_CHAT_MESSAGES ?? '').toLowerCase() !== 'off';
}

/**
 * - runtimes: the agents' runtimes by name, each with `agent.label` and
 *   chatState, steer, hold, wake, noteSent, askUser and turnCount (server.js).
 * - activity: the worker's (activity.js), and `unscope` for its session ids.
 * - info(key): a recorded chat's harness, title, role and parentKey (sessions.js readSessionInfo).
 * - keyOf(agent, sessionId): a chat's key.
 */
export function createPeers({
  enabled = true,
  runtimes,
  activity,
  unscope,
  info,
  keyOf,
  workspace,
  windowMs = WINDOW_MS,
  maxSends = MAX_SENDS_PER_TURN,
  now = Date.now,
  log = () => {}
}) {
  // Path -> chat key -> { at, agent, sessionId }: who wrote it within the window.
  const edits = new Map();
  // `agent\0sessionId` -> tool call id -> what its updates said so far.
  const tools = new Map();
  // Chat key -> { title, at }: the latest tool the chat called.
  const current = new Map();
  // `A\0B\0path` -> when one of them was told.
  const notes = new Map();
  // Chat key -> { turn, count }: messages sent in its turn.
  const sends = new Map();
  // Chat key -> when its agent last sent an update (a subagent's: its parent's).
  const seen = new Map();

  const agentOf = (key) => [...runtimes.keys()].find((name) => typeof key === 'string' && key.startsWith(`${name}-`));
  const labelOf = (agent) => runtimes.get(agent)?.agent?.label ?? agent;
  const shown = (path) => {
    const inWorkspace = workspace ? relative(workspace, path) : undefined;
    return inWorkspace && !inWorkspace.startsWith('..') && !isAbsolute(inWorkspace) ? inWorkspace : path;
  };
  const infoOf = async (key) => {
    try {
      return (await info(key)) ?? undefined;
    } catch {
      return undefined;
    }
  };

  const prune = () => {
    const before = now() - windowMs;
    for (const [path, writers] of edits) {
      for (const [key, edit] of writers) if (edit.at < before) writers.delete(key);
      if (!writers.size) edits.delete(path);
    }
    for (const [key, at] of notes) if (at < before) notes.delete(key);
    for (const [key, at] of seen) if (at < before) seen.delete(key);
  };

  // What the worker's activity says of each chat: working, or waiting for the user.
  const states = () => {
    const byKey = new Map();
    for (const chat of activity.snapshot().chats) {
      const [agent, sessionId] = unscope(chat.sessionId);
      byKey.set(keyOf(agent, sessionId), { agent, sessionId, state: chat.state, ...(chat.waitingFor ? { waitingFor: chat.waitingFor } : {}) });
    }
    return byKey;
  };

  const noteBlocks = (text, path, how) => [
    { type: 'text', text, _meta: { [NOTICE_META]: { title: NOTE_TITLE, summary: shown(path), [how]: true } } }
  ];

  // Tells the chats that wrote `path` within the window (`others`) that the
  // chat `a` wrote it now: `a` in its running turn, naming them all; else each
  // of them in its own running turn; those not told so are named in one note
  // `a` gets with its next prompt. Once per pair and file in the window.
  const overlap = async (a, others, path) => {
    const aInfo = await infoOf(a.key);
    if (!aInfo) return;
    const aIsolated = isolated(aInfo.role);
    const fresh = [];
    for (const b of others) {
      const pair = `${a.key}\0${b.key}\0${path}`;
      if (notes.has(pair)) continue;
      notes.set(pair, now());
      const bInfo = await infoOf(b.key);
      if (!bInfo || (aIsolated && isolated(bInfo.role))) continue;
      fresh.push({ ...b, info: bInfo });
    }
    if (!fresh.length) return;
    const working = states();
    const file = shown(path);
    const steer = async (chat, text) => {
      const runtime = runtimes.get(chat.agent);
      const state = await runtime?.chatState(chat.sessionId);
      return Boolean(state?.running && state.steerable && (await runtime.steer(chat.sessionId, noteBlocks(text, path, 'steered'))));
    };
    // What `a` hears of the chats `bs`.
    const forA = (bs) => {
      const ago = (b) => minutes(now() - b.at);
      const busy = (b) => (working.get(b.key)?.state === 'working' ? ', which is working now' : '');
      if (bs.length === 1) {
        const [b] = bs;
        return isolated(b.info.role)
          ? `An orchestrated chat edited ${file} ${ago(b)}; it cannot be messaged. Avoid changing the file further, or ask the user.`
          : `Another chat edited ${file} ${ago(b)}: ‘${b.info.title}’ (${b.key}, ${labelOf(b.agent)})${busy(b)}. ` +
              `Before you change it further, ask it what it is doing there with \`codeflower-chat send ${b.key} "…"\`, or see what it does with \`codeflower-chat who\`.`;
      }
      const lines = bs.map((b) =>
        isolated(b.info.role) ? `- an orchestrated chat, ${ago(b)}; it cannot be messaged` : `- ‘${b.info.title}’ (${b.key}, ${labelOf(b.agent)}), ${ago(b)}${busy(b)}`
      );
      const ask = bs.some((b) => !isolated(b.info.role))
        ? 'Before you change it further, ask them what they are doing there with `codeflower-chat send KEY "…"`, or see what they do with `codeflower-chat who`.'
        : 'Avoid changing the file further, or ask the user.';
      return `Other chats edited ${file}:\n${lines.join('\n')}\n${ask}`;
    };
    // What a chat `b` hears of `a`.
    const forB = (b) =>
      aIsolated
        ? `An orchestrated chat just edited ${file}, which you edited ${minutes(now() - b.at)}; it cannot be messaged. Check that your work on it still holds, or ask the user.`
        : `Another chat just edited ${file}, which you edited ${minutes(now() - b.at)}: ‘${aInfo.title}’ (${a.key}, ${labelOf(a.agent)}). ` +
          `Check that your work on it still holds; ask it with \`codeflower-chat send ${a.key} "…"\` if you need to.`;
    if (!aIsolated && (await steer(a, forA(fresh)))) return;
    const untold = [];
    for (const b of fresh) {
      if (isolated(b.info.role) || !(await steer(b, forB(b)))) untold.push(b);
    }
    if (!untold.length) return;
    if (!aIsolated) {
      const text = forA(untold);
      runtimes.get(a.agent)?.hold(a.sessionId, { prompt: noteBlocks(text, path, 'held'), text, title: `${NOTE_TITLE}: ${file}` });
      return;
    }
    for (const b of untold) {
      if (isolated(b.info.role)) continue;
      const text = forB(b);
      runtimes.get(b.agent)?.hold(b.sessionId, { prompt: noteBlocks(text, path, 'held'), text, title: `${NOTE_TITLE}: ${file}` });
    }
  };

  const edited = async (writer, path) => {
    prune();
    let writers = edits.get(path);
    if (!writers) edits.set(path, (writers = new Map()));
    const others = [...writers].filter(([key]) => key !== writer.key).map(([key, edit]) => ({ key, ...edit }));
    writers.set(writer.key, { at: now(), agent: writer.agent, sessionId: writer.sessionId });
    if (others.length) await overlap(writer, others, path);
  };

  /**
   * A tool call's update in a chat (`chatSessionId`, a subagent's parent's),
   * from `sessionId` (the subagent's own, else the same): its edits once done.
   * `cwd`: the chat's folder, for relative paths.
   */
  const observe = ({ agent, chatSessionId, sessionId, update, cwd }) => {
    if (!enabled) return;
    const key = keyOf(agent, chatSessionId);
    const type = update?.sessionUpdate;
    // Its agent's work, not what it says of the chat when a window opens it (modes, commands, usage).
    if (WORK_UPDATES.has(type)) seen.set(key, now());
    if ((type !== 'tool_call' && type !== 'tool_call_update') || typeof update.toolCallId !== 'string') return;
    const scope = `${agent}\0${sessionId}`;
    let calls = tools.get(scope);
    if (!calls) tools.set(scope, (calls = new Map()));
    let tool = calls.get(update.toolCallId);
    if (!tool) {
      if (calls.size >= MAX_TOOLS_PER_SESSION) calls.delete(calls.keys().next().value);
      calls.set(update.toolCallId, (tool = {}));
    }
    if (typeof update.title === 'string' && update.title) tool.title = update.title;
    if (update.kind) tool.kind = update.kind;
    if (update.rawInput !== undefined) tool.rawInput = update.rawInput;
    if (Array.isArray(update.locations)) tool.locations = update.locations;
    if (typeof update.status === 'string') tool.status = update.status;
    if (type === 'tool_call' && tool.title) current.set(key, { title: tool.title, at: now() });
    if (tool.status !== 'completed' || tool.recorded || !isEdit(tool)) return;
    tool.recorded = true;
    const writer = { key, agent, sessionId: chatSessionId };
    for (const path of writtenPaths(tool)) {
      void edited(writer, resolve(cwd ?? workspace ?? '/', path)).catch((error) => log(`Could not check ${path} against other chats: ${error.message}`));
    }
  };

  /** A chat's session ended (closed or deleted): its tool calls go. */
  const forget = (agent, sessionId) => {
    tools.delete(`${agent}\0${sessionId}`);
  };

  /** The chats besides `exceptKey` that work, wait for the user, or were active in the window. */
  const who = async (exceptKey) => {
    if (!enabled) throw new InvalidRequest("Chat messages are turned off in the app's config (chat_messages).");
    prune();
    const working = states();
    const byWriter = new Map();
    for (const [path, writers] of edits) {
      for (const [key, edit] of writers) {
        if (!byWriter.has(key)) byWriter.set(key, []);
        byWriter.get(key).push({ path: shown(path), at: edit.at });
      }
    }
    const rows = new Map();
    for (const key of new Set([...working.keys(), ...byWriter.keys(), ...seen.keys()])) {
      const chat = await infoOf(key);
      if (!chat) continue;
      // A subagent's work is its parent chat's.
      const ownKey = chat.parentKey ?? key;
      if (ownKey === exceptKey) continue;
      const own = chat.parentKey ? await infoOf(chat.parentKey) : chat;
      if (!own) continue;
      const row = rows.get(ownKey) ?? {
        key: ownKey,
        agent: own.harness,
        agentLabel: labelOf(own.harness),
        title: own.title,
        state: 'idle',
        edited: [],
        ...(isolated(own.role) ? { orchestrated: own.role, messageable: false } : { messageable: true })
      };
      const state = working.get(key);
      const at = Math.max(seen.get(key) ?? 0, ...(byWriter.get(key) ?? []).map((edit) => edit.at));
      if (at && !(row.active >= at)) row.active = at;
      if (state?.state === 'working' || (state?.state === 'waiting' && row.state === 'idle')) {
        row.state = state.state;
        if (state.waitingFor) row.waitingFor = state.waitingFor;
      }
      if (!own.role) {
        const tool = current.get(ownKey);
        if (tool && row.state === 'working') row.tool = tool.title;
        row.edited.push(...(byWriter.get(key) ?? []));
      }
      rows.set(ownKey, row);
    }
    const order = { working: 0, waiting: 1, idle: 2 };
    return [...rows.values()]
      .map((row) => ({ ...row, edited: row.edited.sort((x, y) => y.at - x.at).filter((edit, index, all) => all.findIndex((other) => other.path === edit.path) === index) }))
      .sort((x, y) => order[x.state] - order[y.state] || (y.active ?? 0) - (x.active ?? 0));
  };

  // An orchestrated chat's row: which of the pair it is, and that it cannot be messaged.
  const orchestratedText = (row) =>
    row.messageable
      ? ''
      : row.orchestrated === 'executor'
        ? ' · the executor of an orchestrated pair: cannot be messaged, and its tools and files are not shown'
        : ' · the orchestrator of an orchestrated pair: cannot be messaged';

  const whoText = (rows) => {
    const window = Math.round(windowMs / 60_000);
    const older = 'Older chats: codeflower-chat list.';
    if (!rows.length) return `No other chat in this sandbox works, waits, or was active in the last ${window} min. ${older}`;
    const lines = [`Other chats in this sandbox that work, wait, or were active in the last ${window} min (edits by their edit tools):`];
    for (const row of rows) {
      const state =
        row.state === 'waiting'
          ? `waiting for the user${row.waitingFor ? ` (${row.waitingFor})` : ''}`
          : row.state === 'idle' && row.active
            ? `idle (last active ${minutes(now() - row.active)})`
            : row.state;
      lines.push(`- ‘${row.title}’ (${row.key}, ${row.agentLabel}): ${state}${row.tool ? ` · now: ${row.tool}` : ''}${orchestratedText(row)}`);
      if (row.edited.length) lines.push(`  edited: ${row.edited.map((edit) => `${edit.path} (${minutes(now() - edit.at)})`).join(', ')}`);
    }
    lines.push(older);
    return lines.join('\n');
  };

  // The prompt another chat gets: a note for its agent alone, then the message.
  const messageBlocks = (sender, message, how) => {
    const whose = `It is from ‘${sender.title}’ (${sender.key}, ${labelOf(sender.agent)}), not from the user. Answer it, if it asks something, with \`codeflower-chat send ${sender.key} "…"\``;
    const note =
      how === 'steered'
        ? `Another chat's agent sent you this message while you work. ${whose}, then carry on with your task: it does not change what the user asked of you.`
        : how === 'held'
          ? `Another chat's agent sent you this message while you were not working; it comes with the user's next message. ${whose}, and attend to the user's message.`
          : `Another chat's agent sent you this message, and the user let it start this turn. ${whose}, then end your turn: do not start other work for it unless the user asks.`;
    return [
      { type: 'text', text: note, _meta: { [CHAT_NOTE_META]: true } },
      {
        type: 'text',
        text: message,
        _meta: { [FROM_META]: { kind: 'chat', key: sender.key, title: sender.title, agent: sender.agent, ...(how === 'woken' ? {} : { [how]: true }) } }
      }
    ];
  };

  const askRequest = (target, message, running) => {
    const id = `${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const details = [
      `To: ‘${target.title}’ (${target.key}, ${labelOf(target.agent)}), which is ${running ? 'working, but cannot take a message until its turn ends' : 'not working'}`,
      `Message:\n${message.length > 2000 ? `${message.slice(0, 2000)}…` : message}`
    ].join('\n');
    return {
      toolCall: {
        toolCallId: `codeflower-chat-send-${id}`,
        title: `Message the chat ‘${target.title}’`,
        kind: 'other',
        status: 'pending',
        rawInput: { action: 'send', to: target.key, message },
        content: [{ type: 'content', content: { type: 'text', text: details } }]
      },
      options: [
        { optionId: 'wake', name: running ? 'After its turn' : 'Wake it now', kind: 'allow_once' },
        { optionId: 'queue', name: "With the user's next message there", kind: 'allow_once' },
        { optionId: 'skip', name: 'Skip', kind: 'reject_once' }
      ]
    };
  };

  /** A message from the chat `caller` (callingChat's) to the chat `to`: what became of it. */
  // `signal`: aborts when the command that sent it is gone; its question to the user goes too.
  const send = async (caller, { to, message }, { signal } = {}) => {
    if (!enabled) throw new InvalidRequest("Chat messages are turned off in the app's config (chat_messages).");
    if (!caller) throw new InvalidRequest("Cannot tell which chat this command runs in: run codeflower-chat in a chat's turn");
    if (typeof message !== 'string' || !message.trim()) throw new InvalidRequest('The message is text');
    if (message.length > MAX_MESSAGE_CHARS) throw new InvalidRequest(`The message is longer than ${MAX_MESSAGE_CHARS} characters`);
    if (typeof to !== 'string' || !to) throw new InvalidRequest('Name the chat to message by its key: codeflower-chat who lists them');
    const senderInfo = await infoOf(caller.key);
    if (isolated(senderInfo?.role)) throw new InvalidRequest('An orchestrated chat does not message other chats.');
    if (to === caller.key) throw new InvalidRequest('That is this chat.');
    const target = await infoOf(to);
    if (!target) throw new InvalidRequest(`No chat ${to}: codeflower-chat who lists the chats`);
    if (target.parentKey) throw new InvalidRequest(`${to} is a subagent's chat: message its chat, ${target.parentKey}`);
    if (isolated(target.role)) throw new InvalidRequest(`‘${target.title}’ is orchestrated: it cannot be messaged. Ask the user instead.`);
    const agent = agentOf(to);
    const runtime = runtimes.get(agent);
    if (!runtime) throw new InvalidRequest(`The chat ${to} is of an agent this sandbox does not run`);
    const callerRuntime = runtimes.get(caller.agent);
    const callerSessionId = caller.parent ?? caller.sessionId;
    const turn = callerRuntime?.turnCount(callerSessionId) ?? 0;
    const sent = sends.get(caller.key);
    const count = sent?.turn === turn ? sent.count : 0;
    if (count >= maxSends) throw new InvalidRequest(`You sent ${maxSends} messages this turn: finish the turn, or ask the user.`);
    sends.set(caller.key, { turn, count: count + 1 });

    const sessionId = to.slice(agent.length + 1);
    const sender = { key: caller.key, title: senderInfo?.title ?? caller.key, agent: caller.agent };
    const recipient = { key: to, title: target.title, agent };
    let outcome;
    let why = '';
    const state = await runtime.chatState(sessionId);
    if (state.running && state.steerable && (await runtime.steer(sessionId, messageBlocks(sender, message, 'steered')))) outcome = 'steered';
    if (!outcome) {
      const answer = await callerRuntime?.askUser(callerSessionId, { ...askRequest(recipient, message, state.running), signal });
      const choice = answer?.outcome?.outcome === 'selected' ? answer.outcome.optionId : undefined;
      if (signal?.aborted) {
        outcome = 'skipped';
        why = 'the command was stopped before the user answered';
      } else if (!answer) {
        outcome = 'skipped';
        why = 'the user could not be asked (no window has this chat open)';
      } else if (choice === 'wake') {
        await runtime.wake(sessionId, messageBlocks(sender, message, 'woken'), { title: `Message from ‘${sender.title}’`, text: message });
        outcome = state.running ? 'queued-turn' : 'woken';
      } else if (choice === 'queue') {
        runtime.hold(sessionId, { prompt: messageBlocks(sender, message, 'held'), text: message, title: `From ‘${sender.title}’: ${message}`.slice(0, 500), from: { key: sender.key, title: sender.title, agent: sender.agent } });
        outcome = 'held';
      } else {
        outcome = 'skipped';
        why = 'the user chose to skip it';
      }
    }
    callerRuntime?.noteSent(callerSessionId, { to, what: 'chat', title: target.title, agent, outcome, text: message });
    const texts = {
      steered: `Sent: ‘${target.title}’ got it in the turn it works on. Its reply, if any, comes as a message.`,
      woken: `Sent: ‘${target.title}’ started a turn on it. Its reply, if any, comes as a message.`,
      'queued-turn': `Sent: ‘${target.title}’ gets it once its turn ends. Its reply, if any, comes as a message.`,
      held: `Queued: ‘${target.title}’ gets it with the user's next message there; carry on without waiting for it.`,
      skipped: `Not sent: ${why}. Carry on without it, or ask the user.`
    };
    return { outcome, to, text: texts[outcome] };
  };

  /** codeflower-chat's `who` and `send`, from the chat `caller`; `signal` as `send` takes it. */
  const handle = async (caller, request, { signal } = {}) => {
    if (!enabled) throw new InvalidRequest("Chat messages are turned off in the app's config (chat_messages).");
    const callerInfo = caller ? await infoOf(caller.key) : undefined;
    if (callerInfo?.role === 'executor') throw new InvalidRequest('This chat works for its orchestrator only.');
    switch (request?.action) {
      case 'who': {
        const rows = await who(caller?.key);
        return { chats: rows, text: whoText(rows) };
      }
      case 'send':
        return send(caller, { to: request.to, message: request.message }, { signal });
      default:
        throw new InvalidRequest('Unknown action: who or send');
    }
  };

  /** An orchestrator's view (its other_chats tool): the same as who, without its executor; read-only. */
  const forOrchestrator = async (key, executor) => whoText((await who(key)).filter((row) => row.key !== executor));

  return { enabled, observe, forget, who, whoText, send, handle, forOrchestrator };
}
