import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAgents, loadRegistry, terminalAuthCommand } from '../src/agents.js';
import { hasSignIn, providersFile } from '../src/agents/copilot/index.js';
import { readCopilotQuota } from '../src/copilot-quota.js';
import { agentEnvironment } from '../src/server.js';

const MODULES = '/opt/codeflower/runtime/node_modules';
const BINARY = `${MODULES}/.bin/copilot`;
const FAKE_HEADLESS = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'fake-copilot-headless.js');

// Copilot with its home (COPILOT_HOME) in a folder of the test's, as the app sets it.
async function setup(t, { launch, environment = {} } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'codeflower-copilot-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agents = (await loadRegistry()).filter(({ descriptor }) => descriptor.id === 'copilot');
  const { copilot } = createAgents({
    nodePath: 'node',
    modules: MODULES,
    ...(launch ? { launch: { copilot: launch } } : {}),
    environment: { COPILOT_HOME: home, ...environment },
    agents
  });
  return { copilot, home };
}

// As `copilot login` writes it: comment lines, then JSON.
const signIn = (home) =>
  writeFile(
    join(home, 'config.json'),
    `// User settings belong in settings.json.\n// This file is managed automatically.\n${JSON.stringify({ loggedInUsers: [{ host: 'https://github.com', login: 'someone' }] }, null, 2)}\n`
  );
const providers = async (copilot) => JSON.parse(await readFile(copilot.env.COPILOT_PROVIDERS_CONFIG, 'utf8'));

