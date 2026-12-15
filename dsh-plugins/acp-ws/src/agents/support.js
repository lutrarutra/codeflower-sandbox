// Helpers for agents' hooks: reading and writing the files in their homes.
import { access, chmod, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export class InvalidRequest extends Error {
  /** `data` goes to the client with the error, e.g. `{ conflict: true }`. */
  constructor(message, data) {
    super(message);
    if (data) this.data = data;
  }
}

export async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function readText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

export async function readJson(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${path}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Expected a JSON object in ${path}`);
  }
  return value;
}

export async function writePrivate(path, content) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
}

// The app's key proxy sends a placeholder in the key's place
// (sk-ant-api03-cfproxy-…, sk-cfproxy-…), which works only through it, in its
// run. One left in an agent's files after the config's key is gone would fail
// against the provider, so the agents forget it (forgetPlaceholder).
export function isKeyPlaceholder(key) {
  return typeof key === 'string' && /-cfproxy-[0-9a-f]+$/.test(key);
}

// A folder of its own in the container's /tmp with one script, `name`, that
// runs `command` with the arguments it is given: the shell terminal puts it
// first on its PATH (CODEFLOWER_SHELL_PATH), where an agent needs settings on
// its command line.
export async function writeShellWrapper(name, command) {
  const folder = join(tmpdir(), `codeflower-shell-${randomUUID()}`);
  const quote = (word) => `'${String(word).replaceAll("'", `'\\''`)}'`;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(join(folder, name), `#!/bin/sh\nexec ${command.map(quote).join(' ')} "$@"\n`, { mode: 0o700 });
  await chmod(join(folder, name), 0o700);
  return folder;
}

export function requireString(value, label) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) {
    throw new InvalidRequest(`${label} is required`);
  }
  return value.trim();
}

// The file under `folder` (and its subfolders, with `deep`) whose name matches
// `pattern` and that changed last, after `since` (ms); undefined if none did.
export async function newestFile(folder, pattern, { since = 0, deep = false } = {}) {
  let entries;
  try {
    entries = await readdir(folder, { recursive: deep, withFileTypes: true });
  } catch {
    return undefined;
  }
  let newest;
  for (const entry of entries) {
    if (!entry.isFile() || !pattern.test(entry.name)) continue;
    const path = join(entry.parentPath ?? entry.path, entry.name);
    const { mtimeMs } = await stat(path).catch(() => ({ mtimeMs: 0 }));
    if (mtimeMs >= since && (!newest || mtimeMs > newest.mtimeMs)) newest = { path, name: entry.name, mtimeMs };
  }
  return newest;
}

// The agents whose telemetry the user allowed (agents.<id>.telemetry in the
// app's config, for those whose descriptor says `telemetry`): a JSON list of
// ids. Their telemetry is off unless they are listed.
export const TELEMETRY_VARIABLE = 'CODEFLOWER_AGENT_TELEMETRY';

export function telemetryAllowed(environment, id) {
  try {
    const allowed = JSON.parse(environment?.[TELEMETRY_VARIABLE] || '[]');
    return Array.isArray(allowed) && allowed.includes(id);
  } catch {
    return false;
  }
}
