// Pi's packages (docs/plugins.md): extensions, skills, prompt templates and
// themes from npm, git or a folder. The fetch runs pi's own installer, `pi
// install`, with an agent folder of its own (plugins/pi/fetch), so it never
// touches the project's pi settings. That folder's settings name the npm that
// comes with pi in the agent store (the image has none) with install scripts
// off. npm packages land in fetch/npm/node_modules with a package-lock.json of
// every version; git ones in fetch/git/<host>/<path>.
// activate() lists the fetched packages in the project's pi settings
// (settings.json `packages`) by their folders, which pi loads in place and
// offline; it removes only the entries it wrote before, so packages the user
// installed with `pi install` stay.
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readJson, writePrivate } from '../support.js';

const RUN_TIMEOUT_MS = 10 * 60_000;
const LIST_TIMEOUT_MS = 30_000;

const fetchFolder = (dir) => join(dir, 'fetch');

/** An entry's source as `pi install` takes it. */
export function piSource(entry) {
  switch (entry.kind) {
    case 'npm':
      return `npm:${entry.package}@${entry.version}`;
    case 'github':
      return `git:github.com/${entry.repository}${entry.ref ? `@${entry.ref}` : ''}`;
    case 'git':
      return `git:${entry.url}${entry.ref ? `@${entry.ref}` : ''}`;
    case 'path':
      return entry.path;
    default:
      throw new Error(`Pi does not take ${entry.kind} packages`);
  }
}

/**
 * `pi list`: each package's source and folder, from lines such as
 *   User packages:
 *     npm:pi-web-access@0.49.0
 *       /fetch/npm/node_modules/pi-web-access
 */
export function parseList(text) {
  const packages = [];
  let scope;
  let current;
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    const heading = /^(\S.*?) packages:\s*$/.exec(line);
    if (heading) {
      scope = heading[1].toLowerCase();
      current = undefined;
      continue;
    }
    // Lines outside a heading are messages, such as "No packages installed."
    if (!scope) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= 2) {
      current = { source: line.trim(), scope };
      packages.push(current);
    } else if (current && !current.path) {
      current.path = line.trim();
    }
  }
  return packages;
}

/** The version a fetched package's folder holds: its package.json's. */
async function versionOf(folder) {
  const manifest = await readJson(join(folder, 'package.json')).catch(() => undefined);
  return typeof manifest?.version === 'string' ? manifest.version : undefined;
}

