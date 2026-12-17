// The prompts that wait for a chat's turn to end, on the worker: the user's
// own messages, preview feedback and actions, from any window. They go one
// per turn, in order, also while no window is open, and every window that
// opens the chat sees them (`_codeflower/queue`).
//
// With `together` (a window's switch, once two or more wait) the next turn
// gets all of them as one prompt. A second prompt always sets it back to one
// per turn, so the user chooses again for what waits now.
//
// The next one goes once a turn ends with end_turn. Any other end (a refusal,
// an error, a cancel the queue did not ask for) pauses the queue, which keeps
// its prompts until a window resumes it. A cancel the queue asked for (send
// now, an interrupting action) goes on with the next prompt. So does a user's
// Stop (`stopped`) that left nothing waiting from before it: what was queued
// while the stopped turn wound down was sent after the Stop, to go.
//
// Another chat's message the user chose to queue (peers.js) is `held`: it
// never goes on its own, but with the next prompt that reaches the agent
// (`takeHeld`), and windows show it until then.
//
// It lives in the bridge's memory: windows come and go and the agent may
// restart, but a new bridge starts with an empty queue.

export const MAX_QUEUED = 100;
export const MAX_QUEUED_BYTES = 1_000_000;

export function createPromptQueue({ onChange = () => {} } = {}) {
  // Per session: { items, paused, resumeAfterCancel, together, stoppedWith }:
  // stoppedWith, the ids that waited when a window stopped the running turn.
  const chats = new Map();
  let nextId = 1;

  const chat = (sessionId) => {
    let state = chats.get(sessionId);
    if (!state) {
      state = { items: [], paused: null, resumeAfterCancel: false, together: false, stoppedWith: null };
      chats.set(sessionId, state);
    }
    return state;
  };
  // The prompts that go on their own, without the held ones.
  const live = (state) => state.items.filter((item) => !item.held);
  // Forgets a chat with nothing left to tell.
  const settle = (sessionId) => {
    const state = chats.get(sessionId);
    if (state && !state.items.length && !state.paused && !state.resumeAfterCancel && !state.stoppedWith) chats.delete(sessionId);
  };
  const changed = (sessionId) => {
    settle(sessionId);
    onChange(sessionId);
  };

  return {
    /**
     * Queues a prompt: `prompt` is what the agent gets, `text` what the user
     * wrote (back to the composer on edit or stop), `title` what the queue
     * shows. `replace` empties the queue first and goes on after the cancel
     * that interrupts the turn.
     */
    add(sessionId, { prompt, steer, text, title, editable, action }, { replace = false } = {}) {
      const state = chat(sessionId);
      if (replace) {
        state.items = [];
        state.paused = null;
        state.resumeAfterCancel = true;
      }
      if (state.items.length >= MAX_QUEUED) throw new RangeError(`At most ${MAX_QUEUED} prompts wait in a chat`);
      const item = {
        id: `q-${nextId++}`,
        prompt,
        ...(steer ? { steer } : {}),
        text,
        title,
        ...(editable ? { editable: true } : {}),
        ...(action ? { action } : {})
      };
      state.items.push(item);
      if (live(state).length === 2) state.together = false;
      changed(sessionId);
      return item;
    },

    /**
     * Holds another chat's message (`from`: its key, title and agent) for the
     * next prompt that reaches the agent; it does not go on its own.
     */
    hold(sessionId, { prompt, text, title, from }) {
      const state = chat(sessionId);
      if (state.items.length >= MAX_QUEUED) throw new RangeError(`At most ${MAX_QUEUED} prompts wait in a chat`);
      const item = { id: `q-${nextId++}`, prompt, text, title, held: true, ...(from ? { from } : {}) };
      state.items.push(item);
      changed(sessionId);
      return item;
    },

    /** Takes the held messages off the queue, oldest first, for the prompt that goes now. */
    takeHeld(sessionId) {
      const state = chats.get(sessionId);
      const held = state?.items.filter((item) => item.held) ?? [];
      if (!held.length) return [];
      state.items = live(state);
      changed(sessionId);
      return held;
    },

    /** All the waiting prompts in the next turn, as one (`true`), or one per turn. */
    setTogether(sessionId, together) {
      const state = chats.get(sessionId);
      if (!state || state.together === together) return;
      state.together = together;
      changed(sessionId);
    },

    remove(sessionId, id) {
      const state = chats.get(sessionId);
      const index = state?.items.findIndex((item) => item.id === id) ?? -1;
      if (index < 0) return false;
      state.items.splice(index, 1);
      changed(sessionId);
      return true;
    },

    /** Takes prompts off the queue: the one with `id`, or with `editable` all the user's own. */
    take(sessionId, { id, editable = false } = {}) {
      const state = chats.get(sessionId);
      if (!state) return [];
      const taken = state.items.filter((item) => (id !== undefined ? item.id === id : editable ? item.editable : true));
      if (!taken.length) return [];
      state.items = state.items.filter((item) => !taken.includes(item));
      changed(sessionId);
      return taken;
    },

    /** The chat's waiting prompts, first first (a copy). */
    waiting(sessionId) {
      return [...(chats.get(sessionId)?.items ?? [])];
    },

    find(sessionId, id) {
      return chats.get(sessionId)?.items.find((item) => item.id === id);
    },

    /** Puts prompts back before the others, e.g. one that could not go yet. */
    putFirst(sessionId, items) {
      if (!items.length) return;
      const state = chat(sessionId);
      state.items = [...items, ...state.items.filter((item) => !items.includes(item))];
      changed(sessionId);
    },

    /** Moves a prompt first, unpaused, to go once the turn is cancelled (`afterCancel`) or now. */
    sendFirst(sessionId, id, { afterCancel = false } = {}) {
      const state = chats.get(sessionId);
      const item = state?.items.find((candidate) => candidate.id === id);
      if (!item) return undefined;
      state.items = [item, ...state.items.filter((candidate) => candidate !== item)];
      state.paused = null;
      if (afterCancel) state.resumeAfterCancel = true;
      changed(sessionId);
      return item;
    },

    clear(sessionId) {
      if (!chats.has(sessionId)) return;
      chats.delete(sessionId);
      onChange(sessionId);
    },

    /**
     * A window stopped the chat's running turn. The user's own prompts went back
     * to it first (`take`); those that still wait pause once the turn ends
     * cancelled, and those queued after this go on.
     */
    stopped(sessionId) {
      const state = chats.get(sessionId);
      if (state) state.stoppedWith = new Set(live(state).map((item) => item.id));
      else chat(sessionId).stoppedWith = new Set();
    },

    pause(sessionId, stopReason) {
      const state = chats.get(sessionId);
      if (!state || !live(state).length) return;
      state.paused = { stopReason: stopReason ?? null };
      state.resumeAfterCancel = false;
      changed(sessionId);
    },

    resume(sessionId) {
      const state = chats.get(sessionId);
      if (!state?.paused) return;
      state.paused = null;
      changed(sessionId);
    },

    /** Whether a prompt waits to go (a held one does not go on its own). */
    ready(sessionId) {
      const state = chats.get(sessionId);
      return Boolean(state && live(state).length) && !state.paused;
    },

    /** The next prompt, off the queue: with `together`, all of them as one. */
    next(sessionId) {
      const state = chats.get(sessionId);
      if (!state) return undefined;
      const going = live(state);
      if (!going.length) return undefined;
      const taken = state.together && going.length > 1 ? going : [going[0]];
      state.items = state.items.filter((item) => !taken.includes(item));
      const item = taken.length > 1 ? combined(taken) : taken[0];
      // It goes now: a cancel asked for it has nothing left to wait for.
      if (item) state.resumeAfterCancel = false;
      if (item) changed(sessionId);
      return item;
    },

    /** A turn of the chat ended: whether the next prompt goes, else the queue pauses. */
    turnEnded(sessionId, stopReason) {
      const state = chats.get(sessionId);
      if (!state) return false;
      // Stopped by the user with nothing from before the Stop left: the prompts go.
      const stoppedWith = state.stoppedWith;
      state.stoppedWith = null;
      const asked =
        state.resumeAfterCancel || (stoppedWith !== null && !live(state).some((item) => stoppedWith.has(item.id)));
      state.resumeAfterCancel = false;
      if (!live(state).length) {
        settle(sessionId);
        return false;
      }
      if (state.paused) return false;
      if (stopReason === 'end_turn' || asked) return true;
      state.paused = { stopReason: stopReason ?? null };
      changed(sessionId);
      return false;
    },

    /** What the windows show: the prompts without what the agent gets, and whether it is paused. */
    snapshot(sessionId) {
      const state = chats.get(sessionId);
      return {
        items: (state?.items ?? []).map(({ id, title, editable, action, held, from }) => ({
          id,
          title,
          ...(editable ? { editable } : {}),
          ...(action ? { action } : {}),
          ...(held ? { held, ...(from ? { from } : {}) } : {})
        })),
        ...(state?.paused ? { paused: state.paused } : {}),
        ...(state?.together ? { together: true } : {})
      };
    },

    sessions() {
      return [...chats.keys()];
    }
  };
}