// A provider's model list, as OpenAI-compatible endpoints answer GET /models.
async function modelServer(t, ids) {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: ids.map((id) => ({ id, context_length: 32_000 })) }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}/v1`, seen };
}

test("runs the image's binary as an ACP server, its telemetry and updates off", async (t) => {
  const { copilot } = await setup(t);
  assert.deepEqual(await copilot.command(), [BINARY, '--acp', '--stdio']);
  assert.equal(copilot.env.COPILOT_TELEMETRY_DISABLED, 'true');
  assert.equal(copilot.env.COPILOT_AUTO_UPDATE, 'false');
  const script = await (await setup(t, { launch: '/tmp/fake-agent.js' })).copilot.command();
  assert.deepEqual(script, ['node', '/tmp/fake-agent.js', '--acp', '--stdio']);
});

test("leaves its telemetry on where the app's config allows it", async (t) => {
  const { copilot } = await setup(t, { environment: { CODEFLOWER_AGENT_TELEMETRY: '["copilot"]' } });
  assert.equal(copilot.env.COPILOT_TELEMETRY_DISABLED, undefined);
});

test("never gets the sandbox's GitHub tokens, which would replace its sign-in", async (t) => {
  const { copilot } = await setup(t);
  const environment = agentEnvironment({ PATH: '/bin', GH_TOKEN: 'gho_gh', GITHUB_TOKEN: 'ghs_x', COPILOT_GITHUB_TOKEN: 'from-host' }, copilot.env);
  assert.equal('GH_TOKEN' in environment, false);
  assert.equal('GITHUB_TOKEN' in environment, false);
  assert.equal('COPILOT_GITHUB_TOKEN' in environment, false);
  assert.equal(environment.PATH, '/bin');
  // Other agents keep them, for `gh`.
  assert.equal(agentEnvironment({ GH_TOKEN: 'gho_gh' }, {}).GH_TOKEN, 'gho_gh');
});

test('tells Copilot that windows are people and tasks are not', async (t) => {
  const { copilot } = await setup(t);
  assert.equal(copilot.clientCapabilities._meta['github.com/copilot'].interactive, true);
  assert.equal(copilot.taskClientCapabilities._meta['github.com/copilot'].interactive, false);
});

test('signs in with `copilot login` and its device code, as its ACP server announces it', async (t) => {
  const { copilot } = await setup(t);
  const announced = {
    id: 'copilot-login',
    name: 'Log in with Copilot CLI',
    _meta: { 'terminal-auth': { command: BINARY, args: ['login'], label: 'Copilot Login' } }
  };
  const [method] = copilot.authMethods([announced]);
  assert.deepEqual(await terminalAuthCommand(copilot, method), [BINARY, 'login', '--device-code']);
  assert.deepEqual(copilot.authMethods([method]), [method]);
});

test('is signed in with a GitHub sign-in in its home', async (t) => {
  const { copilot, home } = await setup(t);
  assert.equal(await copilot.signedIn(), false);
  assert.equal(await copilot.authKind(), undefined);
  await signIn(home);
  assert.equal(await copilot.signedIn(), true);
  assert.equal(await copilot.authKind(), 'subscription');
  assert.equal(hasSignIn({ loggedInUsers: [] }), false);
  assert.equal(hasSignIn({ lastLoggedInUser: { login: 'x' } }), true);
});

test("takes the config's GitHub token in its environment, but no classic one", async (t) => {
  const { copilot } = await setup(t);
  assert.match(await copilot.provideKey('ghp_0123'), /fine-grained/);
  assert.equal(copilot.env.COPILOT_GITHUB_TOKEN, undefined);
  assert.equal(await copilot.provideKey('github_pat_0123'), undefined);
  assert.equal(copilot.env.COPILOT_GITHUB_TOKEN, 'github_pat_0123');
  assert.equal(await copilot.signedIn(), true);
  assert.equal(await copilot.authKind(), 'subscription');
  assert.equal(agentEnvironment({}, copilot.env).COPILOT_GITHUB_TOKEN, 'github_pat_0123');
});

test('keeps a GitHub sign-in over the token', async (t) => {
  const { copilot, home } = await setup(t);
  await signIn(home);
  assert.match(await copilot.provideKey('github_pat_0123'), /kept the existing GitHub sign-in/);
  assert.equal(copilot.env.COPILOT_GITHUB_TOKEN, undefined);
});

test("calls a provider through the key proxy, with this run's providers.json and its models", async (t) => {
  const { copilot } = await setup(t);
  copilot.useEndpoint({ provider: 'openai', models: ['gpt-6-sol', 'gpt-6-luna'] });
  assert.equal(await copilot.provideKey('sk-cfproxy-0011'), undefined);
  copilot.useKeyProxy('http://127.0.0.1:3129/copilot');
  // Without a GitHub sign-in, new chats start on the provider's first model.
  assert.deepEqual(await copilot.command(), [BINARY, '--acp', '--stdio', '--model', 'openai/gpt-6-sol']);
  assert.deepEqual(await providers(copilot), {
    providers: [{ name: 'openai', type: 'openai', baseUrl: 'http://127.0.0.1:3129/copilot', apiKey: 'sk-cfproxy-0011' }],
    models: [
      { id: 'gpt-6-sol', provider: 'openai' },
      { id: 'gpt-6-luna', provider: 'openai' }
    ]
  });
  assert.equal(copilot.env.CODEFLOWER_COPILOT_API_KEY, undefined);
  assert.equal(await copilot.signedIn(), true);
  assert.equal(await copilot.authKind(), 'api_key');
});

test("speaks Anthropic's API to Anthropic", async (t) => {
  const { copilot } = await setup(t);
  copilot.useEndpoint({ provider: 'anthropic', models: ['claude-haiku-5-5'] });
  await copilot.provideKey('sk-ant-api03-cfproxy-0011');
  copilot.useKeyProxy('http://127.0.0.1:3129/copilot');
  await copilot.command();
  const [provider] = (await providers(copilot)).providers;
  assert.equal(provider.type, 'anthropic');
  assert.equal(provider.baseUrl, 'http://127.0.0.1:3129/copilot');
});

test('keeps a key the proxy does not carry out of the file, and lists an endpoint of its own', async (t) => {
  const { copilot } = await setup(t);
  const server = await modelServer(t, ['qwen-coder', 'llama']);
  copilot.useEndpoint({ baseURL: server.url });
  await copilot.provideKey('own-secret');
  await copilot.command();
  const content = await providers(copilot);
  assert.deepEqual(content.providers, [{ name: 'codeflower', type: 'openai', baseUrl: server.url, apiKeyCommand: 'printenv CODEFLOWER_COPILOT_API_KEY' }]);
  assert.deepEqual(
    content.models.map((model) => model.id),
    ['llama', 'qwen-coder']
  );
  assert.equal(content.models[0].maxContextWindowTokens, 32_000);
  assert.equal(copilot.env.CODEFLOWER_COPILOT_API_KEY, 'own-secret');
  assert.equal(server.seen[0].authorization, 'Bearer own-secret');
  assert.equal((await readFile(copilot.env.COPILOT_PROVIDERS_CONFIG, 'utf8')).includes('own-secret'), false);
});

test("adds the config's provider to the user's own providers.json, replacing one of the same name", async (t) => {
  const { copilot, home } = await setup(t);
  await writeFile(
    join(home, 'providers.json'),
    JSON.stringify({
      providers: [
        { name: 'ollama', type: 'openai', baseUrl: 'http://127.0.0.1:11434/v1' },
        { name: 'openai', type: 'openai', baseUrl: 'https://old.example/v1' }
      ],
      models: [
        { id: 'llama3', provider: 'ollama' },
        { id: 'old', provider: 'openai' }
      ]
    })
  );
  copilot.useEndpoint({ provider: 'openai', models: ['gpt-6-sol'] });
  await copilot.provideKey('sk-cfproxy-0011');
  copilot.useKeyProxy('http://127.0.0.1:3129/copilot');
  await copilot.command();
  const content = await providers(copilot);
  assert.deepEqual(content.providers.map((provider) => provider.name), ['ollama', 'openai']);
  assert.equal(content.providers[1].baseUrl, 'http://127.0.0.1:3129/copilot');
  assert.deepEqual(content.models.map((model) => `${model.provider}/${model.id}`), ['ollama/llama3', 'openai/gpt-6-sol']);
});

test("leaves new chats on GitHub's models when signed in with GitHub too", async (t) => {
  const { copilot, home } = await setup(t);
  await signIn(home);
  copilot.useEndpoint({ provider: 'openai', models: ['gpt-6-sol'] });
  await copilot.provideKey('sk-cfproxy-0011');
  copilot.useKeyProxy('http://127.0.0.1:3129/copilot');
  assert.deepEqual(await copilot.command(), [BINARY, '--acp', '--stdio']);
});

test('says when a provider it does not know has no base_url', async (t) => {
  const { copilot } = await setup(t);
  copilot.useEndpoint({ provider: 'mystery', models: ['m'] });
  await copilot.provideKey('k');
  assert.deepEqual(await copilot.command(), [BINARY, '--acp', '--stdio']);
  assert.equal(copilot.env.COPILOT_PROVIDERS_CONFIG, undefined);
});

test("sets up `copilot` in the shell terminal: without the sandbox's GitHub tokens, with this run's settings", async (t) => {
  const { copilot } = await setup(t);
  assert.equal(copilot.shellAlways, true);
  await copilot.provideKey('github_pat_0123');
  const { PATH: folder, ...variables } = await copilot.shellEnvironment();
  assert.deepEqual(variables, { COPILOT_TELEMETRY_DISABLED: 'true', COPILOT_GITHUB_TOKEN: 'github_pat_0123' });
  const wrapper = await readFile(join(folder, 'copilot'), 'utf8');
  assert.match(wrapper, /exec 'env' '-u' 'GH_TOKEN' '-u' 'GITHUB_TOKEN' '\/opt\/codeflower\/runtime\/node_modules\/\.bin\/copilot' "\$@"/);
});

test('opens its terminal UI alone on a new, the last, a picked or a named chat, and has no chat terminals', async (t) => {
  const { copilot } = await setup(t);
  assert.deepEqual(await copilot.soloCommand({}), [BINARY]);
  assert.deepEqual(await copilot.soloCommand({ resume: 'last' }), [BINARY, '--continue']);
  assert.deepEqual(await copilot.soloCommand({ resume: 'pick' }), [BINARY, '--resume']);
  assert.deepEqual(await copilot.soloCommand({ resume: 'abc' }), [BINARY, '--resume', 'abc']);
  assert.equal(copilot.tuiCommand, undefined);
});

test('names the chat its terminal UI changed last, from its session folders', async (t) => {
  const { copilot, home } = await setup(t);
  assert.equal(await copilot.lastSession({ since: 0 }), undefined);
  for (const [id, seconds] of [
    ['11111111-1111-1111-1111-111111111111', 1000],
    ['22222222-2222-2222-2222-222222222222', 2000]
  ]) {
    await mkdir(join(home, 'session-state', id), { recursive: true });
    const events = join(home, 'session-state', id, 'events.jsonl');
    await writeFile(events, '{}\n');
    await utimes(events, seconds, seconds);
  }
  assert.equal(await copilot.lastSession({ since: 0 }), '22222222-2222-2222-2222-222222222222');
  assert.equal(await copilot.lastSession({ since: 3_000_000 }), undefined);
});

test("reads the account's quota from a headless Copilot of its own", async (t) => {
  const { copilot } = await setup(t, { launch: FAKE_HEADLESS });
  const argsFile = join(await mkdtemp(join(tmpdir(), 'codeflower-copilot-args-')), 'args');
  const quota = {
    quotaSnapshots: {
      premium_interactions: {
        isUnlimitedEntitlement: false,
        entitlementRequests: 1500,
        usedRequests: 300,
        usageAllowedWithExhaustedQuota: false,
        remainingPercentage: 80,
        overage: 0,
        overageAllowedWithExhaustedQuota: false,
        resetDate: '2027-01-01T00:00:00.000Z'
      },
      chat: { isUnlimitedEntitlement: true, entitlementRequests: -1, usedRequests: 0, remainingPercentage: 100 }
    }
  };
  const result = await copilot.readLimits({ env: { ...process.env, FAKE_QUOTA: JSON.stringify(quota), FAKE_ARGS_FILE: argsFile } });
  assert.deepEqual(result, {
    limits: [{ id: 'monthly', label: 'Monthly', usedPercent: 20, resetsAt: '2027-01-01T00:00:00.000Z' }]
  });
  assert.deepEqual(JSON.parse(await readFile(argsFile, 'utf8')), ['--headless', '--no-auto-update', '--stdio', '--log-level', 'none', '--log-dir', join(tmpdir(), 'codeflower-copilot-quota')]);
  assert.equal(copilot.limitsPollMs, 10 * 60_000, 'a window asking reads it every 10 minutes, not every minute');
});

test('a headless Copilot that is not signed in, or does not answer, fails the reading', async () => {
  const command = ['node', FAKE_HEADLESS];
  await assert.rejects(
    readCopilotQuota(command, { ...process.env, FAKE_QUOTA_ERROR: 'Not authenticated. Please authenticate first.' }),
    /Not authenticated/
  );
  await assert.rejects(readCopilotQuota(command, { ...process.env, FAKE_QUOTA_SILENT: '1' }, { timeoutMs: 300 }), /did not answer in time/);
  await assert.rejects(readCopilotQuota(['node', '-e', 'process.exit(0)'], process.env), /ended before answering/);
});

test('providersFile keeps the rest of the user’s file', () => {
  const content = providersFile({
    own: { providers: [], models: [], extra: true },
    endpoint: { baseURL: 'http://llm/v1', provider: 'vllm' },
    baseUrl: 'http://llm/v1',
    inSandbox: false,
    models: [{ id: 'm', name: 'Model M' }]
  });
  assert.deepEqual(content, {
    extra: true,
    providers: [{ name: 'vllm', type: 'openai', baseUrl: 'http://llm/v1' }],
    models: [{ id: 'm', provider: 'vllm', name: 'Model M' }]
  });
});