export function piPlugins({ descriptor, home, launch, environment = process.env }) {
  // The store's pi and npm; launch is pi's ACP adapter, not pi.
  const pi = () => environment.CODEFLOWER_PI_CLI;
  const npm = () => environment.CODEFLOWER_PI_NPM;
  const node = () => environment.CODEFLOWER_PI_NODE || process.execPath;
  const baseEnvironment = () => {
    const result = { ...environment };
    for (const name of Object.keys(result)) if (name.startsWith('CODEFLOWER_')) delete result[name];
    for (const name of descriptor.credentialVariables ?? []) delete result[name];
    return { ...result, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' };
  };
  const run = (args, agentDir, timeout = RUN_TIMEOUT_MS) =>
    new Promise((done, reject) => {
      const child = spawn(node(), [pi(), ...args], {
        env: { ...baseEnvironment(), PI_CODING_AGENT_DIR: agentDir },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
      child.once('error', reject);
      child.once('close', (code, signal) => done({ code: signal ? 1 : code, stdout, stderr }));
    });
  const failure = (result) => {
    const lines = `${result.stderr}\n${result.stdout}`.split('\n').map((line) => line.trim());
    return lines.filter((line) => line && !/^npm (notice|warn)/.test(line)).pop() || `exited with ${result.code}`;
  };
  const npmCommand = () => [node(), join(npm(), 'bin', 'npm-cli.js'), '--ignore-scripts'];
  const installed = () => Boolean(pi() && npm());

  // The fetch folder's settings: the npm that comes with pi, without install scripts.
  const prepare = async (dir) => {
    const folder = fetchFolder(dir);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const file = join(folder, 'settings.json');
    const settings = (await readJson(file).catch(() => undefined)) ?? {};
    const wanted = npmCommand();
    if (JSON.stringify(settings.npmCommand) !== JSON.stringify(wanted)) {
      await writePrivate(file, `${JSON.stringify({ ...settings, npmCommand: wanted }, null, 2)}\n`);
    }
    return folder;
  };

  // Where each fetched entry is: its folder from the fetch folder's `pi list`.
  const fetchedFolders = async (dir, entries) => {
    const listed = await run(['list'], fetchFolder(dir), LIST_TIMEOUT_MS);
    if (listed.code !== 0) throw new Error(failure(listed));
    const bySource = new Map(parseList(listed.stdout).map((entry) => [entry.source, entry.path]));
    return new Map(
      entries.flatMap((entry) => {
        if (entry.kind === 'path') return [[entry.id, entry.path]];
        const path = bySource.get(piSource(entry));
        return path ? [[entry.id, path]] : [];
      })
    );
  };

  return {
    async fetch(entries, dir) {
      if (!installed()) throw new Error('Pi is not installed in this sandbox');
      const folder = await prepare(dir);
      const errors = new Map();
      for (const entry of entries) {
        if (entry.kind === 'path') continue;
        const result = await run(['install', piSource(entry)], folder);
        if (result.code !== 0) errors.set(entry.id, failure(result));
      }
      const folders = await fetchedFolders(dir, entries.filter((entry) => !errors.has(entry.id)));
      return Promise.all(
        entries.map(async (entry) => {
          if (errors.has(entry.id)) return { id: entry.id, error: errors.get(entry.id) };
          const path = folders.get(entry.id);
          if (!path) return { id: entry.id, error: 'pi installed it, but does not list it' };
          return { id: entry.id, version: entry.kind === 'npm' ? entry.version : ((await versionOf(path)) ?? entry.ref ?? 'unknown') };
        })
      );
    },

    async activate(entries, dir) {
      if (!home) throw new Error('PI_CODING_AGENT_DIR is not set');
      const folders = entries.length && installed() ? await fetchedFolders(dir, entries) : new Map();
      const paths = entries.flatMap((entry) => (folders.has(entry.id) ? [resolve(folders.get(entry.id))] : []));
      const recordFile = join(dir, 'activated.json');
      const record = (await readJson(recordFile).catch(() => undefined)) ?? {};
      const before = Array.isArray(record.packages) ? record.packages : [];
      const file = join(home, 'settings.json');
      const settings = (await readJson(file)) ?? {};
      if (settings.packages !== undefined && !Array.isArray(settings.packages)) throw new Error(`Expected packages to be a JSON list in ${file}`);
      const source = (item) => (typeof item === 'string' ? item : item?.source);
      const own = (settings.packages ?? []).filter((item) => !before.includes(source(item)) && !paths.includes(source(item)));
      const next = { ...settings, packages: [...own, ...paths] };
      if (!next.packages.length) delete next.packages;
      // `pi install` typed in the sandbox needs an npm: the one that comes
      // with pi (with npm's own rules for install scripts), unless the user's
      // settings name another.
      const users = settings.npmCommand !== undefined && JSON.stringify(settings.npmCommand) !== JSON.stringify(record.npmCommand);
      const npmCommand = installed() && !users ? [node(), join(npm(), 'bin', 'npm-cli.js')] : undefined;
      if (npmCommand) next.npmCommand = npmCommand;
      if (JSON.stringify(next) !== JSON.stringify(settings)) await writePrivate(file, `${JSON.stringify(next, null, 2)}\n`);
      await writePrivate(recordFile, `${JSON.stringify({ packages: paths, ...(npmCommand ? { npmCommand } : {}) }, null, 2)}\n`);
      return { env: {} };
    },

    // The packages the user installed in pi itself (`pi install` in the shell,
    // or a chat's agent); those code flower lists are left out.
    async list(dir) {
      if (!home || !installed()) return [];
      const result = await run(['list'], home, LIST_TIMEOUT_MS);
      if (result.code !== 0) throw new Error(failure(result));
      const managed = new Set((await readJson(join(dir, 'activated.json')).catch(() => undefined))?.packages ?? []);
      return parseList(result.stdout)
        .filter((entry) => !managed.has(entry.source) && !(entry.path && managed.has(entry.path)))
        .map((entry) => ({ name: entry.source, enabled: true, origin: 'native' }));
    }
  };
}
