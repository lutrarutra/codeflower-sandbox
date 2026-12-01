import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import WebSocket from 'ws';
import { createAgents } from '../src/agents.js';
import { startBridge } from '../src/server.js';
import { attachmentBlocks, uploadQuestion, uploadRequest } from '../src/upload-requests.js';

const fakeAgent = fileURLToPath(new URL('../fixtures/fake-acp.js', import.meta.url));
const uploadCommand = fileURLToPath(new URL('../../../bin/codeflower-upload', import.meta.url));
const token = 'u'.repeat(43);

test('checks the request and asks with a dialog of its own', () => {
  assert.throws(() => uploadRequest({ message: '  ' }), /Say what the user should upload/);
  const request = uploadRequest({ message: ' the PDF ', urls: ['https://doi.org/10.1/x', 'file:///etc/passwd'], folder: 'yes' });
  assert.deepEqual(request, { message: 'the PDF', urls: ['https://doi.org/10.1/x'], folder: false });
  const question = uploadQuestion(request);
  assert.match(question.toolCall.toolCallId, /^codeflower-upload-/);
  assert.equal(question.toolCall.content[0].content.text, 'the PDF\n- https://doi.org/10.1/x');
  assert.deepEqual(question.meta, { 'codeflower/upload': request });
  assert.deepEqual(
    question.options.map((option) => option.optionId),
    ['upload', 'decline']
  );
  assert.deepEqual(attachmentBlocks([{ path: '/w/attachments/a.csv', name: 'a.csv', mimeType: 'text/csv', size: 3, snippet: 'a,b' }]), [
    {
      type: 'resource_link',
      uri: 'file:///w/attachments/a.csv',
      name: 'a.csv',
      mimeType: 'text/csv',
      size: 3,
      _meta: { 'codeflower/attachment': { snippet: 'a,b' } }
    }
  ]);
});

async function startUploadBridge(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'codeflower-upload-')));
  const workspace = join(directory, 'state', 'workspace');
  await mkdir(workspace, { recursive: true });
  const environment = { ...process.env, CODEFLOWER_TOKEN: token, CLAUDE_CONFIG_DIR: join(directory, 'claude') };
  await mkdir(environment.CLAUDE_CONFIG_DIR, { recursive: true });
  const agents = createAgents({ nodePath: process.execPath, launch: { claude: fakeAgent }, environment });
  const uploadSocket = join(directory, 'upload.sock');
  const bridge = await startBridge({
    host: '127.0.0.1',
    advertiseHost: 'localhost',
    token,
    connectionFile: join(directory, 'instance.json'),
    instanceId: 'instance-test',
    sessionsDirectory: join(directory, 'state', 'sessions'),
    workspace,
    agents: { claude: agents.claude },
    environment,
    uploadSocket,
    showSocket: join(directory, 'show.sock'),
    browserSocket: join(directory, 'browser.sock'),
    log: (message) => process.env.BRIDGE_DEBUG && console.error(message)
  });
  t.after(async () => {
    await bridge.close();
    await rm(directory, { recursive: true, force: true });
  });
  const env = (sessionId) => ({
    ...process.env,
    CODEFLOWER_UPLOAD_SOCKET: uploadSocket,
    CODEFLOWER_AGENT_NAME: 'claude',
    CLAUDE_CODE_SESSION_ID: sessionId
  });
  // The agent's command, as it runs it.
  const upload = (sessionId, args) =>
    new Promise((resolve) => {
      execFile(process.execPath, [uploadCommand, ...args], { cwd: workspace, env: env(sessionId) }, (error, stdout, stderr) =>
        resolve({ code: error?.code ?? 0, stdout, stderr })
      );
    });
  const started = (sessionId, args) => spawn(process.execPath, [uploadCommand, ...args], { cwd: workspace, env: env(sessionId) });
  return { bridge, workspace, upload, started };
}

