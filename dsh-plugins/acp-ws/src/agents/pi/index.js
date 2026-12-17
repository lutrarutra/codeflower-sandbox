// Pi (pi.dev), a minimal agent extended with packages. It speaks no ACP: its
// community adapter pi-acp (in the image) starts one `pi --mode rpc` per chat,
// through launch.sh here (PI_ACP_PI_COMMAND), which adds code flower's
// extension (codeflower-extension.js). Pi itself and the npm its `pi install`
// needs are in the agent store, linked into the image's node_modules.
// Its home is PI_CODING_AGENT_DIR: keys and sign-ins (auth.json), settings,
// packages, chats (sessions/) and the projects it trusts (trust.json).
//
// Ways to pay for its models:
// - a key or an account, saved by pi's own /login in its terminal UI (the
//   sign-in terminal); signing in with an account uses a subscription in a
//   tool its provider may not allow, which the method says;
// - the app config's key for a provider pi knows (agents.pi.provider), which
//   the key proxy keeps: the extension calls that provider through it;
// - an endpoint of the user's own (base_url, models), e.g. vLLM on the cluster.
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listEndpointModels } from '../dsh/index.js';
import { newestFile, readJson, writeShellWrapper } from '../support.js';
import { ENDPOINT_KEY_VARIABLE, ENDPOINT_VARIABLE, MCP_FILE_VARIABLE, PROXY_VARIABLE } from './extension-support.js';
import { piPlugins } from './plugins.js';
import { gatedResources, trustDecision, trustQuestion, writeTrust } from './trust.js';

const here = dirname(fileURLToPath(import.meta.url));
const LAUNCH = join(here, 'launch.sh');
const BIN = join(here, 'bin');
// The provider of an endpoint of the user's own that the config gives no name.
const OWN_PROVIDER = 'codeflower';
// The variable each provider's key is in, as pi reads it, for those the key
// proxy can carry (agent.json's keyProxy.providers).
const KEY_VARIABLES = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  google: 'GEMINI_API_KEY'
};

/** What pi's auth.json holds: whether any key or sign-in, and whether a sign-in (OAuth). */
export function storedCredentials(auth) {
  const entries = auth && typeof auth === 'object' ? Object.values(auth).filter((entry) => entry && typeof entry === 'object') : [];
  return { any: entries.length > 0, account: entries.some((entry) => entry.type === 'oauth') };
}

/** pi-acp's sign-in method, said for the sandbox: pi's /login, and the terms of a subscription. */
export function signInMethods(methods) {
  return methods.map((method) =>
    method?.type === 'terminal'
      ? {
          ...method,
          name: 'Sign in in pi',
          description:
            "Opens pi in a terminal: type /login, then add an API key or sign in with an account. An account (ChatGPT, Copilot, Google, xAI and others) uses your subscription in a tool its provider may not allow: check the provider's terms first."
        }
      : method
  );
}

/** pi-acp's answers as the windows should see them: thinking is the effort setting, not a mode. */
export function adjustResult(result) {
  if (!result || typeof result !== 'object') return undefined;
  let changed = false;
  let next = result;
  if (result.modes !== undefined && Array.isArray(result.configOptions)) {
    next = { ...next, modes: undefined };
    changed = true;
  }
  // code flower's extension takes the app's HTTP MCP servers itself.
  const mcp = result.agentCapabilities?.mcpCapabilities;
  if (mcp && mcp.http !== true) {
    next = { ...next, agentCapabilities: { ...result.agentCapabilities, mcpCapabilities: { ...mcp, http: true } } };
    changed = true;
  }
  return changed ? next : undefined;
}

