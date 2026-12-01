// codeflower-upload: the agent asks the user for files it cannot get itself
// (a download behind a bot check, a login or a licence; data on the user's
// computer). The chat shows the request as a dialog where the user chooses
// files or a folder; the window uploads them into attachments/ (uploads.js)
// and answers with their paths, which the command prints. The command waits as
// long as the user takes. If it is stopped first (an agent's command timeout),
// the request stays in the chat, and files uploaded later come to the agent
// as the chat's next message.
//
// The request is a permission request of the bridge's own (askUser), with
// `_meta['codeflower/upload']`; the window answers `upload` with
// `_meta['codeflower/uploaded']` (the files), or `decline`.
import { randomUUID } from 'node:crypto';
import { InvalidRequest } from './agents/support.js';

export const UPLOAD_REQUEST_META = 'codeflower/upload';
export const UPLOADED_META = 'codeflower/uploaded';
// A file the user attached to a message, on its resource_link (ui's ATTACHMENT_META).
export const ATTACHMENT_META = 'codeflower/attachment';

const MAX_MESSAGE_CHARS = 2000;
const MAX_URLS = 10;
const MAX_FILES = 100;
const MAX_SNIPPET_CHARS = 2000;

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** The request's message, links and kind, checked. */
export function uploadRequest({ message, urls, folder } = {}) {
  if (typeof message !== 'string' || !message.trim()) {
    throw new InvalidRequest('Say what the user should upload and why: codeflower-upload "the PDF of …, the site blocks downloads"');
  }
  const links = (Array.isArray(urls) ? urls : []).filter((url) => typeof url === 'string' && /^https?:\/\//i.test(url)).slice(0, MAX_URLS);
  return { message: message.trim().slice(0, MAX_MESSAGE_CHARS), urls: links.map((url) => url.slice(0, 2000)), folder: folder === true };
}

/** The permission request the chat shows as its upload dialog. */
export function uploadQuestion(request) {
  const id = randomUUID().slice(0, 8);
  const details = [request.message, ...request.urls.map((url) => `- ${url}`)].join('\n');
  return {
    toolCall: {
      toolCallId: `codeflower-upload-${id}`,
      title: request.folder ? 'Upload a folder' : 'Upload files',
      kind: 'fetch',
      status: 'pending',
      rawInput: request,
      content: [{ type: 'content', content: { type: 'text', text: details } }]
    },
    options: [
      { optionId: 'upload', name: 'Upload', kind: 'allow_once' },
      { optionId: 'decline', name: 'Decline', kind: 'reject_once' }
    ],
    meta: { [UPLOAD_REQUEST_META]: request }
  };
}

/**
 * The files of the window's answer that are in attachments/ (`attachment`, uploads.js),
 * with what the chat shows of them; others are left out.
 */
export async function uploadedFiles(answer, attachment) {
  const listed = answer?._meta?.[UPLOADED_META];
  if (!Array.isArray(listed)) return [];
  const files = [];
  for (const file of listed.slice(0, MAX_FILES)) {
    const found = await attachment(file?.path);
    if (found) files.push(attachmentInfo({ ...file, ...found, name: file.name }));
  }
  return files;
}

/** What a chat keeps of an attached file: its path, name and kind, a text file's first lines, a folder's file count. */
export function attachmentInfo(file) {
  const name = typeof file.name === 'string' && file.name ? file.name.slice(0, 200) : file.path.split('/').pop();
  return {
    path: file.path.slice(0, 4096),
    name,
    ...(Number.isSafeInteger(file.size) && file.size >= 0 ? { size: file.size } : {}),
    ...(typeof file.mimeType === 'string' && file.mimeType.length < 200 ? { mimeType: file.mimeType } : {}),
    ...(typeof file.snippet === 'string' && file.snippet ? { snippet: file.snippet.slice(0, MAX_SNIPPET_CHARS) } : {}),
    ...(Number.isSafeInteger(file.files) && file.files >= 0 ? { files: file.files } : {})
  };
}

/** A message's blocks for attached files: one resource_link each, as the windows send them. */
export function attachmentBlocks(files) {
  return files.map((file) => ({
    type: 'resource_link',
    uri: `file://${file.path}`,
    name: file.name,
    ...(file.mimeType ? { mimeType: file.mimeType } : {}),
    ...(file.size !== undefined ? { size: file.size } : {}),
    _meta: {
      [ATTACHMENT_META]: {
        ...(file.snippet ? { snippet: file.snippet } : {}),
        ...(file.files !== undefined ? { files: file.files } : {})
      }
    }
  }));
}

/** What the command prints: the paths, one a line. */
export function pathsText(files) {
  return files.map((file) => file.path).join('\n');
}

/**
 * `askUser(chat, question)`: the bridge's question in a chat (a subagent's go
 * to its parent's); `attachment(path)`: uploads.js; `noteAttached(chat,
 * files, message)`: notes the files in the chat; `deliver(chat, files,
 * message)`: sends them as the chat's next message; `task`: a run without
 * windows, where nobody can upload.
 */
export function createUploadRequests({ askUser, attachment, noteAttached, deliver, task = false, log = () => {} }) {
  return {
    async handle(caller, request, { signal } = {}) {
      if (task) throw new InvalidRequest('Nobody can upload files in a task run: say what is missing in your summary instead');
      if (!caller) {
        throw new InvalidRequest("Cannot tell which chat this command runs in, so the user cannot be asked: run codeflower-upload in a chat's turn");
      }
      const asked = uploadRequest(request);
      const chat = { agent: caller.agent, sessionId: caller.parent ?? caller.sessionId };
      const result = await askUser(chat, uploadQuestion(asked));
      if (!result) return { error: 'The user could not be asked (the agent is not running).' };
      if (result?.outcome?.outcome !== 'selected') return { error: 'The request was cancelled.' };
      if (result.outcome.optionId !== 'upload') return { declined: true, error: 'The user declined to upload the files.' };
      const files = await uploadedFiles(result, attachment);
      if (!files.length) return { error: 'The user uploaded nothing.' };
      if (signal?.aborted) {
        // The command was stopped while the user chose: the files go to the
        // agent as the chat's next message instead.
        log(`${plural(files.length, 'file')} uploaded for ${caller.key} after its codeflower-upload stopped; sending them as a message`);
        deliver(chat, files, asked.message);
        return { files, delivered: true };
      }
      noteAttached(chat, files, asked.message);
      return { files, paths: pathsText(files) };
    }
  };
}
