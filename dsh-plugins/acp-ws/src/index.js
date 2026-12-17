import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AGENT_NAMES, createAgents, ENDPOINTS_VARIABLE, PROVIDED_KEYS_VARIABLE } from './agents.js';
import { createAgentStore } from './agent-store.js';
import { readActions } from './actions.js';
import { MCP_SERVERS_VARIABLE, parseMcpServers } from './mcp.js';
import { PLUGINS_FETCH_VARIABLE, PLUGINS_VARIABLE, createPlugins, parsePlugins, runFetch } from './plugins.js';
import { readKeyProxy, shellKeyEnvironment, startEgressForwarder, startKeyForwarder, useKeyProxy } from './egress.js';
import { PAGE_DIRECTORY } from './page.js';
import { connectionUrl, pageLink, readyMessage, startBridge } from './server.js';
import { EXIT_CODES, runTask } from './task.js';
import { parseResume, runTui } from './tui.js';
import { readVersions } from './versions.js';
import { resolveIncludes } from './executor-folder.js';

const RUNTIME_MODULES = '/opt/codeflower/runtime/node_modules';
const STATE = '/codeflower-state';
const TEMPLATES = '/opt/codeflower/templates';

// The executor's instructions (executor-folder.js), or none in an image without the template.
async function readExecutorText() {
  try {
    const [template, agents] = await Promise.all([readFile(`${TEMPLATES}/EXECUTOR.md`, 'utf8'), readFile(`${TEMPLATES}/AGENTS.md`, 'utf8')]);
    return resolveIncludes(template, { 'AGENTS.md': agents });
  } catch (error) {
    process.stderr.write(`Executors get no instructions: ${error.message}\n`);
    return undefined;
  }
}
const INITIAL_PROMPT_FILE = process.env.CODEFLOWER_INITIAL_PROMPT_FILE;
// `--server`: the worker also serves the chat page on its port.
const SERVE_PAGE = process.env.CODEFLOWER_PAGE === '1';

