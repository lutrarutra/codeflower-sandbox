import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { CREDENTIAL_VARIABLES, PROVIDED_KEYS_VARIABLE, createAgents } from '../src/agents.js';
import { shellKeyEnvironment, useKeyProxy } from '../src/egress.js';
import { isKeyPlaceholder } from '../src/agents/support.js';

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'codeflower-keys-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const environment = {
    DSH_HOME: join(directory, 'dsh-home'),
    CLAUDE_CONFIG_DIR: join(directory, 'claude'),
    CODEX_HOME: join(directory, 'codex')
  };
  await mkdir(environment.CLAUDE_CONFIG_DIR, { recursive: true });
  await mkdir(environment.CODEX_HOME, { recursive: true });
  const agents = createAgents({ nodePath: 'node', launch: { dsh: 'x', claude: 'x', codex: 'x' }, environment });
  return { agents, environment };
}

test('the key from the app config is never passed on to an agent', () => {
  assert.ok(CREDENTIAL_VARIABLES.includes(PROVIDED_KEYS_VARIABLE));
});

test('stores a configured key in dsh .env', async (t) => {
  const { agents, environment } = await setup(t);
  assert.equal(await agents.dsh.signedIn(), false);
  await agents.dsh.provideKey('sk-dsh');
  assert.match(await readFile(join(environment.DSH_HOME, '.env'), 'utf8'), /^DEEPSEEK_API_KEY=sk-dsh$/m);
  assert.equal(await agents.dsh.signedIn(), true);
});

test('configures reasoning efforts for custom endpoint models without storing the key in the patch', async (t) => {
  const { agents, environment } = await setup(t);
  await agents.dsh.setCredentials({
    openaiCompatible: {
      baseURL: 'https://llm.example.org/v1',
      models: ['reasoning-model'],
      reasoningEfforts: ['low', 'high'],
      apiKey: 'sk-compat-secret'
    }
  });
  const patch = JSON.parse(await readFile(join(environment.DSH_HOME, 'codeflower-endpoint.patch.yml'), 'utf8'));
  const provider = patch[0].config.providers['codeflower-openai-compat'];
  assert.deepEqual(provider.models, [
    { id: 'reasoning-model', reasoningEfforts: { low: 'low', high: 'high' } }
  ]);
  assert.doesNotMatch(JSON.stringify(patch), /sk-compat-secret/);
});

test('allows disabling reasoning effort options for a custom endpoint', async (t) => {
  const { agents, environment } = await setup(t);
  await agents.dsh.setCredentials({
    openaiCompatible: {
      baseURL: 'https://llm.example.org/v1',
      models: ['plain-model'],
      reasoningEfforts: [],
      apiKey: 'sk-compat-secret'
    }
  });
  const path = join(environment.DSH_HOME, 'codeflower-endpoint.patch.yml');
  const before = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(before[0].config.providers['codeflower-openai-compat'].models[0].reasoningEfforts, false);

  await agents.dsh.command();
  const after = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(after[0].config.providers['codeflower-openai-compat'].models[0].reasoningEfforts, false);
});

test('adds default effort metadata to existing custom endpoint patches on startup', async (t) => {
  const { agents, environment } = await setup(t);
  await mkdir(environment.DSH_HOME, { recursive: true });
  const path = join(environment.DSH_HOME, 'codeflower-endpoint.patch.yml');
  await writeFile(
    path,
    JSON.stringify([
      {
        id: 'llm-pi-ai',
        config: { providers: { 'codeflower-openai-compat': { models: [{ id: 'existing-model' }] } } }
      }
    ])
  );

  const command = await agents.dsh.command();
  const patch = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(patch[0].config.providers['codeflower-openai-compat'].models, [
    { id: 'existing-model', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } }
  ]);
  // With no DeepSeek key, also the patch that starts fresh chats on the route (dsh.test.js).
  assert.deepEqual(command.slice(-4), ['--patch', path, '--patch', join(environment.DSH_HOME, 'codeflower-default-model.patch.yml')]);
});

