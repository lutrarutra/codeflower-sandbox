// Messages between a sandbox's chats (peers.js): how a prompt carries them.
//
// A chat's message to another is a text block with `codeflower/from` of kind
// `chat`, after a note for the agent alone (CHAT_NOTE_META) that says whose it
// is. It may start a turn, join the running one (`steered`), or come with the
// user's next message (`held`): then the user's own blocks follow it in the
// same prompt, and readers split them apart. So do they the bridge's note that
// another chat edited the same file (a `codeflower/notice` block that is
// `held` or `steered`).

export const FROM_META = 'codeflower/from';
export const CHAT_NOTE_META = 'codeflower/chatNote';
export const NOTICE_META = 'codeflower/notice';

/** The `codeflower/from` of a block that is another chat's message (kind `chat`), else undefined. */
export function chatFrom(block) {
  const from = block?._meta?.[FROM_META];
  return from && typeof from === 'object' && from.kind === 'chat' && typeof from.key === 'string' ? from : undefined;
}

/** Whether the block is the note before a chat's message, for the agent alone. */
export const chatNote = (block) => Boolean(block?._meta?.[CHAT_NOTE_META]);

/** The `codeflower/notice` of a block the bridge put into a turn or before the user's message, else undefined. */
export function asideNotice(block) {
  const notice = block?._meta?.[NOTICE_META];
  return notice && typeof notice === 'object' && (notice.held === true || notice.steered === true) ? notice : undefined;
}

/**
 * A prompt's chats' messages (`from`, `text`), the bridge's notes that came
 * with it (`notice`, `text`), and the rest of its blocks (the user's, or the
 * bridge's own), without the notes before the messages.
 */
export function splitChatMessages(prompt) {
  if (!Array.isArray(prompt)) return { messages: [], notes: [], rest: [] };
  const messages = [];
  const notes = [];
  const rest = [];
  const textOf = (block) => (typeof block.text === 'string' ? block.text : '');
  for (const block of prompt) {
    if (chatNote(block)) continue;
    const from = chatFrom(block);
    const notice = from ? undefined : asideNotice(block);
    if (from) messages.push({ from, text: textOf(block) });
    else if (notice) notes.push({ notice, text: textOf(block) });
    else rest.push(block);
  }
  return { messages, notes, rest };
}
