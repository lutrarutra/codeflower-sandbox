import { createConnection, createServer } from 'node:net';

// In a network-isolated sandbox, HTTPS_PROXY points here, and each connection
// is passed unchanged to the app's proxy through its socket.
export const EGRESS_HOST = '127.0.0.1';
export const EGRESS_PORT = 3128;

export async function startEgressForwarder(socketPath, { host = EGRESS_HOST, port = EGRESS_PORT } = {}) {
  return startForwarder({ path: socketPath }, { host, port });
}

export const KEY_PROXY_VARIABLES = ['CODEFLOWER_KEY_PROXY', 'CODEFLOWER_KEY_SOCKET', 'CODEFLOWER_KEY_ADDRESS'];

// Which agents call their provider through the app's key proxy, and how it is
// reached; the variables leave the environment.
export function readKeyProxy(environment) {
  let agents = [];
  try {
    agents = JSON.parse(environment.CODEFLOWER_KEY_PROXY || '[]');
  } catch {
    throw new Error('CODEFLOWER_KEY_PROXY is not valid JSON');
  }
  if (!Array.isArray(agents) || agents.some((name) => typeof name !== 'string')) {
    throw new Error('CODEFLOWER_KEY_PROXY must be a list of agent ids');
  }
  const proxy = { agents, socket: environment.CODEFLOWER_KEY_SOCKET || undefined, address: environment.CODEFLOWER_KEY_ADDRESS || undefined };
  for (const name of KEY_PROXY_VARIABLES) delete environment[name];
  if (agents.length && !proxy.socket && !proxy.address) {
    throw new Error('CODEFLOWER_KEY_PROXY needs CODEFLOWER_KEY_SOCKET or CODEFLOWER_KEY_ADDRESS');
  }
  return proxy;
}

// Points the agents the app proxies at the forwarder on port, each under its
// own path. Only those that stored the placeholder: one whose own sign-in was
// kept (stored lacks it) calls its provider as before.
export function useKeyProxy(agents, names, stored, port) {
  for (const name of names) {
    if (stored.has(name)) agents[name]?.useKeyProxy?.(`http://${EGRESS_HOST}:${port}/${name}`);
  }
}

// What the sandbox's shell terminal needs for those agents too, so that
// `claude` or `codex` typed there calls through the forwarder: each agent's
// variables (shellEnvironment), and the folders it puts first on the PATH in
// CODEFLOWER_SHELL_PATH, which the image's profile script reads (a login
// shell starts PATH over).
export async function shellKeyEnvironment(agents, names, stored) {
  const environment = {};
  const folders = [];
  for (const name of names) {
    if (!stored.has(name)) continue;
    const { PATH: folder, ...variables } = (await agents[name]?.shellEnvironment?.()) ?? {};
    Object.assign(environment, variables);
    if (folder) folders.push(folder);
  }
  if (folders.length) environment.CODEFLOWER_SHELL_PATH = folders.join(':');
  return environment;
}

// The app's key proxy, which adds the agents' API keys to their requests
// (CODEFLOWER_KEY_PROXY): a socket where the engine can share one, else an
// address on the app's machine. Port 0 takes a free port: an Apptainer
// sandbox with an open network shares the node's loopback.
export async function startKeyForwarder({ socket, address }) {
  if (socket) return startForwarder({ path: socket }, { host: EGRESS_HOST, port: 0 });
  const match = /^(.+):(\d+)$/.exec(address ?? '');
  if (!match) throw new Error(`CODEFLOWER_KEY_ADDRESS is not HOST:PORT: ${address}`);
  return startForwarder({ host: match[1].replace(/^\[|\]$/g, ''), port: Number(match[2]) }, { host: EGRESS_HOST, port: 0 });
}

// Each connection to host:port is passed unchanged to target, a socket
// ({path}) or an address ({host, port}).
async function startForwarder(target, { host, port }) {
  const connections = new Set();
  // Half-open, so an answer still arrives after the client finished sending.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const app = createConnection({ ...target, allowHalfOpen: true });
    connections.add(client).add(app);
    // Each side ends the other through the pipes; a failure ends both.
    const fail = () => {
      client.destroy();
      app.destroy();
    };
    for (const side of [client, app]) {
      side.on('error', fail);
      side.on('close', () => connections.delete(side));
    }
    client.pipe(app).pipe(client);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    port: server.address().port,
    close() {
      for (const connection of connections) connection.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}
