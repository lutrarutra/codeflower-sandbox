// GitHub Copilot CLI, which speaks ACP itself (`copilot --acp`). The image has
// it, unmodified, as its license allows (node_modules/@github/copilot-linux-*,
// linked as .bin/copilot), unpacked once into the read-only
// COPILOT_PKG_CACHE_HOME; its COPILOT_CACHE_HOME is the project's cache/copilot.
// Its home is COPILOT_HOME: sign-in, settings and chats
// (session-state/<id>), so its terminal UI and the shell's `copilot` see them.
//
// Three ways to pay for its models, which can be combined:
// - a GitHub sign-in (`copilot login`, in the sign-in terminal) with a Copilot plan;
// - a GitHub token from the app's config (agents.copilot.api_key with no
//   provider or base_url): a fine-grained token with "Copilot Requests". It
//   goes into the sandbox, as COPILOT_GITHUB_TOKEN: the key proxy cannot
//   carry it, as Copilot trades it for tokens of its own;
// - a provider's API key or an endpoint of the user's own (provider,
//   base_url, models): a providers.json of this run's, whose models come
//   beside GitHub's. The key proxy keeps the key for the providers it knows.
import { randomUUID } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCopilotQuota } from '../../copilot-quota.js';
import { copilotQuota } from '../../usage.js';
import { listEndpointModels } from '../dsh/index.js';
import { exists, readJson, telemetryAllowed, writePrivate, writeShellWrapper } from '../support.js';

// The config's key, when it stays in the sandbox: providers.json names it
// (apiKeyCommand), so the file never holds it.
const KEY_VARIABLE = 'CODEFLOWER_COPILOT_API_KEY';
// The provider of an endpoint of the user's own that the config gives no name.
const OWN_PROVIDER = 'codeflower';
// The providers the config may name without base_url: their API, and the
// kind of API Copilot speaks with them.
const PROVIDERS = {
  openai: { type: 'openai', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { type: 'anthropic', baseUrl: 'https://api.anthropic.com' },
  openrouter: { type: 'openai', baseUrl: 'https://openrouter.ai/api/v1' }
};
// Its sign-in and the accounts it knows, which `copilot login` saves here
// (storeTokenPlaintext, from agent.json's settings.json: the sandbox has no
// credential store).
const CONFIG_FILE = 'config.json';
// Tokens in its environment come before its sign-in: one the sandbox has for
// `gh` (--env GH_TOKEN) would replace it. Copilot's own goes in COPILOT_GITHUB_TOKEN.
const UNSET = { GH_TOKEN: undefined, GITHUB_TOKEN: undefined };

/**
 * A providers.json for this run: the user's own file in COPILOT_HOME, if any,
 * with the config's provider or endpoint added and its models declared.
 * `apiKey` is the key proxy's placeholder; a key that stays in the sandbox is
 * read from KEY_VARIABLE instead.
 */
export function providersFile({ own, endpoint, baseUrl, placeholder, inSandbox, models }) {
  const name = endpoint.provider || OWN_PROVIDER;
  const type = endpoint.baseURL ? (endpoint.provider === 'anthropic' ? 'anthropic' : 'openai') : PROVIDERS[endpoint.provider]?.type ?? 'openai';
  const provider = {
    name,
    type,
    baseUrl,
    ...(placeholder ? { apiKey: placeholder } : inSandbox ? { apiKeyCommand: `printenv ${KEY_VARIABLE}` } : {})
  };
  const declared = models.map((model) => ({
    id: model.id,
    provider: name,
    ...(model.name ? { name: model.name } : {}),
    ...(model.contextWindow ? { maxContextWindowTokens: model.contextWindow } : {})
  }));
  const ownProviders = Array.isArray(own?.providers) ? own.providers.filter((entry) => entry?.name !== name) : [];
  const ownModels = Array.isArray(own?.models) ? own.models.filter((entry) => entry?.provider !== name) : [];
  return { ...(own && typeof own === 'object' ? own : {}), providers: [...ownProviders, provider], models: [...ownModels, ...declared] };
}

/**
 * Copilot's config.json, which starts with `//` comment lines ("This file is
 * managed automatically"), so it is not plain JSON. Undefined when it is
 * missing or unreadable.
 */
export async function readCopilotConfig(path) {
  const text = await readFile(path, 'utf8').catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text.replace(/^[ \t]*\/\/.*$/gm, ''));
  } catch {
    return undefined;
  }
}

