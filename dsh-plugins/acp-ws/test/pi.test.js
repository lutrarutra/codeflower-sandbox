import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createAgents, loadRegistry } from '../src/agents.js';
import codeflowerExtension from '../src/agents/pi/codeflower-extension.js';
import { endpointProvider, mcpConfig, mcpName, piAiCompat, proxiedModels } from '../src/agents/pi/extension-support.js';
import { adjustResult, signInMethods, storedCredentials } from '../src/agents/pi/index.js';
import { gatedResources, trustDecision, trustQuestion, writeTrust } from '../src/agents/pi/trust.js';

const run = promisify(execFile);
const MODULES = '/opt/codeflower/runtime/node_modules';
const PI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'agents', 'pi');
const LAUNCH = join(PI, 'launch.sh');

const temporary = async (t, prefix) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
};

// Pi with its home (PI_CODING_AGENT_DIR) in a folder of the test's, as the app sets it.
async function setup(t, { environment = {} } = {}) {
  const home = await temporary(t, 'codeflower-pi-');
  const agents = (await loadRegistry()).filter(({ descriptor }) => descriptor.id === 'pi');
  const { pi } = createAgents({ nodePath: 'node', modules: MODULES, environment: { PI_CODING_AGENT_DIR: home, ...environment }, agents });
  return { pi, home };
}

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

test("runs pi's ACP adapter, which starts the store's pi through code flower's launcher, offline", async (t) => {
  const { pi } = await setup(t);
  assert.deepEqual(await pi.command(), ['node', `${MODULES}/pi-acp/dist/index.js`]);
  assert.equal(pi.env.PI_ACP_PI_COMMAND, LAUNCH);
  assert.equal(pi.env.CODEFLOWER_PI_CLI, `${MODULES}/@earendil-works/pi-coding-agent/dist/bundle/cli.js`);
  assert.equal(pi.env.CODEFLOWER_PI_NPM, '/opt/codeflower/runtime/pi-npm');
  assert.equal(pi.env.CODEFLOWER_PI_NODE, 'node');
  assert.equal(pi.env.PI_OFFLINE, '1');
  assert.equal(pi.env.PI_SKIP_VERSION_CHECK, '1');
  assert.match(pi.env.PI_SELF_UPDATE_COMMAND, /^echo /);
  // `pi` in the chat's own commands, e.g. `pi install` when asked for a package.
  assert.equal(pi.env.PATH.split(':')[0], join(PI, 'bin'));
});

test("pi-acp's sign-in opens pi's /login, and says what an account sign-in means", () => {
  const [terminal, other] = signInMethods([
    { id: 'pi_terminal_login', name: 'Login', type: 'terminal', args: ['--terminal-login'] },
    { id: 'other', name: 'Other' }
  ]);
  assert.equal(terminal.id, 'pi_terminal_login');
  assert.deepEqual(terminal.args, ['--terminal-login']);
  assert.match(terminal.description, /\/login/);
  assert.match(terminal.description, /terms/);
  assert.deepEqual(other, { id: 'other', name: 'Other' });
});

test('thinking is the effort setting, not a second mode picker; HTTP MCP servers are taken', () => {
  const result = {
    agentCapabilities: { loadSession: true, mcpCapabilities: { http: false, sse: false } },
    modes: { currentModeId: 'medium', availableModes: [{ id: 'medium', name: 'Thinking: medium' }] },
    configOptions: [{ id: 'thought_level', category: 'thought_level' }]
  };
  const adjusted = adjustResult(result);
  assert.equal(adjusted.modes, undefined);
  assert.deepEqual(adjusted.configOptions, result.configOptions);
  assert.deepEqual(adjusted.agentCapabilities.mcpCapabilities, { http: true, sse: false });
  assert.equal(adjusted.agentCapabilities.loadSession, true);
  // Nothing to change: the bridge keeps its own.
  assert.equal(adjustResult({ agentCapabilities: { mcpCapabilities: { http: true } } }), undefined);
  assert.equal(adjustResult(undefined), undefined);
});