test('asks the user for files, which the window uploads into attachments/, and prints their paths', async (t) => {
  const { bridge, workspace, upload, started } = await startUploadBridge(t);
  const chat = await open(bridge.address, 'claude');
  const window = await open(bridge.address);
  t.after(() => {
    chat.close();
    window.close();
  });
  await call(chat, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  const sessionId = (await call(chat, 'session/new', { cwd: workspace, mcpServers: [] })).result.sessionId;
  const attachments = join(workspace, 'attachments');

  // The window uploads a file the way a message's attachments go.
  const send = async (name, content) => {
    const data = Buffer.from(content);
    const { uploadId } = (await call(window, '_codeflower/files/upload', { name, size: data.length })).result;
    await call(window, '_codeflower/files/upload', { uploadId, offset: 0, data: data.toString('base64') });
    return (await call(window, '_codeflower/files/upload', { uploadId, finish: true })).result;
  };

  const asking = upload(sessionId, ['--url', 'https://example.org/paper', 'the', 'PDF', 'of', 'the', 'paper']);
  const asked = await receive(chat, (message) => message.method === 'session/request_permission');
  assert.equal(asked.params._meta['codeflower/bridge'], true);
  assert.deepEqual(asked.params._meta['codeflower/upload'], { message: 'the PDF of the paper', urls: ['https://example.org/paper'], folder: false });
  assert.equal((await call(window, '_codeflower/activity')).result.chats[0].waitingFor, 'permission');
  const sent = await send('paper.pdf', '%PDF-1.7');
  assert.equal(sent.path, join(attachments, 'paper.pdf'));
  chat.send(
    JSON.stringify({
      jsonrpc: '2.0',
      id: asked.id,
      result: {
        outcome: { outcome: 'selected', optionId: 'upload' },
        // Paths outside attachments/ are left out.
        _meta: { 'codeflower/uploaded': [{ path: sent.path, name: 'paper.pdf' }, { path: '/etc/passwd', name: 'passwd' }] }
      }
    })
  );
  const answered = await asking;
  assert.equal(answered.code, 0, answered.stderr);
  assert.equal(answered.stdout.trim(), sent.path);
  const attached = await receive(chat, (message) => message.method === '_codeflower/attached');
  assert.equal(attached.params.sessionId, sessionId);
  assert.equal(attached.params.message, 'the PDF of the paper');
  assert.deepEqual(attached.params.files, [{ path: sent.path, name: 'paper.pdf', size: 8, mimeType: 'application/pdf' }]);

  // Declined.
  const declining = upload(sessionId, ['the', 'raw', 'data']);
  const second = await receive(chat, (message) => message.method === 'session/request_permission');
  chat.send(JSON.stringify({ jsonrpc: '2.0', id: second.id, result: { outcome: { outcome: 'selected', optionId: 'decline' } } }));
  const declined = await declining;
  assert.equal(declined.code, 1);
  assert.match(declined.stderr, /declined/);

  // The command stops before the user answers (a shell tool's timeout): the
  // request stays, and the files come as the chat's next message.
  const child = started(sessionId, ['the', 'supplementary', 'tables']);
  const third = await receive(chat, (message) => message.method === 'session/request_permission');
  child.kill();
  await once(child, 'exit');
  const table = await send('tables.csv', 'a,b\n1,2\n');
  chat.send(
    JSON.stringify({
      jsonrpc: '2.0',
      id: third.id,
      result: {
        outcome: { outcome: 'selected', optionId: 'upload' },
        _meta: { 'codeflower/uploaded': [{ path: table.path, name: 'tables.csv', snippet: 'a,b\n1,2' }] }
      }
    })
  );
  const prompted = await receive(chat, (message) => message.method === '_codeflower/prompted');
  assert.equal(prompted.params.prompt[0].text, 'I uploaded the file you asked for.');
  assert.deepEqual(prompted.params.prompt[1], {
    type: 'resource_link',
    uri: `file://${table.path}`,
    name: 'tables.csv',
    mimeType: 'text/csv',
    size: 8,
    _meta: { 'codeflower/attachment': { snippet: 'a,b\n1,2' } }
  });
});

test('refuses without a message, and outside a chat', async (t) => {
  const { upload } = await startUploadBridge(t);
  assert.equal((await upload('x', [])).code, 2);
  const outside = await upload('no-such-chat', ['the', 'file']);
  assert.equal(outside.code, 1);
  assert.match(outside.stderr, /Cannot tell which chat/);
});

// ---- through the bridge ----

function track(socket) {
  socket.inbox = [];
  socket.waiters = [];
  socket.on('message', (data) => {
    const message = JSON.parse(data.toString());
    const index = socket.waiters.findIndex((waiter) => waiter.predicate(message));
    if (index === -1) socket.inbox.push(message);
    else socket.waiters.splice(index, 1)[0].resolve(message);
  });
  return socket;
}

function receive(socket, predicate) {
  const index = socket.inbox.findIndex(predicate);
  if (index !== -1) return Promise.resolve(socket.inbox.splice(index, 1)[0]);
  return new Promise((resolve) => socket.waiters.push({ predicate, resolve }));
}

let nextId = 1;
async function call(socket, method, params = {}) {
  const id = nextId++;
  socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  return receive(socket, (message) => message.id === id && message.method === undefined);
}

async function open(address, agent) {
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/acp${agent ? `?agent=${agent}` : ''}`, { headers: { authorization: `Bearer ${token}` } });
  await once(socket, 'open');
  return track(socket);
}