/** Whether Copilot's config.json holds a GitHub sign-in. */
export function hasSignIn(config) {
  if (!config || typeof config !== 'object') return false;
  const users = config.loggedInUsers ?? config.logged_in_users;
  if (Array.isArray(users) && users.length) return true;
  const last = config.lastLoggedInUser ?? config.last_logged_in_user;
  return Boolean(last && (typeof last === 'string' || typeof last === 'object'));
}

async function listModels({ type, baseUrl, key }) {
  if (type === 'anthropic') {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/models?limit=1000`, {
      headers: { 'x-api-key': key ?? '', 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error(`${baseUrl}/v1/models answered ${response.status}`);
    const body = await response.json();
    return (Array.isArray(body?.data) ? body.data : [])
      .filter((entry) => typeof entry?.id === 'string')
      .map((entry) => ({ id: entry.id, ...(typeof entry.display_name === 'string' ? { name: entry.display_name } : {}) }));
  }
  return listEndpointModels({ baseURL: baseUrl, apiKey: key ?? '' });
}

export default function copilot({ descriptor, home, launch, nodePath, environment = {} }) {
  const telemetry = telemetryAllowed(environment, descriptor.id);
  const env = { ...descriptor.env, ...UNSET, ...(telemetry ? {} : { COPILOT_TELEMETRY_DISABLED: 'true' }) };
  const run = (...args) => (launch.endsWith('.js') ? [nodePath, launch, ...args] : [launch, ...args]);
  // The app config's provider or endpoint (useEndpoint), its key
  // (provideKey), the key proxy's address (useKeyProxy), and a GitHub token.
  let endpoint;
  let key;
  let proxyURL;
  let token = false;
  // This run's providers.json and the model that new chats start on, once.
  let configured;
  const configFile = home ? join(home, CONFIG_FILE) : undefined;
  const signedInWithGitHub = async () => Boolean(configFile) && hasSignIn(await readCopilotConfig(configFile));

  function configure() {
    configured ??= (async () => {
      if (!endpoint) return {};
      const known = PROVIDERS[endpoint.provider];
      const baseUrl = proxyURL ?? endpoint.baseURL ?? known?.baseUrl;
      if (!baseUrl) {
        process.stderr.write(`Copilot: the app's config names provider ${endpoint.provider} without base_url\n`);
        return {};
      }
      const type = endpoint.baseURL ? (endpoint.provider === 'anthropic' ? 'anthropic' : 'openai') : known?.type ?? 'openai';
      let models = (endpoint.models ?? []).map((id) => ({ id }));
      if (!models.length) {
        // Those it serves, which the user did not list: Copilot offers a
        // provider's models only when they are declared.
        models = await listModels({ type, baseUrl, key }).catch((error) => {
          process.stderr.write(`Copilot: ${error.message}; list them under agents.copilot.models in the app's config\n`);
          return [];
        });
      }
      const own = home ? await readJson(join(home, 'providers.json')).catch(() => undefined) : undefined;
      const file = join(tmpdir(), `codeflower-copilot-${randomUUID()}`, 'providers.json');
      const content = providersFile({
        own,
        endpoint,
        baseUrl,
        placeholder: proxyURL ? key : undefined,
        inSandbox: Boolean(key) && !proxyURL,
        models
      });
      await writePrivate(file, `${JSON.stringify(content, null, 2)}\n`);
      env.COPILOT_PROVIDERS_CONFIG = file;
      if (key && !proxyURL) env[KEY_VARIABLE] = key;
      const first = models[0] ? `${endpoint.provider || OWN_PROVIDER}/${models[0].id}` : undefined;
      return { model: first };
    })();
    return configured;
  }

  // Without a GitHub sign-in, a new chat has no model of GitHub's to start
  // on: the config's endpoint's first one.
  const modelArgs = async () => {
    const { model } = await configure();
    if (!model || token || (await signedInWithGitHub())) return [];
    return ['--model', model];
  };

  return {
    env,
    async command() {
      return run('--acp', '--stdio', ...(await modelArgs()));
    },
    // Windows are people: Copilot treats an ACP client as automation unless
    // it says otherwise. Tasks say they are not (taskClientCapabilities).
    clientCapabilities: { _meta: { 'github.com/copilot': { interactive: true } } },
    taskClientCapabilities: { _meta: { 'github.com/copilot': { interactive: false } } },
    // Its sign-in (`copilot login`), with the device code: the sandbox has no
    // browser for its web flow to come back to.
    authMethods(methods) {
      return methods.map((method) => {
        const terminal = method?._meta?.['terminal-auth'];
        if (!terminal || !Array.isArray(terminal.args) || terminal.args.includes('--device-code')) return method;
        return { ...method, _meta: { ...method._meta, 'terminal-auth': { ...terminal, args: [...terminal.args, '--device-code'] } } };
      });
    },
    async signedIn() {
      return Boolean(endpoint) || token || (await signedInWithGitHub());
    },
    // It reads its GitHub sign-in only when it starts: a `copilot --acp`
    // started before `copilot login` answers "Authentication required" until
    // it starts again (server.js restarts it after the sign-in).
    async accountSignedIn() {
      return token || (await signedInWithGitHub());
    },
    async authKind() {
      if (token || (await signedInWithGitHub())) return 'subscription';
      return endpoint ? 'api_key' : undefined;
    },
    // The config's provider (agents.copilot.provider) or endpoint of the
    // user's own (base_url, models).
    useEndpoint(value) {
      endpoint = {
        ...(typeof value.provider === 'string' && value.provider ? { provider: value.provider } : {}),
        ...(typeof value.baseURL === 'string' && value.baseURL ? { baseURL: value.baseURL } : {}),
        ...(Array.isArray(value.models) ? { models: value.models.filter((model) => typeof model === 'string' && model) } : {})
      };
      if (!endpoint.provider && !endpoint.baseURL) endpoint = undefined;
      configured = undefined;
    },
    // With a provider or endpoint, the key is for it. Without, it is a GitHub
    // token, which a GitHub sign-in in the project comes before.
    async provideKey(value) {
      if (endpoint) {
        key = value;
        configured = undefined;
        return undefined;
      }
      if (/^ghp_/.test(value)) {
        return 'Copilot does not take a classic personal access token (ghp_): make a fine-grained one with the "Copilot Requests" permission';
      }
      if (await signedInWithGitHub()) return 'kept the existing GitHub sign-in';
      env.COPILOT_GITHUB_TOKEN = value;
      token = true;
      return undefined;
    },
    // The app's key proxy holds the key: the provider's requests go there,
    // with the placeholder (provideKey) as their key.
    useKeyProxy(url) {
      proxyURL = url;
      configured = undefined;
    },
    // `copilot` typed in the sandbox's shell terminal (shellAlways): without
    // the sandbox's GitHub tokens, with this run's providers and token.
    shellAlways: true,
    async shellEnvironment() {
      await configure();
      const variables = Object.fromEntries(
        ['COPILOT_TELEMETRY_DISABLED', 'COPILOT_PROVIDERS_CONFIG', 'COPILOT_GITHUB_TOKEN', KEY_VARIABLE]
          .filter((name) => typeof env[name] === 'string')
          .map((name) => [name, env[name]])
      );
      return { PATH: await writeShellWrapper('copilot', ['env', '-u', 'GH_TOKEN', '-u', 'GITHUB_TOKEN', ...run()]), ...variables };
    },
    // `codeflower tui`: its terminal UI alone. No chat terminals (tuiCommand):
    // a second process would write the chat `copilot --acp` holds.
    async soloCommand({ resume }) {
      return run(
        ...(await modelArgs()),
        ...(resume === 'last' ? ['--continue'] : resume === 'pick' ? ['--resume'] : resume ? ['--resume', resume] : [])
      );
    },
    // The chat its terminal UI changed last: session-state/<id>/events.jsonl.
    async lastSession({ since }) {
      if (!home) return undefined;
      const folder = join(home, 'session-state');
      if (!(await exists(folder))) return undefined;
      let newest;
      for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory()) continue;
        const { mtimeMs } = await stat(join(folder, entry.name, 'events.jsonl')).catch(() => ({ mtimeMs: 0 }));
        if (mtimeMs && mtimeMs >= since && (!newest || mtimeMs > newest.mtimeMs)) newest = { id: entry.name, mtimeMs };
      }
      return newest?.id;
    },
    // A window asking for usage reads the quota at most every 10 minutes:
    // each read starts a Copilot, and the quota is monthly. After a turn it
    // is read again within the bridge's minute.
    limitsPollMs: 10 * 60_000,
    // A prompt's `usage` is the session's running total since this Copilot
    // opened it, not the turn's.
    cumulativeTokens: true,
    // The account's quota, which its ACP server does not tell: from a
    // headless Copilot of its own, with the same sign-in (copilot-quota.js).
    async readLimits({ env: processEnvironment }) {
      return copilotQuota(await readCopilotQuota(run(), processEnvironment));
    }
  };
}
