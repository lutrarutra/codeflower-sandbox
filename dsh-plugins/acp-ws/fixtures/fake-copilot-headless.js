// A stand-in for `copilot --headless --stdio`: Content-Length framed JSON-RPC,
// answering `connect` and `account.getQuota` with FAKE_QUOTA (JSON), or the
// error in FAKE_QUOTA_ERROR. FAKE_QUOTA_SILENT never answers the quota.
import { appendFileSync } from 'node:fs';

const HEADER_END = '\r\n\r\n';
let buffer = Buffer.alloc(0);
if (process.env.FAKE_ARGS_FILE) appendFileSync(process.env.FAKE_ARGS_FILE, `${JSON.stringify(process.argv.slice(2))}\n`);

const send = (message) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}${HEADER_END}`), body]));
};

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf(HEADER_END);
    if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
    buffer = buffer.subarray(end + 4 + length);
    if (message.method === 'connect') {
      // A notification first, as the real one sends some.
      send({ method: 'account.authChanged', params: {} });
      send({ id: message.id, result: { ok: true, protocolVersion: 4, version: 'fake' } });
    } else if (message.method === 'account.getQuota') {
      if (process.env.FAKE_QUOTA_SILENT) continue;
      if (process.env.FAKE_QUOTA_ERROR) send({ id: message.id, error: { code: -32603, message: process.env.FAKE_QUOTA_ERROR } });
      else send({ id: message.id, result: JSON.parse(process.env.FAKE_QUOTA || '{"quotaSnapshots":{}}') });
    } else if (message.id !== undefined) {
      send({ id: message.id, error: { code: -32601, message: 'Method not found' } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