test("signed in with a key or an account in pi's auth.json, or with the app's provider", async (t) => {
  assert.deepEqual(storedCredentials(undefined), { any: false, account: false });
  assert.deepEqual(storedCredentials({ openrouter: { type: 'api_key', key: 'x' } }), { any: true, account: false });
  assert.deepEqual(storedCredentials({ 'openai-codex': { type: 'oauth', access: 'x' } }), { any: true, account: true });

  const { pi, home } = await setup(t);
  assert.equal(await pi.signedIn(), false);
  assert.equal(await pi.authKind(), undefined);
  await writeFile(join(home, 'auth.json'), JSON.stringify({ openrouter: { type: 'api_key', key: 'sk-or-x' } }));
  assert.equal(await pi.signedIn(), true);
  assert.equal(await pi.authKind(), 'api_key');
  await writeFile(join(home, 'auth.json'), JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: 'x' } }));
  assert.equal(await pi.authKind(), 'subscription');

  const other = (await setup(t)).pi;
  other.useEndpoint({ provider: 'openrouter' });
  assert.equal(await other.signedIn(), true);
  assert.equal(await other.authKind(), 'api_key');
});

test("a provider pi knows: its key where pi reads it, its models through the key proxy", async (t) => {
  const { pi } = await setup(t);
  assert.match(await pi.provideKey('sk-cfproxy-1'), /agents\.pi\.provider/);
  pi.useEndpoint({ provider: 'openrouter' });
  assert.equal(await pi.provideKey('sk-cfproxy-1'), undefined);
  pi.useKeyProxy('http://127.0.0.1:9/proxy/pi/openrouter');
  await pi.command();
  assert.equal(pi.env.OPENROUTER_API_KEY, 'sk-cfproxy-1');
  assert.deepEqual(JSON.parse(pi.env.CODEFLOWER_PI_PROXY), {
    openrouter: { url: 'http://127.0.0.1:9/proxy/pi/openrouter', upstream: 'https://openrouter.ai/api' }
  });
  assert.equal(pi.env.CODEFLOWER_PI_ENDPOINT, undefined);
  assert.equal(pi.env.CODEFLOWER_PI_MODEL, undefined);

  // Another provider later: the first one's variables go.
  pi.useEndpoint({ provider: 'anthropic' });
  await pi.command();
  assert.equal(pi.env.OPENROUTER_API_KEY, undefined);
  assert.equal(pi.env.ANTHROPIC_API_KEY, 'sk-cfproxy-1');
  assert.equal(JSON.parse(pi.env.CODEFLOWER_PI_PROXY).anthropic.upstream, 'https://api.anthropic.com');
});

test('an endpoint of the user\'s own: a provider with the models it serves, which a new chat starts on', async (t) => {
  const server = await modelServer(t, ['qwen3-coder', 'llama-4']);
  const { pi, home } = await setup(t);
  pi.useEndpoint({ baseURL: server.url });
  await pi.provideKey('secret');
  await pi.command();
  assert.deepEqual(JSON.parse(pi.env.CODEFLOWER_PI_ENDPOINT), {
    name: 'codeflower',
    baseUrl: server.url,
    api: 'openai-completions',
    models: [
      { id: 'llama-4', contextWindow: 32_000 },
      { id: 'qwen3-coder', contextWindow: 32_000 }
    ]
  });
  assert.equal(pi.env.CODEFLOWER_PI_API_KEY, 'secret');
  assert.equal(pi.env.CODEFLOWER_PI_MODEL, 'codeflower/llama-4');
  assert.equal(server.seen[0].authorization, 'Bearer secret');

  // Listed models, a name of its own, and pi's own key: no model is chosen for it.
  await writeFile(join(home, 'auth.json'), JSON.stringify({ openrouter: { type: 'api_key', key: 'x' } }));
  pi.useEndpoint({ baseURL: 'http://cluster:8000/v1', provider: 'vllm', models: ['m1'] });
  pi.useKeyProxy('http://127.0.0.1:9/proxy/pi/endpoint');
  await pi.command();
  const endpoint = JSON.parse(pi.env.CODEFLOWER_PI_ENDPOINT);
  assert.equal(endpoint.name, 'vllm');
  assert.equal(endpoint.baseUrl, 'http://127.0.0.1:9/proxy/pi/endpoint');
  assert.deepEqual(endpoint.models, [{ id: 'm1' }]);
  assert.equal(pi.env.CODEFLOWER_PI_MODEL, undefined);
});