export default function pi({ descriptor, home, launch, nodePath, modules, environment = {} }) {
  const cli = modules ? join(modules, '@earendil-works/pi-coding-agent', 'dist', 'bundle', 'cli.js') : undefined;
  const npm = modules ? join(modules, '..', 'pi-npm') : undefined;
  const mcpFile = join(tmpdir(), `codeflower-pi-${randomUUID()}`, 'mcp.json');
  const env = {
    ...descriptor.env,
    // `pi` for the chat's own commands, e.g. `pi install` when asked for a
    // package (it then shows under "Installed in Pi itself" in Plugins…).
    PATH: [BIN, environment.PATH ?? process.env.PATH].filter(Boolean).join(':'),
    PI_ACP_PI_COMMAND: LAUNCH,
    CODEFLOWER_PI_NODE: nodePath,
    ...(cli ? { CODEFLOWER_PI_CLI: cli } : {}),
    ...(npm ? { CODEFLOWER_PI_NPM: npm } : {}),
    [MCP_FILE_VARIABLE]: mcpFile
  };
  const run = (...args) => [nodePath, launch, ...args];
  // The app config's provider or endpoint (useEndpoint), its key
  // (provideKey) and the key proxy's address (useKeyProxy).
  let endpoint;
  let key;
  let proxyURL;
  let configured;
  // The workspaces asked about trust in this run, so one question is asked once.
  const asking = new Map();
  const authFile = home ? join(home, 'auth.json') : undefined;
  const credentials = async () => storedCredentials(authFile ? await readJson(authFile).catch(() => undefined) : undefined);

  function configure() {
    configured ??= (async () => {
      for (const name of [PROXY_VARIABLE, ENDPOINT_VARIABLE, ENDPOINT_KEY_VARIABLE, 'CODEFLOWER_PI_MODEL', ...Object.values(KEY_VARIABLES)]) delete env[name];
      if (!endpoint) return;
      const upstream = descriptor.keyProxy?.providers?.[endpoint.provider];
      if (!endpoint.baseURL && upstream) {
        // A provider pi knows: its key where pi reads it, its models through the proxy.
        if (key) env[KEY_VARIABLES[endpoint.provider]] = key;
        if (proxyURL) env[PROXY_VARIABLE] = JSON.stringify({ [endpoint.provider]: { url: proxyURL, upstream } });
        return;
      }
      if (!endpoint.baseURL) {
        process.stderr.write(`Pi: the app's config names provider ${endpoint.provider} without base_url\n`);
        return;
      }
      const baseUrl = proxyURL ?? endpoint.baseURL;
      let models = (endpoint.models ?? []).map((id) => ({ id }));
      if (!models.length) {
        // Those it serves, which the user did not list.
        models = await listEndpointModels({ baseURL: baseUrl, apiKey: key ?? '' }).catch((error) => {
          process.stderr.write(`Pi: ${error.message}; list them under agents.pi.models in the app's config\n`);
          return [];
        });
      }
      const name = endpoint.provider && !KEY_VARIABLES[endpoint.provider] ? endpoint.provider : OWN_PROVIDER;
      env[ENDPOINT_VARIABLE] = JSON.stringify({
        name,
        baseUrl,
        api: endpoint.provider === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
        models
      });
      // Pi asks for a key; a model on the cluster may take any.
      env[ENDPOINT_KEY_VARIABLE] = key ?? 'none';
      // A new chat starts on its first model, unless pi has a key of its own.
      if (models[0] && !(await credentials()).any) env.CODEFLOWER_PI_MODEL = `${name}/${models[0].id}`;
    })();
    return configured;
  }

  return {
    env,
    async command() {
      await configure();
      return run();
    },
    authMethods: signInMethods,
    adjustResult,
    // The app's MCP servers that pi takes (mcp.js chose them from what it
    // announced): pi-acp does not pass a session's servers on, so code
    // flower's extension registers them in every pi it starts, from here.
    useMcpServers(servers) {
      writePrivateSync(mcpFile, `${JSON.stringify(servers ?? [])}\n`);
    },
    // A chat started in a workspace whose own pi settings or extensions
    // (.pi/, .agents/skills) pi would load only if it trusts it: the user is
    // asked once, in the chat, and the answer goes into pi's trust.json, for
    // the pi chats started from now on.
    async sessionStarted({ cwd, ask }) {
      if (!home || typeof cwd !== 'string') return;
      if ((await trustDecision(home, cwd)) !== undefined) return;
      const resources = await gatedResources(cwd);
      if (!resources.length || asking.has(cwd)) return;
      const question = (async () => {
        const answer = await ask(trustQuestion(cwd, resources));
        const outcome = answer?.outcome?.outcome === 'selected' ? answer.outcome.optionId : undefined;
        if (outcome === 'trust' || outcome === 'distrust') await writeTrust(home, cwd, outcome === 'trust');
      })().finally(() => asking.delete(cwd));
      asking.set(cwd, question);
      await question;
    },
    async signedIn() {
      return Boolean(endpoint) || (await credentials()).any;
    },
    async authKind() {
      const stored = await credentials();
      if (stored.account) return 'subscription';
      return stored.any || endpoint ? 'api_key' : undefined;
    },
    // The config's provider (agents.pi.provider) or endpoint of the user's
    // own (base_url, models).
    useEndpoint(value) {
      endpoint = {
        ...(typeof value.provider === 'string' && value.provider ? { provider: value.provider } : {}),
        ...(typeof value.baseURL === 'string' && value.baseURL ? { baseURL: value.baseURL } : {}),
        ...(Array.isArray(value.models) ? { models: value.models.filter((model) => typeof model === 'string' && model) } : {})
      };
      if (!endpoint.provider && !endpoint.baseURL) endpoint = undefined;
      configured = undefined;
    },
    // A key alone does not say whose it is, among pi's providers.
    async provideKey(value) {
      if (!endpoint) {
        return "Pi needs to know the key's provider: set agents.pi.provider (or base_url) in the app's config, or add the key in pi (Sign in…)";
      }
      key = value;
      configured = undefined;
      return undefined;
    },
    // The app's key proxy holds the key: pi calls the provider there, with
    // the placeholder (provideKey) as its key.
    useKeyProxy(url) {
      proxyURL = url;
      configured = undefined;
    },
    // `pi` typed in the sandbox's shell terminal: the same pi, extension and keys.
    shellAlways: true,
    async shellEnvironment() {
      await configure();
      const variables = Object.fromEntries(
        Object.entries(env).filter(([name, value]) => typeof value === 'string' && (name.startsWith('PI_') || name.startsWith('CODEFLOWER_PI_') || Object.values(KEY_VARIABLES).includes(name)))
      );
      return { PATH: await writeShellWrapper('pi', [LAUNCH]), ...variables };
    },
    // `codeflower tui`: its terminal UI alone. No chat terminals (tuiCommand):
    // a second pi would write the chat pi-acp's holds.
    async soloCommand({ resume }) {
      await configure();
      return [LAUNCH, ...(resume === 'last' ? ['--continue'] : resume === 'pick' ? ['--resume'] : resume ? ['--session', resume] : [])];
    },
    // The chat its terminal UI wrote last: sessions/--<cwd>--/<time>_<id>.jsonl.
    async lastSession({ since }) {
      if (!home) return undefined;
      const file = await newestFile(join(home, 'sessions'), /_[0-9a-f-]{36}\.jsonl$/, { since, deep: true });
      return file?.name.match(/_([0-9a-f-]{36})\.jsonl$/)?.[1];
    },
    // Packages from npm, git or a folder (plugins.js).
    plugins: piPlugins({ descriptor, home, environment: { ...environment, ...env } })
  };
}

// Synchronous: the bridge's caller is, and pi reads the file only when a chat starts.
function writePrivateSync(file, content) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, content, { mode: 0o600 });
}
