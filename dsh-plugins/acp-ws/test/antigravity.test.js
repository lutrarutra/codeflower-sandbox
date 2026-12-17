import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createAgents, loadRegistry, terminalAuthCommand } from '../src/agents.js';
import { agentEnvironment } from '../src/server.js';

const BINARY = '/opt/codeflower/agents/antigravity/antigravity';

// Antigravity with its home (~/.gemini) in a folder of the test's, as the app sets it.
async function setup(t, { launch, environment = {} } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'codeflower-antigravity-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agents = (await loadRegistry()).filter(({ descriptor }) => descriptor.id === 'antigravity');
  const { antigravity } = createAgents({
    nodePath: 'node',
    modules: '/opt/codeflower/runtime/node_modules',
    ...(launch ? { launch: { antigravity: launch } } : {}),
    environment: { CODEFLOWER_ANTIGRAVITY_HOME: home, ...environment },
    agents
  });
  return { antigravity, home };
}

async function signIn(home, token = '{"token":"t"}', file = 'antigravity-oauth-token') {
  await mkdir(join(home, 'antigravity-cli'), { recursive: true });
  await writeFile(join(home, 'antigravity-cli', file), token);
}

const authState = async (home) => JSON.parse(await readFile(join(home, 'antigravity-cli/cache/acp-auth-state.json'), 'utf8'));

test('runs the program the app binds in, absolute rather than in node_modules, with its telemetry off', async (t) => {
  assert.deepEqual(await (await setup(t)).antigravity.command(), [BINARY, 'acp', '--disable-telemetry']);
  const script = await (await setup(t, { launch: '/tmp/fake-agent.js' })).antigravity.command();
  assert.deepEqual(script, ['node', '/tmp/fake-agent.js', 'acp', '--disable-telemetry']);
});

test("leaves its telemetry on where the app's config allows it", async (t) => {
  const { antigravity } = await setup(t, { environment: { CODEFLOWER_AGENT_TELEMETRY: '["antigravity"]' } });
  assert.deepEqual(await antigravity.command(), [BINARY, 'acp']);
  for (const value of ['["claude"]', 'not json', '{"antigravity":true}']) {
    const other = await setup(t, { environment: { CODEFLOWER_AGENT_TELEMETRY: value } });
    assert.deepEqual(await other.antigravity.command(), [BINARY, 'acp', '--disable-telemetry']);
  }
  // The agent never sees the list.
  assert.equal(agentEnvironment({ CODEFLOWER_AGENT_TELEMETRY: '["antigravity"]', PATH: '/bin' }).CODEFLOWER_AGENT_TELEMETRY, undefined);
});

test('signs in from the terminal with the command its ACP server announces', async (t) => {
  const { antigravity } = await setup(t);
  const method = { id: 'terminal-login', name: 'Log in from the terminal', type: 'terminal', args: ['--login'] };
  assert.deepEqual(await terminalAuthCommand(antigravity, method), [BINARY, 'acp', '--disable-telemetry', '--login']);
});

test('offers only its terminal sign-in, the others needing a browser or a key from its environment', async (t) => {
  const { antigravity } = await setup(t);
  const methods = [
    { id: 'oauth-personal', name: 'Continue with Google' },
    { id: 'gemini-api-key', name: 'Gemini API key' },
    { id: 'agent-platform', name: 'Gemini Enterprise Agent Platform' },
    { id: 'terminal-login', name: 'Log in from the terminal', type: 'terminal', args: ['--login'] }
  ];
  assert.deepEqual(antigravity.authMethods(methods).map((method) => method.id), ['terminal-login']);
});

