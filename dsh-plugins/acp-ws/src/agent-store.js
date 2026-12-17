// The agents the image runs but does not contain (all of them): it pins their
// versions in /opt/codeflower/agents.json, and codeflower-agents installs them
// into the agent store, /opt/codeflower/agent-store/<id>/<version>-<platform>/,
// where the image's links to each agent point. The app mounts its agents
// folder there, read-only: an agent is installed by the app, which the bridge
// asks through a spool in the project (CODEFLOWER_AGENTS_SPOOL; the app runs
// codeflower-agents in a container of its own with the folder writable), and
// appears here at once. Without the app (plain Docker with a volume at the
// store), the bridge runs codeflower-agents itself when it can write there.
import { spawn } from 'node:child_process';
import { constants, existsSync, readFileSync } from 'node:fs';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const MANIFEST = '/opt/codeflower/agents.json';
export const SPOOL_VARIABLE = 'CODEFLOWER_AGENTS_SPOOL';
const INSTALLER = '/opt/codeflower/bin/codeflower-agents';
const POLL_MS = 500;
// The app answers within seconds; the download itself can take long.
const ANSWER_MS = 60_000;
const INSTALL_MS = 60 * 60_000;

function readManifest(path) {
  try {
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    return manifest?.agents && typeof manifest.platform === 'string' ? manifest : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The image's agent store: which agents it installs, whether each is
 * installed, and installing one. `manifest` and `installer` are the image's
 * (tests give their own); `spool` is the app's (CODEFLOWER_AGENTS_SPOOL).
 */
export function createAgentStore({
  manifestPath = MANIFEST,
  spool = process.env[SPOOL_VARIABLE],
  installer = INSTALLER,
  timing = {},
  log = () => {}
} = {}) {
  const manifest = readManifest(manifestPath);
  const store = process.env.CODEFLOWER_AGENT_STORE || manifest?.store || '/opt/codeflower/agent-store';
  const pollMs = timing.pollMs ?? POLL_MS;
  const answerMs = timing.answerMs ?? ANSWER_MS;
  const installMs = timing.installMs ?? INSTALL_MS;
  // Each agent's install in progress or last failed: { state, received, total, message }.
  const states = new Map();
  const running = new Map();

  const installable = (id) => Boolean(manifest?.agents?.[id]);
  const folder = (id) => join(store, id, `${manifest.agents[id].version}-${manifest.platform}`);
  const installed = (id) => !installable(id) || existsSync(join(folder(id), 'VERSION'));
  const label = (id, name) => name ?? manifest?.agents?.[id]?.name ?? id;

  async function storeWritable() {
    try {
      await access(store, constants.W_OK);
      return existsSync(installer);
    } catch {
      return false;
    }
  }

  // How this sandbox installs: through the app, or itself; undefined when it cannot.
  async function method() {
    if (spool) return 'app';
    return (await storeWritable()) ? 'self' : undefined;
  }

  function setState(id, state, onChange) {
    states.set(id, state);
    onChange?.(id, state);
  }

  // Through the app: a request in the spool, then the app's status file until
  // it says done or error.
  async function installByApp(id, onChange) {
    const requests = join(spool, 'requests');
    const statusFile = join(spool, 'status', `${id}.json`);
    await mkdir(requests, { recursive: true });
    await rm(statusFile, { force: true });
    const temporary = join(requests, `.${id}.${process.pid}.tmp`);
    await writeFile(temporary, `${JSON.stringify({ agent: id, version: manifest.agents[id].version })}\n`);
    await rename(temporary, join(requests, `${id}.json`));
    const started = Date.now();
    let answered = false;
    let last = '';
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      let status;
      try {
        status = JSON.parse(await readFile(statusFile, 'utf8'));
      } catch {
        status = undefined;
      }
      if (status) {
        answered = true;
        const text = JSON.stringify(status);
        if (text !== last) {
          last = text;
          if (status.state === 'done') return;
          if (status.state === 'error') throw new Error(status.message || 'the app could not install it');
          setState(id, { state: 'installing', received: status.received ?? 0, total: status.total ?? 0 }, onChange);
        }
      }
      const waited = Date.now() - started;
      if (!answered && waited > answerMs) {
        await rm(join(requests, `${id}.json`), { force: true });
        throw new Error('the code flower app did not answer: update it, or run `codeflower agents install ' + id + '` on this computer');
      }
      if (waited > installMs) throw new Error('the install took too long');
    }
  }

  // Itself: codeflower-agents into the store, read as it reports.
  function installBySelf(id, onChange) {
    return new Promise((resolve, reject) => {
      const child = spawn(installer, ['install', id, '--progress'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let failure;
      let errors = '';
      child.stderr.on('data', (chunk) => {
        errors = (errors + chunk).slice(-2000);
      });
      createInterface({ input: child.stdout }).on('line', (line) => {
        const [kind, , ...rest] = line.split(' ');
        if (kind === 'progress') setState(id, { state: 'installing', received: Number(rest[0]) || 0, total: Number(rest[1]) || 0 }, onChange);
        else if (kind === 'error') failure = rest.join(' ');
      });
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0 ? resolve() : reject(new Error(failure || errors.trim() || `codeflower-agents exited with ${code}`))
      );
    });
  }

  return {
    manifest,
    installable,
    installed,

    /** Why an agent cannot run here, if it is one the store installs and it is not installed. */
    missing(id, name) {
      if (!installable(id) || installed(id)) return undefined;
      return `${label(id, name)} is not installed in this sandbox: press Install, or run \`codeflower agents install ${id}\` on this computer.`;
    },

    /** What the windows show of an agent's install: whether they can, and how it goes. */
    async describe(id) {
      if (!installable(id) || installed(id)) return {};
      const how = await method();
      return {
        install: {
          available: Boolean(how),
          version: manifest.agents[id].version,
          ...(states.get(id) ?? { state: 'none' })
        }
      };
    },

    /**
     * Installs an agent's pinned version; onChange(id, state) hears its
     * progress. One install per agent at a time: a second call joins it.
     */
    install(id, onChange) {
      if (!installable(id)) return Promise.reject(new Error(`${id} is not an agent this image installs`));
      if (installed(id)) return Promise.resolve();
      if (running.has(id)) return running.get(id);
      const work = (async () => {
        const how = await method();
        if (!how) {
          throw new Error(
            `This sandbox cannot install ${label(id)}: run \`codeflower agents install ${id}\` on this computer, then restart the sandbox.`
          );
        }
        setState(id, { state: 'installing', received: 0, total: 0 }, onChange);
        log(`Installing ${label(id)} ${manifest.agents[id].version} (${how === 'app' ? 'by the app' : 'into the store'})`);
        if (how === 'app') await installByApp(id, onChange);
        else await installBySelf(id, onChange);
        if (!installed(id)) throw new Error(`${label(id)} is still not in the agent store`);
        states.delete(id);
        onChange?.(id, { state: 'done' });
        log(`Installed ${label(id)}`);
      })()
        .catch((error) => {
          setState(id, { state: 'error', message: error.message }, onChange);
          log(`Could not install ${label(id)}: ${error.message}`);
          throw error;
        })
        .finally(() => running.delete(id));
      running.set(id, work);
      return work;
    }
  };
}