// Prompts as one, in order: a text block that follows another text block
// joins it after a blank line (a separate whitespace block is not valid
// everywhere).
function combined(items) {
  const prompt = [];
  for (const item of items) {
    for (const [index, block] of item.prompt.entries()) {
      const last = prompt.at(-1);
      if (index === 0 && block?.type === 'text' && last?.type === 'text') {
        prompt[prompt.length - 1] = { ...last, text: `${last.text}\n\n${block.text}` };
      } else {
        prompt.push(block);
      }
    }
  }
  return {
    id: items[0].id,
    prompt,
    text: items.map((item) => item.text).join('\n\n'),
    title: items.map((item) => item.title).join(' · '),
    ...(items.every((item) => item.editable) ? { editable: true } : {})
  };
}

const blocks = (value, name) => {
  if (!Array.isArray(value) || !value.length || value.some((block) => !block || typeof block !== 'object' || typeof block.type !== 'string')) {
    throw new TypeError(`${name} must be a list of content blocks`);
  }
  return value;
};

/**
 * A queued prompt from a window, checked: the blocks the agent gets, those it
 * gets instead in the running turn (`steer`, for send now where the agent takes
 * messages while it works; without them it never goes that way), and what the
 * queue shows.
 */
export function queuedPromptOf(params) {
  const prompt = blocks(params?.prompt, 'prompt');
  const steer = params.steer === undefined ? undefined : blocks(params.steer, 'steer');
  if (JSON.stringify([prompt, steer]).length > MAX_QUEUED_BYTES) throw new RangeError('The prompt is too large to queue');
  const text = typeof params.text === 'string' ? params.text : prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n\n');
  const title = typeof params.title === 'string' && params.title ? params.title.slice(0, 500) : text.slice(0, 500);
  const action =
    params.action && typeof params.action === 'object' && typeof params.action.id === 'string'
      ? { id: params.action.id, title: typeof params.action.title === 'string' ? params.action.title : params.action.id }
      : undefined;
  return { prompt, ...(steer ? { steer } : {}), text, title, editable: params.editable === true, ...(action ? { action } : {}) };
}