function requiredEnvironment(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

// The worker runs every agent; a task, a terminal UI and a plugins fetch run
// run one, which CODEFLOWER_AGENT names.
const agentName = process.env.CODEFLOWER_AGENT || undefined;
if (agentName !== undefined && !AGENT_NAMES.includes(agentName)) {
  throw new Error(`CODEFLOWER_AGENT must be one of: ${AGENT_NAMES.join(', ')}`);
}
const oneAgent = () => {
  if (!agentName) throw new Error('CODEFLOWER_AGENT is required');
  return agentName;
};
const agents = createAgents({ nodePath: process.execPath, modules: RUNTIME_MODULES });

// The app's config may give agents API keys. They go into the agents' own
// files in the project, and leave this process's environment so that nothing
// started from here inherits them.
let providedKeys = {};
try {
  providedKeys = JSON.parse(process.env[PROVIDED_KEYS_VARIABLE] || '{}');
} catch {
  throw new Error(`${PROVIDED_KEYS_VARIABLE} is not valid JSON`);
}
delete process.env[PROVIDED_KEYS_VARIABLE];
// What the keys are for, where an agent has no one provider: the config's
// provider, base_url and models (CODEFLOWER_AGENT_ENDPOINTS), not secret.
let endpoints = {};
try {
  endpoints = JSON.parse(process.env[ENDPOINTS_VARIABLE] || '{}');
} catch {
  throw new Error(`${ENDPOINTS_VARIABLE} is not valid JSON`);
}
delete process.env[ENDPOINTS_VARIABLE];
for (const [name, endpoint] of Object.entries(endpoints ?? {})) {
  if (!agents[name] || !endpoint || typeof endpoint !== 'object') continue;
  if (agents[name].useEndpoint) agents[name].useEndpoint(endpoint);
  else process.stderr.write(`${agents[name].label} takes no provider or endpoint from the app's config\n`);
}
const storedKeys = new Set();
for (const [name, key] of Object.entries(providedKeys)) {
  if (!agents[name] || typeof key !== 'string' || !key) continue;
  try {
    const kept = await agents[name].provideKey?.(key);
    if (kept) process.stderr.write(`The API key from the app's config for ${agents[name].label} was not used: ${kept}\n`);
    else storedKeys.add(name);
  } catch (error) {
    throw new Error(`Could not store the API key from the app's config for ${agents[name].label}: ${error.message}`);
  }
}
// An agent without a key in the config this time forgets the key proxy's
// placeholder an earlier run stored, which would only fail now.
for (const [name, agent] of Object.entries(agents)) {
  if (typeof providedKeys[name] === 'string' && providedKeys[name]) continue;
  try {
    if (await agent.forgetPlaceholder?.()) process.stderr.write(`Removed the key proxy's placeholder for ${agent.label}: the app's config has no key for it\n`);
  } catch (error) {
    process.stderr.write(`Could not remove the key proxy's placeholder for ${agent.label}: ${error.message}\n`);
  }
}

// The key proxy: for the agents it names, the app sent a placeholder in
// place of the key, which stays with the app. They call their provider
// through it, at the address of a forwarder to the app; an agent whose own
// sign-in was kept calls its provider as before.
const keyProxy = readKeyProxy(process.env);
const keyForwarder = keyProxy.agents.length
  ? await startKeyForwarder(keyProxy).catch((error) => {
      throw new Error(`Could not reach the app's key proxy: ${error.message}`);
    })
  : undefined;
if (keyForwarder) useKeyProxy(agents, keyProxy.agents, storedKeys, keyForwarder.port);
// What the shell terminal needs for those agents, and for the agents that
// always set it up (shellAlways: Copilot's own variables and wrapper).
const shellAgents = [
  ...(keyForwarder ? keyProxy.agents.filter((name) => storedKeys.has(name)) : []),
  ...Object.keys(agents).filter((name) => agents[name].shellAlways)
];
const shellEnvironment = shellAgents.length
  ? await shellKeyEnvironment(agents, [...new Set(shellAgents)], new Set(shellAgents)).catch((error) => {
      process.stderr.write(`Could not prepare the shell terminal's agent settings: ${error.message}\n`);
      return {};
    })
  : {};

// MCP servers from the app's config. Their env and headers may hold secrets,
// so the variable leaves the environment too; the bridge gives them to the
// agent in each session.
let mcpServers;
try {
  mcpServers = parseMcpServers(process.env[MCP_SERVERS_VARIABLE]);
} catch (error) {
  throw new Error(`Could not read the MCP servers from the app's config: ${error.message}`);
}
delete process.env[MCP_SERVERS_VARIABLE];

// The agents' own plugins from the app's config, and whether this is the app's
// fetch run, which fetches them and exits.
let configuredPlugins;
try {
  configuredPlugins = parsePlugins(process.env[PLUGINS_VARIABLE]);
} catch (error) {
  throw new Error(`Could not read the plugins from the app's config: ${error.message}`);
}
delete process.env[PLUGINS_VARIABLE];
const FETCH_PLUGINS = process.env[PLUGINS_FETCH_VARIABLE] === '1';
delete process.env[PLUGINS_FETCH_VARIABLE];

// The agents, none of them in the image, are in the agent store when
// installed (agent-store.js): one that is not cannot run, the others do, and
// its windows hear why and can install it, after which it runs.
const agentStore = createAgentStore({ log: (message) => process.stderr.write(`${message}\n`) });
async function checkAvailable(name) {
  const missing = agentStore.missing(name, agents[name].label) ?? (await agents[name].missing?.());
  if (missing) agents[name].unavailable = missing;
  else delete agents[name].unavailable;
}
for (const name of AGENT_NAMES) await checkAvailable(name);
if (agentName && agents[agentName].unavailable) throw new Error(agents[agentName].unavailable);

// Each agent's plugins in the project's plugins/. An isolated sandbox reaches
// only the providers, so its plugins are fetched by the app's fetch run.
const pluginsOf = (name) =>
  createPlugins({
    agentName: name,
    hooks: agents[name].plugins,
    descriptor: agents[name].pluginsDescriptor,
    directory: join(process.env.CODEFLOWER_SESSIONS_DIR ? dirname(process.env.CODEFLOWER_SESSIONS_DIR) : STATE, 'plugins'),
    configured: configuredPlugins[name] ?? [],
    canFetch: FETCH_PLUGINS || !process.env.CODEFLOWER_EGRESS_SOCKET,
    log: (message) => process.stderr.write(`${message}\n`)
  });
const plugins = Object.fromEntries(AGENT_NAMES.map((name) => [name, pluginsOf(name)]));

// What the extension shows about this worker.
// The folders the app mounted, e.g. /data/input/study42, with their host paths.
function mounts() {
  try {
    const value = JSON.parse(process.env.CODEFLOWER_MOUNTS ?? '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

async function describe() {
  return {
    stateDirectory: process.env.CODEFLOWER_HOST_STATE ?? null,
    // The workspace's own folder, when the app mounts it from outside the project.
    workspaceDirectory: process.env.CODEFLOWER_HOST_WORKSPACE || null,
    engine: process.env.CODEFLOWER_ENGINE ?? 'apptainer',
    mounts: mounts()
  };
}

// A network-isolated sandbox's only way out: the app's proxy.
const egress = process.env.CODEFLOWER_EGRESS_SOCKET
  ? await startEgressForwarder(process.env.CODEFLOWER_EGRESS_SOCKET).catch((error) => {
      process.stderr.write(`The sandbox has no network: ${error.message}\n`);
    })
  : undefined;

// `codeflower plugins fetch` and before a start: the app's fetch run.
if (FETCH_PLUGINS) {
  const errors = await runFetch(plugins[oneAgent()]);
  egress?.close();
  keyForwarder?.close();
  process.exit(errors ? 1 : 0);
}

// `codeflower tui`: the agent's own terminal UI on the user's terminal, and
// no bridge; the sandbox ends with it.
if (process.env.CODEFLOWER_TUI === '1') {
  let code = 1;
  try {
    code = await runTui({
      agentName: oneAgent(),
      agent: agents[agentName],
      plugins: plugins[agentName],
      mcpServers,
      resume: parseResume(process.env.CODEFLOWER_TUI_RESUME),
      workspace: requiredEnvironment('CODEFLOWER_WORKSPACE'),
      log: (message) => process.stderr.write(`${message}\n`)
    });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
  }
  egress?.close();
  keyForwarder?.close();
  process.exit(code);
}

// `codeflower task`: the agent works on its task by itself, without VS Code.
if (process.env.CODEFLOWER_TASK_ATTEMPT_FILE) {
  if (INITIAL_PROMPT_FILE) {
    throw new Error('CODEFLOWER_TASK_ATTEMPT_FILE and CODEFLOWER_INITIAL_PROMPT_FILE cannot be used together');
  }
  const aborting = new AbortController();
  const wrapUpController = new AbortController();
  let wrappingUp = false;
  let lastCancelPress = 0;

  process.on('SIGTERM', () => aborting.abort());
  process.on('SIGINT', () => {
    if (!wrappingUp) {
      wrappingUp = true;
      wrapUpController.abort('interrupt');
      process.stderr.write('\nInterrupt received; wrapping up... (press Ctrl+C twice to cancel immediately)\n');
      return;
    }
    const now = Date.now();
    if (lastCancelPress && now - lastCancelPress <= 3000) {
      process.stderr.write('Cancelling...\n');
      aborting.abort();
    } else {
      lastCancelPress = now;
      process.stderr.write('Press Ctrl+C again within 3s to cancel wrap-up\n');
    }
  });

  const result = await runTask({
    agentName: oneAgent(),
    agent: agents[agentName],
    attemptFile: process.env.CODEFLOWER_TASK_ATTEMPT_FILE,
    sessionsDirectory: requiredEnvironment('CODEFLOWER_SESSIONS_DIR'),
    instanceId: requiredEnvironment('CODEFLOWER_INSTANCE_ID'),
    workspace: requiredEnvironment('CODEFLOWER_WORKSPACE'),
    templates: {
      instructions: await readFile(`${TEMPLATES}/TASK.md`, 'utf8'),
      continue: await readFile(`${TEMPLATES}/task/continue.md`, 'utf8'),
      wrapUp: await readFile(`${TEMPLATES}/task/wrap-up.md`, 'utf8'),
      verify: await readFile(`${TEMPLATES}/task/verify.md`, 'utf8')
    },
    signal: aborting.signal,
    wrapUpSignal: wrapUpController.signal,
    onWrapUp: () => {
      wrappingUp = true;
    },
    interactive: process.env.CODEFLOWER_TASK_INTERACTIVE === '1',
    ptyHelper: ['/opt/conda/bin/python3', '/opt/codeflower/bin/codeflower-pty'],
    mcpServers,
    plugins: plugins[agentName],
    input: process.stdin,
    authOut: process.stderr
  });
  egress?.close();
  keyForwarder?.close();
  if (result.message) process.stderr.write(`${result.message}\n`);
  process.exit(EXIT_CODES[result.status] ?? 1);
}

const initialPrompt = INITIAL_PROMPT_FILE ? (await readFile(INITIAL_PROMPT_FILE, 'utf8')).trim() : undefined;
if (INITIAL_PROMPT_FILE && !initialPrompt) {
  throw new Error('The initial task prompt file is empty');
}

// The run's TLS certificate (internal/sandbox/tls.go in the app): only the
// bridge needs it, not the agent or anything it starts.
const tlsCertificate = process.env.CODEFLOWER_TLS_CERT && process.env.CODEFLOWER_TLS_KEY
  ? { cert: process.env.CODEFLOWER_TLS_CERT, key: process.env.CODEFLOWER_TLS_KEY }
  : undefined;
delete process.env.CODEFLOWER_TLS_CERT;
delete process.env.CODEFLOWER_TLS_KEY;

const listenHost = process.env.CODEFLOWER_LISTEN_HOST ?? '0.0.0.0';
const bridge = await startBridge({
  host: listenHost,
  port: Number(process.env.CODEFLOWER_PORT ?? 0),
  listenSocket: process.env.CODEFLOWER_LISTEN_SOCKET || undefined,
  advertiseHost: requiredEnvironment('CODEFLOWER_ADVERTISE_HOST'),
  token: requiredEnvironment('CODEFLOWER_TOKEN'),
  tls: tlsCertificate,
  connectionFile: requiredEnvironment('CODEFLOWER_CONNECTION_FILE'),
  appPid: Number(process.env.CODEFLOWER_APP_PID ?? process.pid),
  instanceId: requiredEnvironment('CODEFLOWER_INSTANCE_ID'),
  slurmJobId: process.env.CODEFLOWER_SLURM_JOB_ID,
  sessionsDirectory: requiredEnvironment('CODEFLOWER_SESSIONS_DIR'),
  agents,
  agentStore,
  checkAvailable,
  shellEnvironment,
  initialPrompt,
  // `codeflower run`: the agent its task is for.
  initialPromptAgent: process.env.CODEFLOWER_INITIAL_PROMPT_AGENT || undefined,
  mcpServers,
  plugins,
  // The batch job's end, from the app (Slurm, PBS, HTCondor or --time-limit).
  allocationEnd: Date.parse(process.env.CODEFLOWER_ALLOCATION_END ?? '') || undefined,
  actions: await readActions(`${TEMPLATES}/actions`),
  executorText: await readExecutorText(),
  wrapUpTemplate: await readFile(`${TEMPLATES}/wrap-up.md`, 'utf8'),
  wrapUpQuitTemplate: await readFile(`${TEMPLATES}/wrap-up-quit.md`, 'utf8'),
  versions: await readVersions({ runtimeModules: RUNTIME_MODULES, pageDirectory: PAGE_DIRECTORY }),
  ptyHelper: ['/opt/conda/bin/python3', '/opt/codeflower/bin/codeflower-pty'],
  // Output and code folders: reports there take comments, like those in the workspace.
  writableFolders: mounts()
    .filter((mount) => mount && typeof mount.target === 'string' && mount.readOnly === false)
    .map((mount) => mount.target),
  describe,
  page: SERVE_PAGE && { directory: PAGE_DIRECTORY },
  // The page's Quit: stop as on SIGTERM, which ends the sandbox.
  onQuit: () => void stop().then(() => process.exit(process.exitCode ?? 0))
});

const workerLine = connectionUrl(bridge.address.host, bridge.address.port, bridge.address.token, bridge.address.fingerprint);
// VS Code on this node, or connected to it over Remote-SSH, reaches the
// worker on loopback, which its network address may not be from the node itself.
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];
const localLine = LOOPBACK.includes(bridge.address.host)
  ? workerLine
  : !process.env.CODEFLOWER_LISTEN_SOCKET && ['0.0.0.0', '::', '127.0.0.1', 'localhost'].includes(listenHost)
    ? connectionUrl('127.0.0.1', bridge.address.port, bridge.address.token, bridge.address.fingerprint)
    : undefined;
process.stderr.write(
  readyMessage({
    agents: AGENT_NAMES.filter((name) => !agents[name].unavailable).map((name) => agents[name].label),
    workerLine,
    localLine,
    page: SERVE_PAGE ? pageLink(bridge.address.host, bridge.address.port, bridge.address.token) : undefined,
    appLinks: process.env.CODEFLOWER_APP_LINKS === '1'
  })
);

let stopping;
const stop = () => {
  egress?.close();
  keyForwarder?.close();
  stopping ??= bridge.close().catch((error) => {
    process.stderr.write(`Could not stop ACP WebSocket bridge: ${error.message}\n`);
    process.exitCode = 1;
  });
  return stopping;
};

process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