test("the app's MCP servers go to a file code flower's extension reads, as pi-acp passes none on", async (t) => {
  const { pi } = await setup(t);
  const servers = [{ name: 'echo', command: 'node', args: ['echo.js'], env: [] }];
  pi.useMcpServers(servers);
  assert.deepEqual(JSON.parse(await readFile(pi.env.CODEFLOWER_PI_MCP_FILE, 'utf8')), servers);
  t.after(() => rm(dirname(pi.env.CODEFLOWER_PI_MCP_FILE), { recursive: true, force: true }));
  pi.useMcpServers([]);
  assert.deepEqual(JSON.parse(await readFile(pi.env.CODEFLOWER_PI_MCP_FILE, 'utf8')), []);
});

test("a workspace's own pi settings: asked once, in the chat, and kept in pi's trust.json", async (t) => {
  const workspace = await temporary(t, 'codeflower-pi-workspace-');
  const { pi, home } = await setup(t);
  const questions = [];
  const ask = (answer) => async (question) => {
    questions.push(question);
    return answer;
  };

  // Nothing of its own: nothing to ask.
  await pi.sessionStarted({ cwd: workspace, ask: ask(undefined) });
  assert.equal(questions.length, 0);

  await mkdir(join(workspace, '.pi', 'extensions'), { recursive: true });
  await writeFile(join(workspace, '.pi', 'settings.json'), '{}');
  // Two chats at once ask one question.
  const selected = { outcome: { outcome: 'selected', optionId: 'trust' } };
  await Promise.all([pi.sessionStarted({ cwd: workspace, ask: ask(selected) }), pi.sessionStarted({ cwd: workspace, ask: ask(selected) })]);
  assert.equal(questions.length, 1);
  assert.deepEqual(questions[0].toolCall.rawInput.resources, ['.pi/settings.json', '.pi/extensions']);
  assert.deepEqual(
    questions[0].options.map(({ optionId, kind }) => [optionId, kind]),
    [
      ['trust', 'allow_always'],
      ['distrust', 'reject_always']
    ]
  );
  assert.deepEqual(JSON.parse(await readFile(join(home, 'trust.json'), 'utf8')), { [workspace]: true });
  await pi.sessionStarted({ cwd: workspace, ask: ask(selected) });
  assert.equal(questions.length, 1);

  // A dismissed question is asked again next time; a refusal is kept.
  const other = await temporary(t, 'codeflower-pi-workspace-');
  await mkdir(join(other, '.pi', 'prompts'), { recursive: true });
  await pi.sessionStarted({ cwd: other, ask: ask({ outcome: { outcome: 'cancelled' } }) });
  assert.equal(await trustDecision(home, other), undefined);
  await pi.sessionStarted({ cwd: other, ask: ask({ outcome: { outcome: 'selected', optionId: 'distrust' } }) });
  assert.equal(await trustDecision(home, other), false);
  assert.equal(questions.length, 3);
});

test('trust: what needs it, and the closest decision above a folder', async (t) => {
  const root = await temporary(t, 'codeflower-pi-trust-');
  const repository = join(root, 'repository');
  const nested = join(repository, 'analysis');
  await mkdir(join(repository, '.git'), { recursive: true });
  await mkdir(join(repository, '.agents', 'skills'), { recursive: true });
  await mkdir(nested, { recursive: true });
  assert.deepEqual(await gatedResources(repository), ['.agents/skills']);
  assert.deepEqual(await gatedResources(nested), [join(repository, '.agents', 'skills')]);
  // Not above the repository's root.
  await mkdir(join(root, '.agents', 'skills'), { recursive: true });
  await rm(join(repository, '.agents'), { recursive: true });
  assert.deepEqual(await gatedResources(nested), []);

  const home = await temporary(t, 'codeflower-pi-home-');
  assert.equal(await trustDecision(home, nested), undefined);
  await writeTrust(home, repository, true);
  assert.equal(await trustDecision(home, nested), true);
  await writeTrust(home, nested, false);
  assert.equal(await trustDecision(home, nested), false);
  assert.equal(await trustDecision(home, repository), true);
  assert.match(trustQuestion(nested, ['.pi/extensions']).toolCall.title, /analysis/);
});

