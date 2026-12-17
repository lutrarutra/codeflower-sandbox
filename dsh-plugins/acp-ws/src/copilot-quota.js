import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// GitHub Copilot's ACP server does not tell its account's quota, so the bridge
// asks a short-lived `copilot --headless` of its own, with the same login,
// through the Copilot SDK's public `account.getQuota`. Its protocol is
// JSON-RPC with Content-Length framing; it never touches a chat.

const TIMEOUT_MS = 15_000;
// No log: it still opens an empty file per process, so that goes to /tmp
// rather than into the project's harness/copilot/logs.
const QUIET = ['--log-level', 'none', '--log-dir', join(tmpdir(), 'codeflower-copilot-quota')];
const HEADER_END = '\r\n\r\n';

export function readCopilotQuota(command, env, { timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], [...command.slice(1), '--headless', '--no-auto-update', '--stdio', ...QUIET], {
      env,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    const pending = new Map();
    let nextId = 1;
    let settled = false;
    let buffer = Buffer.alloc(0);
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill('SIGTERM');
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error('copilot --headless did not answer in time')), timeoutMs);
    const send = (message) => {
      const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
      child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}${HEADER_END}`), body]));
    };
    const request = (method, params) =>
      new Promise((answer, fail) => {
        const id = nextId++;
        pending.set(id, { answer, fail });
        send({ id, method, params });
      });
    const receive = (message) => {
      if (typeof message?.method === 'string') {
        // Its requests to the client (none are expected) get a refusal, not silence.
        if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'Method not found' } });
        return;
      }
      const waiter = pending.get(message?.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.fail(new Error(message.error.message ?? 'copilot --headless refused'));
      else waiter.answer(message.result);
    };

    child.once('error', (error) => finish(error));
    child.once('close', () => finish(new Error('copilot --headless ended before answering')));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const end = buffer.indexOf(HEADER_END);
        if (end < 0) return;
        const length = Number(/content-length:\s*(\d+)/i.exec(buffer.subarray(0, end).toString())?.[1]);
        if (!Number.isFinite(length)) {
          finish(new Error('copilot --headless sent a message without its length'));
          return;
        }
        if (buffer.length < end + HEADER_END.length + length) return;
        const body = buffer.subarray(end + HEADER_END.length, end + HEADER_END.length + length);
        buffer = buffer.subarray(end + HEADER_END.length + length);
        let message;
        try {
          message = JSON.parse(body.toString());
        } catch {
          continue;
        }
        receive(message);
      }
    });

    void (async () => {
      await request('connect', { supportedTaskKinds: ['agent', 'client', 'shell'] });
      return request('account.getQuota', {});
    })().then(
      (result) => finish(undefined, result),
      (error) => finish(error)
    );
  });
}