test("stores a configured key in Claude Code's settings and keeps its other settings", async (t) => {
  const { agents, environment } = await setup(t);
  const file = join(environment.CLAUDE_CONFIG_DIR, 'settings.json');
  await writeFile(file, JSON.stringify({ model: 'opus', env: { OTHER: '1' } }));
  assert.equal(await agents.claude.provideKey('sk-ant'), undefined);
  const settings = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(settings, { model: 'opus', env: { OTHER: '1', ANTHROPIC_API_KEY: 'sk-ant' } });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await agents.claude.authKind(), 'api_key');
});

test("creates Claude Code's settings when they do not exist", async (t) => {
  const { agents, environment } = await setup(t);
  await agents.claude.provideKey('sk-ant');
  const settings = JSON.parse(await readFile(join(environment.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
  assert.deepEqual(settings, { env: { ANTHROPIC_API_KEY: 'sk-ant' } });
});

test("stores a subscription token from `claude setup-token` as Claude Code's OAuth token, replacing a key", async (t) => {
  const { agents, environment } = await setup(t);
  const file = join(environment.CLAUDE_CONFIG_DIR, 'settings.json');
  await writeFile(file, JSON.stringify({ env: { OTHER: '1', ANTHROPIC_API_KEY: 'sk-ant-api03-old' } }));
  assert.equal(await agents.claude.provideKey('sk-ant-oat01-token'), undefined);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { env: { OTHER: '1', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-token' } });
  assert.equal(await agents.claude.authKind(), 'subscription');
  // And back: an API key replaces the token.
  await agents.claude.provideKey('sk-ant-api03-new');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { env: { OTHER: '1', ANTHROPIC_API_KEY: 'sk-ant-api03-new' } });
  assert.equal(await agents.claude.authKind(), 'api_key');
});

test('keeps an existing Claude Code subscription login', async (t) => {
  const { agents, environment } = await setup(t);
  await writeFile(join(environment.CLAUDE_CONFIG_DIR, '.credentials.json'), '{}');
  assert.match(await agents.claude.provideKey('sk-ant'), /subscription/);
  await assert.rejects(readFile(join(environment.CLAUDE_CONFIG_DIR, 'settings.json')), { code: 'ENOENT' });
});

test("stores a configured key in Codex's auth.json, replacing an older key but not a subscription", async (t) => {
  const { agents, environment } = await setup(t);
  const file = join(environment.CODEX_HOME, 'auth.json');
  await agents.codex.provideKey('sk-old');
  await agents.codex.provideKey('sk-new');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-new' });
  assert.equal(await agents.codex.authKind(), 'api_key');

  await writeFile(file, JSON.stringify({ tokens: { access_token: 'a' } }));
  assert.match(await agents.codex.provideKey('sk-other'), /subscription/);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).tokens.access_token, 'a');
});

for (const [agentName, homeName, fileName] of [
  ['claude', 'CLAUDE_CONFIG_DIR', 'settings.json'],
  ['codex', 'CODEX_HOME', 'auth.json']
]) {
  test(`${agentName} leaves invalid credential files unchanged`, async (t) => {
    const { agents, environment } = await setup(t);
    const file = join(environment[homeName], fileName);
    for (const [content, error] of [
      ['{"existing":"secret",', /Invalid JSON/],
      ['', /Invalid JSON/],
      ['null', /Expected a JSON object/],
      ['[]', /Expected a JSON object/],
      ['"string"', /Expected a JSON object/]
    ]) {
      await writeFile(file, content);
      await assert.rejects(agents[agentName].provideKey('test-key'), error);
      assert.equal(await readFile(file, 'utf8'), content);
    }
  });

  test(`${agentName} leaves unreadable credential files unchanged`, async (t) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      t.skip('file permissions cannot reliably deny reads here');
      return;
    }
    const { agents, environment } = await setup(t);
    const file = join(environment[homeName], fileName);
    const content = '{"existing":"value"}';
    await writeFile(file, content);
    await chmod(file, 0o000);
    try {
      await assert.rejects(agents[agentName].provideKey('test-key'), { code: 'EACCES' });
    } finally {
      await chmod(file, 0o600);
    }
    assert.equal(await readFile(file, 'utf8'), content);
  });

  test(`${agentName} stops worker startup when key provisioning fails`, async (t) => {
    const { environment } = await setup(t);
    const file = join(environment[homeName], fileName);
    const content = '{"existing":"secret",';
    await writeFile(file, content);
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url))], {
      env: {
        CODEFLOWER_API_KEYS: JSON.stringify({ [agentName]: 'test-key' }),
        [homeName]: environment[homeName]
      },
      encoding: 'utf8',
      timeout: 5000
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Could not store the API key from the app's config for .+: Invalid JSON/);
    assert.doesNotMatch(result.stderr, /test-key|existing":"secret|worker ready/);
    assert.equal(await readFile(file, 'utf8'), content);
  });
}