test("`pi` in the shell and `codeflower tui`: the launcher, with the chats' variables", async (t) => {
  const { pi, home } = await setup(t);
  pi.useEndpoint({ provider: 'openrouter' });
  await pi.provideKey('sk-cfproxy-2');
  pi.useKeyProxy('http://127.0.0.1:9/proxy/pi/openrouter');
  const environment = await pi.shellEnvironment();
  t.after(() => rm(environment.PATH, { recursive: true, force: true }));
  assert.match(await readFile(join(environment.PATH, 'pi'), 'utf8'), new RegExp(`exec '${LAUNCH}' "\\$@"`));
  assert.equal(environment.OPENROUTER_API_KEY, 'sk-cfproxy-2');
  assert.equal(environment.PI_ACP_PI_COMMAND, LAUNCH);
  assert.ok(environment.CODEFLOWER_PI_PROXY);
  assert.equal(environment.PI_OFFLINE, '1');
  assert.equal(pi.shellAlways, true);

  assert.deepEqual(await pi.soloCommand({}), [LAUNCH]);
  assert.deepEqual(await pi.soloCommand({ resume: 'last' }), [LAUNCH, '--continue']);
  assert.deepEqual(await pi.soloCommand({ resume: 'pick' }), [LAUNCH, '--resume']);
  assert.deepEqual(await pi.soloCommand({ resume: 'abc' }), [LAUNCH, '--session', 'abc']);
  assert.equal(pi.tuiCommand, undefined);

  // The chat pi's terminal UI wrote last.
  const sessions = join(home, 'sessions', '--workspace--');
  await mkdir(sessions, { recursive: true });
  const older = '0b9f1f5e-6a43-4f7e-9d1c-1c1a2b3c4d5e';
  const newer = '7c0d2a1b-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
  await writeFile(join(sessions, `2026-12-17T10-00-00-000Z_${older}.jsonl`), '');
  await writeFile(join(sessions, `2026-12-17T11-00-00-000Z_${newer}.jsonl`), '');
  await utimes(join(sessions, `2026-12-17T10-00-00-000Z_${older}.jsonl`), new Date(1_000_000), new Date(1_000_000));
  assert.equal(await pi.lastSession({ since: 0 }), newer);
});