test('turns off its self-updater, the copy being read-only and updated by the app', async (t) => {
  assert.equal((await setup(t)).antigravity.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
});

test('is signed in with a Google sign-in, unless a failed refresh emptied the token', async (t) => {
  const { antigravity, home } = await setup(t);
  assert.equal(await antigravity.signedIn(), false);
  await signIn(home, '{"token":null}');
  assert.equal(await antigravity.signedIn(), false);
  await signIn(home, '');
  assert.equal(await antigravity.signedIn(), false);
  await signIn(home);
  assert.equal(await antigravity.signedIn(), true);

  // 1.5.31 keeps it in a file of another name.
  const unified = await setup(t);
  await signIn(unified.home, '{"token":null,"unified":true}', 'antigravity-oauth-token-unified');
  assert.equal(await unified.antigravity.signedIn(), false);
  await signIn(unified.home, '{"token":{"access_token":"a"},"auth_method":"oauth","unified":true}', 'antigravity-oauth-token-unified');
  assert.equal(await unified.antigravity.signedIn(), true);
  assert.equal(await unified.antigravity.authKind(), 'subscription');
  assert.equal(await antigravity.authKind(), 'subscription');
});

test("takes the config's key in its environment and its ACP server's key method, never in its files", async (t) => {
  const { antigravity, home } = await setup(t);
  assert.equal(await antigravity.provideKey('AIza-key'), undefined);
  assert.equal(antigravity.env.GEMINI_API_KEY, 'AIza-key');
  assert.deepEqual(await authState(home), { methodId: 'gemini-api-key' });
  assert.equal(await antigravity.signedIn(), true);
  assert.equal(await antigravity.authKind(), 'api_key');
  assert.doesNotMatch(await readFile(join(home, 'antigravity-cli/cache/acp-auth-state.json'), 'utf8'), /AIza/);
  // Its terminal UI does not read that method: it gets the setting for the session.
  assert.deepEqual(await antigravity.soloCommand({}), [BINARY, '--settings', '{"modelProvider":"gemini"}']);
});

test('keeps a Google sign-in over the key', async (t) => {
  const { antigravity, home } = await setup(t);
  await signIn(home);
  assert.match(await antigravity.provideKey('AIza-key'), /kept/);
  assert.equal(antigravity.env.GEMINI_API_KEY, undefined);
  await assert.rejects(readFile(join(home, 'antigravity-cli/cache/acp-auth-state.json')));
  assert.deepEqual(await antigravity.soloCommand({}), [BINARY]);
});

test('forgets the key method without a key in the config, and nothing else', async (t) => {
  const { antigravity, home } = await setup(t);
  assert.equal(await antigravity.forgetPlaceholder(), false);
  await mkdir(join(home, 'antigravity-cli/cache'), { recursive: true });
  await writeFile(join(home, 'antigravity-cli/cache/acp-auth-state.json'), '{"methodId":"oauth-personal"}');
  assert.equal(await antigravity.forgetPlaceholder(), false);
  await writeFile(join(home, 'antigravity-cli/cache/acp-auth-state.json'), '{"methodId":"gemini-api-key"}');
  assert.equal(await antigravity.forgetPlaceholder(), true);
  await assert.rejects(readFile(join(home, 'antigravity-cli/cache/acp-auth-state.json')));
  // A run that has the key keeps it.
  const keyed = await setup(t);
  await keyed.antigravity.provideKey('AIza-key');
  assert.equal(await keyed.antigravity.forgetPlaceholder(), false);
});

test('calls the Gemini API through the key proxy, also from the shell terminal', async (t) => {
  const { antigravity } = await setup(t);
  assert.deepEqual(await antigravity.shellEnvironment(), {});
  await antigravity.provideKey('AIza-cfproxy-0123');
  antigravity.useKeyProxy('http://127.0.0.1:3129/antigravity');
  assert.equal(antigravity.env.GOOGLE_GEMINI_BASE_URL, 'http://127.0.0.1:3129/antigravity');
  const { PATH: folder, ...variables } = await antigravity.shellEnvironment();
  t.after(() => rm(folder, { recursive: true, force: true }));
  assert.deepEqual(variables, { GEMINI_API_KEY: 'AIza-cfproxy-0123', GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:3129/antigravity' });
  assert.match(await readFile(join(folder, 'agy'), 'utf8'), /exec '\/opt\/codeflower\/agents\/antigravity\/antigravity' '--settings' '\{"modelProvider":"gemini"\}' "\$@"/);
});

test('opens its terminal UI alone on a new, the last or a named chat, and has no chat terminals', async (t) => {
  const { antigravity } = await setup(t);
  assert.deepEqual(await antigravity.soloCommand({}), [BINARY]);
  assert.deepEqual(await antigravity.soloCommand({ resume: 'last' }), [BINARY, '--continue']);
  assert.deepEqual(await antigravity.soloCommand({ resume: 'pick' }), [BINARY]);
  assert.deepEqual(await antigravity.soloCommand({ resume: '580425fd-dd09-47d7-9190-98c2204e1b9c' }), [
    BINARY,
    '--conversation',
    '580425fd-dd09-47d7-9190-98c2204e1b9c'
  ]);
  assert.equal(antigravity.tuiCommand, undefined);
});

test('names the chat its terminal UI changed last, from its conversation files', async (t) => {
  const { antigravity, home } = await setup(t);
  assert.equal(await antigravity.lastSession({ since: 0 }), undefined);
  const folder = join(home, 'antigravity-cli', 'conversations');
  await mkdir(folder, { recursive: true });
  const older = '11111111-1111-4111-8111-111111111111';
  const newer = '22222222-2222-4222-8222-222222222222';
  await writeFile(join(folder, `${older}.db`), '');
  await writeFile(join(folder, `${newer}.db`), '');
  await writeFile(join(folder, `${newer}.db-wal`), '');
  const past = new Date(Date.now() - 60_000);
  await utimes(join(folder, `${older}.db`), past, past);
  assert.equal(await antigravity.lastSession({ since: 0 }), newer);
  assert.equal(await antigravity.lastSession({ since: Date.now() + 60_000 }), undefined);
});