test("Claude Code's settings keep an invalid env value unchanged", async (t) => {
  const { agents, environment } = await setup(t);
  const file = join(environment.CLAUDE_CONFIG_DIR, 'settings.json');
  for (const env of [null, [], 'invalid', 1]) {
    const content = JSON.stringify({ model: 'opus', env });
    await writeFile(file, content);
    await assert.rejects(agents.claude.provideKey('test-key'), /Expected env to be a JSON object/);
    assert.equal(await readFile(file, 'utf8'), content);
  }
});

test("with the key proxy, Claude Code calls the API at the proxy's address, from its environment only", async (t) => {
  const { agents, environment } = await setup(t);
  assert.equal(await agents.claude.provideKey('sk-ant-api03-cfproxy-0123'), undefined);
  agents.claude.useKeyProxy('http://127.0.0.1:40000/claude');
  assert.equal(agents.claude.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:40000/claude');
  const settings = JSON.parse(await readFile(join(environment.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
  assert.deepEqual(settings, { env: { ANTHROPIC_API_KEY: 'sk-ant-api03-cfproxy-0123' } });
});

test("with the key proxy, Codex's sessions, app-server and terminal UI call the API at the proxy's address", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codeflower-keys-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const agents = createAgents({ nodePath: 'node', modules: '/m', environment: { CODEX_HOME: directory } });
  agents.codex.useKeyProxy('http://127.0.0.1:40000/codex');
  const config = JSON.parse(agents.codex.env.CODEX_CONFIG);
  assert.equal(config.openai_base_url, 'http://127.0.0.1:40000/codex/v1');
  assert.equal(config['features.multi_agent_v2'], true);
  const setting = ['-c', 'openai_base_url="http://127.0.0.1:40000/codex/v1"'];
  const includes = (command) => command.join('\n').includes(setting.join('\n'));
  assert.ok(includes((await agents.codex.companion()).command));
  assert.ok(includes(await agents.codex.soloCommand({})));
});

test('an agent whose own sign-in was kept calls its provider as before, without the key proxy', async (t) => {
  const { agents, environment } = await setup(t);
  await writeFile(join(environment.CLAUDE_CONFIG_DIR, '.credentials.json'), '{}');
  const stored = new Set();
  for (const name of ['claude', 'codex']) {
    if (!(await agents[name].provideKey(`sk-cfproxy-${name}`))) stored.add(name);
  }
  useKeyProxy(agents, ['claude', 'codex'], stored, 40000);
  assert.equal(agents.claude.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(JSON.parse(agents.codex.env.CODEX_CONFIG).openai_base_url, 'http://127.0.0.1:40000/codex/v1');
});

test("an agent typed in the shell terminal calls through the key proxy too: Claude Code's variable, Codex's wrapper", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codeflower-keys-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const agents = createAgents({ nodePath: 'echo', modules: '/m', environment: { CODEX_HOME: directory, CLAUDE_CONFIG_DIR: directory } });
  const stored = new Set(['claude', 'codex']);
  assert.deepEqual(await shellKeyEnvironment(agents, ['claude', 'codex'], stored), {});
  useKeyProxy(agents, ['claude', 'codex'], stored, 40000);
  const environment = await shellKeyEnvironment(agents, ['claude', 'codex'], stored);
  assert.equal(environment.ANTHROPIC_BASE_URL, 'http://127.0.0.1:40000/claude');
  t.after(() => rm(environment.CODEFLOWER_SHELL_PATH, { recursive: true, force: true }));
  const run = spawnSync(join(environment.CODEFLOWER_SHELL_PATH, 'codex'), ["it's", 'exec'], { encoding: 'utf8' });
  assert.equal(run.stdout, `/m/@openai/codex/bin/codex.js -c openai_base_url="http://127.0.0.1:40000/codex/v1" it's exec\n`);
});

test("with no key in the config, the key proxy's placeholder goes from each agent's files, and real keys stay", async (t) => {
  const { agents, environment } = await setup(t);
  await agents.claude.provideKey('sk-ant-api03-cfproxy-0a1b');
  await agents.codex.provideKey('sk-cfproxy-0a1b');
  await agents.dsh.setCredentials({ deepseekApiKey: 'sk-cfproxy-0a1b' });
  await writeFile(join(environment.DSH_HOME, '.env'), `${await readFile(join(environment.DSH_HOME, '.env'), 'utf8')}OTHER=1\n`);
  for (const name of ['claude', 'codex', 'dsh']) assert.equal(await agents[name].forgetPlaceholder(), true, name);
  assert.deepEqual(JSON.parse(await readFile(join(environment.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8')), { env: {} });
  assert.equal(await agents.codex.signedIn(), false);
  assert.equal(await readFile(join(environment.DSH_HOME, '.env'), 'utf8'), 'OTHER=1\n');
  assert.equal(await agents.claude.signedIn(), false);

  await agents.claude.provideKey('sk-ant-api03-real');
  await agents.codex.provideKey('sk-real');
  await agents.dsh.provideKey('sk-real');
  for (const name of ['claude', 'codex', 'dsh']) assert.equal(await agents[name].forgetPlaceholder(), false, name);
  assert.equal(await agents.codex.signedIn(), true);
  assert.equal(await agents.claude.authKind(), 'api_key');
});

test('tells placeholders from keys', () => {
  assert.ok(isKeyPlaceholder('sk-ant-api03-cfproxy-0123abcd'));
  assert.ok(isKeyPlaceholder('sk-cfproxy-0123abcd'));
  assert.ok(!isKeyPlaceholder('sk-ant-api03-cfproxy-'));
  assert.ok(!isKeyPlaceholder('sk-real-cfproxy-key-xyz'));
  assert.ok(!isKeyPlaceholder(undefined));
});

// An OpenAI-compatible endpoint that lists one model, and the key it was asked with.
async function modelsServer(t) {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: [{ id: 'qwen3-coder', context_length: 131072 }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}/v1`, seen };
}

test("OpenCode takes the config's key for the provider it names, in its environment only, and through the key proxy", async (t) => {
  const { agents, environment } = await setup(t);
  const home = join(environment.DSH_HOME, '..', 'opencode');
  const opencode = createAgents({ nodePath: 'node', launch: { opencode: 'x' }, environment: { OPENCODE_CONFIG_DIR: home } }).opencode;
  assert.match(await opencode.provideKey('sk-or'), /agents\.opencode\.provider/);
  opencode.useEndpoint({ provider: 'openrouter' });
  assert.equal(await opencode.provideKey('sk-cfproxy-0a1b'), undefined);
  opencode.useKeyProxy('http://127.0.0.1:40000/opencode');
  await opencode.command();
  assert.equal(opencode.env.CODEFLOWER_OPENCODE_API_KEY, 'sk-cfproxy-0a1b');
  assert.deepEqual(JSON.parse(opencode.env.OPENCODE_CONFIG_CONTENT), {
    provider: { openrouter: { options: { baseURL: 'http://127.0.0.1:40000/opencode', apiKey: '{env:CODEFLOWER_OPENCODE_API_KEY}' } } }
  });
  assert.equal(await opencode.signedIn(), true);
  assert.deepEqual((await opencode.shellEnvironment()).CODEFLOWER_OPENCODE_API_KEY, 'sk-cfproxy-0a1b');
  // Nothing in its files.
  await assert.rejects(stat(join(home, 'opencode.jsonc')));
  assert.ok(agents.claude);
});

test('OpenCode takes an endpoint of your own as an OpenAI-compatible provider, with the models it lists', async (t) => {
  const { url, seen } = await modelsServer(t);
  const opencode = createAgents({ nodePath: 'node', launch: { opencode: 'x' }, environment: {} }).opencode;
  opencode.useEndpoint({ baseURL: url });
  await opencode.provideKey('sk-real');
  await opencode.command();
  assert.deepEqual(JSON.parse(opencode.env.OPENCODE_CONFIG_CONTENT), {
    provider: {
      codeflower: {
        npm: '@ai-sdk/openai-compatible',
        name: 'OpenAI-compatible',
        options: { baseURL: url, apiKey: '{env:CODEFLOWER_OPENCODE_API_KEY}' },
        models: { 'qwen3-coder': {} }
      }
    }
  });
  assert.deepEqual(seen, [{ url: '/v1/models', authorization: 'Bearer sk-real' }]);

  // A provider OpenCode knows, at another URL, with the models the config lists; no key.
  const gateway = createAgents({ nodePath: 'node', launch: { opencode: 'x' }, environment: {} }).opencode;
  gateway.useEndpoint({ provider: 'anthropic', baseURL: 'https://gateway.example.org/v1', models: ['claude-x'] });
  await gateway.command();
  assert.deepEqual(JSON.parse(gateway.env.OPENCODE_CONFIG_CONTENT), {
    provider: { anthropic: { options: { baseURL: 'https://gateway.example.org/v1' }, models: { 'claude-x': {} } } }
  });
});

test("dsh takes the config's endpoint for this run only, with its key in its environment, and leaves the saved route", async (t) => {
  const { agents, environment } = await setup(t);
  const { url, seen } = await modelsServer(t);
  await agents.dsh.setCredentials({ openaiCompatible: { baseURL: 'https://saved.example.org/v1', models: ['saved'], apiKey: 'sk-saved' } });
  await agents.dsh.setCredentials({ deepseekApiKey: 'sk-cfproxy-0a1b' });
  const saved = await readFile(join(environment.DSH_HOME, 'codeflower-endpoint.patch.yml'), 'utf8');
  agents.dsh.useEndpoint({ baseURL: url });
  assert.equal(await agents.dsh.provideKey('sk-cfproxy-ffff'), undefined);
  // The key proxy's address, which the fake endpoint stands in for.
  const proxy = url.replace(/\/v1$/, '/dsh');
  agents.dsh.useKeyProxy(proxy);
  const command = await agents.dsh.command();
  const patch = command[command.indexOf('--patch') + 1];
  t.after(() => rm(patch, { force: true }));
  assert.ok(patch.startsWith(tmpdir()), patch);
  const provider = JSON.parse(await readFile(patch, 'utf8'))[0].config.providers['codeflower-openai-compat'];
  assert.equal(provider.baseURL, proxy);
  assert.equal(provider.apiKeyEnv, 'CODEFLOWER_ENDPOINT_API_KEY');
  assert.deepEqual(provider.models.map((model) => [model.id, model.contextWindow]), [['qwen3-coder', 131072]]);
  // Its models are listed through the key proxy, with the placeholder.
  assert.deepEqual(seen, [{ url: '/dsh/models', authorization: 'Bearer sk-cfproxy-ffff' }]);
  assert.equal(agents.dsh.env.CODEFLOWER_ENDPOINT_API_KEY, 'sk-cfproxy-ffff');
  assert.equal(agents.dsh.env.DEEPSEEK_BASE_URL, undefined);
  assert.equal(await readFile(join(environment.DSH_HOME, 'codeflower-endpoint.patch.yml'), 'utf8'), saved);
  const dotenv = await readFile(join(environment.DSH_HOME, '.env'), 'utf8');
  assert.doesNotMatch(dotenv, /cfproxy|DEEPSEEK_API_KEY/);
  assert.match(dotenv, /^CODEFLOWER_OPENAI_COMPAT_API_KEY=sk-saved$/m);
  assert.deepEqual((await agents.dsh.credentials()).fromConfig, { baseURL: url });
});

test("with the key proxy, dsh calls DeepSeek at the proxy's address, whose origin its web tools take too", async (t) => {
  const { agents } = await setup(t);
  assert.equal(await agents.dsh.provideKey('sk-cfproxy-0a1b'), undefined);
  agents.dsh.useKeyProxy('http://127.0.0.1:40000/dsh');
  assert.equal(agents.dsh.env.DEEPSEEK_BASE_URL, 'http://127.0.0.1:40000/dsh/anthropic');
});