test('the launcher: the store\'s pi with code flower\'s extension, and the model of a new chat only', async (t) => {
  const folder = await temporary(t, 'codeflower-pi-launch-');
  const cli = join(folder, 'cli.js');
  await writeFile(cli, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  const launch = async (args, environment = {}) =>
    JSON.parse(
      (await run(LAUNCH, args, { env: { PATH: process.env.PATH, CODEFLOWER_PI_CLI: cli, CODEFLOWER_PI_NODE: process.execPath, ...environment } })).stdout
    );
  const extension = join(PI, 'codeflower-extension.js');
  assert.deepEqual(await launch(['--mode', 'rpc']), ['-e', extension, '--mode', 'rpc']);
  assert.deepEqual(await launch(['--mode', 'rpc'], { CODEFLOWER_PI_MODEL: 'codeflower/m1' }), ['--model', 'codeflower/m1', '-e', extension, '--mode', 'rpc']);
  assert.deepEqual(await launch(['--mode', 'rpc', '--session', 'f.jsonl'], { CODEFLOWER_PI_MODEL: 'codeflower/m1' }), [
    '-e',
    extension,
    '--mode',
    'rpc',
    '--session',
    'f.jsonl'
  ]);
  // pi's own commands, typed in the shell, stay its first argument.
  assert.deepEqual(await launch(['install', 'npm:x@1.0.0'], { CODEFLOWER_PI_MODEL: 'codeflower/m1' }), ['install', 'npm:x@1.0.0']);
  assert.deepEqual(await launch(['list']), ['list']);
  // The chat's own `pi` is the launcher too.
  const chats = await run(join(PI, 'bin', 'pi'), ['install', 'npm:x@1.0.0'], { env: { PATH: process.env.PATH, CODEFLOWER_PI_CLI: cli, CODEFLOWER_PI_NODE: process.execPath } });
  assert.deepEqual(JSON.parse(chats.stdout), ['install', 'npm:x@1.0.0']);
  await assert.rejects(run(LAUNCH, [], { env: { PATH: process.env.PATH } }), /codeflower agents install pi/);
});

test("code flower's extension: the proxy's provider, the user's endpoint and the app's MCP servers", async (t) => {
  const folder = await temporary(t, 'codeflower-pi-extension-');
  const mcpFile = join(folder, 'mcp.json');
  await writeFile(
    mcpFile,
    JSON.stringify([
      { name: 'echo server', command: 'node', args: ['echo.js'], env: [{ name: 'A', value: '1' }] },
      { type: 'http', name: 'docs', url: 'https://mcp.example/mcp', headers: [] },
      { type: 'sse', name: 'old', url: 'https://mcp.example/sse', headers: [] }
    ])
  );
  const saved = { ...process.env };
  t.after(() => {
    for (const name of ['CODEFLOWER_PI_ENDPOINT', 'CODEFLOWER_PI_MCP_FILE', 'CODEFLOWER_PI_PROXY']) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
  delete process.env.CODEFLOWER_PI_PROXY;
  process.env.CODEFLOWER_PI_ENDPOINT = JSON.stringify({ name: 'codeflower', baseUrl: 'http://cluster/v1', api: 'openai-completions', models: [{ id: 'm1' }] });
  process.env.CODEFLOWER_PI_MCP_FILE = mcpFile;
  const providers = [];
  const servers = [];
  await codeflowerExtension({
    registerProvider: (name, config) => providers.push([name, config]),
    registerMcpServer: (name, config) => servers.push([name, config])
  });
  assert.equal(providers.length, 1);
  assert.equal(providers[0][0], 'codeflower');
  assert.equal(providers[0][1].apiKey, '$CODEFLOWER_PI_API_KEY');
  assert.deepEqual(
    providers[0][1].models.map(({ id }) => id),
    ['m1']
  );
  assert.deepEqual(servers, [
    ['echo_server', { command: 'node', args: ['echo.js'], env: { A: '1' } }],
    ['docs', { url: 'https://mcp.example/mcp' }]
  ]);
});

test("the key proxy stands for the part of a model's address its provider shares", () => {
  const models = [
    { id: 'anthropic/claude', baseUrl: 'https://openrouter.ai/api' },
    { id: 'openai/gpt', baseUrl: 'https://openrouter.ai/api/v1/' },
    { id: 'elsewhere', baseUrl: 'https://openrouter.ai.example/api' }
  ];
  assert.deepEqual(proxiedModels(models, { url: 'http://proxy/p/', upstream: 'https://openrouter.ai/api' }), [
    { id: 'anthropic/claude', baseUrl: 'http://proxy/p' },
    { id: 'openai/gpt', baseUrl: 'http://proxy/p/v1' }
  ]);
});

test("an endpoint's models as pi takes them, and MCP servers in pi's shape", () => {
  assert.equal(endpointProvider(undefined), undefined);
  const { config } = endpointProvider({
    name: 'vllm',
    baseUrl: 'http://cluster/v1',
    api: 'anthropic-messages',
    models: [{ id: 'm1', name: 'Model one', contextWindow: 64_000, reasoning: true, input: ['text', 'image'] }, { id: '' }, { id: 'm2' }]
  });
  assert.equal(config.api, 'anthropic-messages');
  assert.deepEqual(
    config.models.map(({ id, name, contextWindow, reasoning, input }) => ({ id, name, contextWindow, reasoning, input })),
    [
      { id: 'm1', name: 'Model one', contextWindow: 64_000, reasoning: true, input: ['text', 'image'] },
      { id: 'm2', name: 'm2', contextWindow: 128_000, reasoning: false, input: ['text'] }
    ]
  );
  assert.equal(mcpConfig({ type: 'sse', name: 'x', url: 'https://x' }), undefined);
  assert.deepEqual(mcpConfig({ type: 'http', name: 'x', url: 'https://x', headers: [{ name: 'Authorization', value: 'Bearer t' }] }), {
    url: 'https://x',
    headers: { Authorization: 'Bearer t' }
  });
  assert.equal(mcpName('a.b c'), 'a_b_c');
});

// Pi as the image links it: its package a link into the agent store, where pi-ai is beside it.
async function piStore(t) {
  const root = await temporary(t, 'codeflower-pi-store-');
  const modules = join(root, 'store', '1.10.0-linux-arm64', 'node_modules', '@earendil-works');
  await mkdir(join(modules, 'pi-coding-agent', 'dist', 'bundle'), { recursive: true });
  await writeFile(join(modules, 'pi-coding-agent', 'dist', 'bundle', 'cli.js'), '');
  await mkdir(join(modules, 'pi-ai', 'dist'), { recursive: true });
  await writeFile(join(modules, 'pi-ai', 'package.json'), JSON.stringify({ exports: { './compat': { import: './dist/compat.js' } } }));
  await writeFile(
    join(modules, 'pi-ai', 'dist', 'compat.js'),
    "export const getModels = (provider) => provider === 'openrouter' ? [{ id: 'anthropic/claude', baseUrl: 'https://openrouter.ai/api' }, { id: 'openai/gpt', baseUrl: 'https://openrouter.ai/api/v1' }] : [];\n"
  );
  await mkdir(join(root, 'runtime', '@earendil-works'), { recursive: true });
  await symlink(join(modules, 'pi-coding-agent'), join(root, 'runtime', '@earendil-works', 'pi-coding-agent'));
  return { cli: join(root, 'runtime', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'), compat: join(modules, 'pi-ai', 'dist', 'compat.js') };
}

test("pi's model catalog is found beside the pi that runs, in the agent store", async (t) => {
  const { cli, compat } = await piStore(t);
  assert.equal(piAiCompat(cli), compat);
  assert.equal(piAiCompat(undefined), undefined);
  assert.equal(piAiCompat(join(tmpdir(), 'no-such-pi', 'cli.js')), undefined);
});

test("code flower's extension sends a provider's built-in models through the key proxy", async (t) => {
  const { cli } = await piStore(t);
  const names = ['CODEFLOWER_PI_CLI', 'CODEFLOWER_PI_PROXY', 'CODEFLOWER_PI_ENDPOINT', 'CODEFLOWER_PI_MCP_FILE'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
  for (const name of names) delete process.env[name];
  process.env.CODEFLOWER_PI_CLI = cli;
  process.env.CODEFLOWER_PI_PROXY = JSON.stringify({ openrouter: { url: 'http://127.0.0.1:9/proxy', upstream: 'https://openrouter.ai/api' } });
  const providers = [];
  await codeflowerExtension({ registerProvider: (name, config) => providers.push([name, config]), registerMcpServer: () => {} });
  assert.deepEqual(providers, [
    [
      'openrouter',
      {
        baseUrl: 'http://127.0.0.1:9/proxy',
        models: [
          { id: 'anthropic/claude', baseUrl: 'http://127.0.0.1:9/proxy' },
          { id: 'openai/gpt', baseUrl: 'http://127.0.0.1:9/proxy/v1' }
        ]
      }
    ]
  ]);
  // Without pi's catalog, pi still starts.
  process.env.CODEFLOWER_PI_CLI = join(tmpdir(), 'no-such-pi', 'cli.js');
  providers.length = 0;
  await codeflowerExtension({ registerProvider: (name, config) => providers.push([name, config]), registerMcpServer: () => {} });
  assert.deepEqual(providers, []);
});
