// Pi loads a workspace's own settings, extensions and MCP servers (.pi/,
// .agents/skills) only if it trusts the workspace. It asks in its terminal UI;
// over ACP it cannot ask and skips them (and an extension cannot ask either:
// the decision is taken once, when pi starts, before it can show anything).
// So the bridge asks in the chat and writes pi's own trust.json, which the pi
// of every chat started afterwards reads.
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { exists, readJson, writePrivate } from '../support.js';

// What pi asks about (pi's docs, security.md, "Resources protected by project trust").
const GATED = ['.pi/settings.json', '.pi/mcp.json', '.pi/extensions', '.pi/skills', '.pi/prompts', '.pi/themes', '.pi/SYSTEM.md', '.pi/APPEND_SYSTEM.md'];

const canonical = (path) => realpath(path).catch(() => path);

/**
 * The resources in `cwd` that need pi's trust: those under its .pi/, and
 * .agents/skills in it or a folder above, up to its repository's root.
 */
export async function gatedResources(cwd) {
  const found = [];
  for (const name of GATED) if (await exists(join(cwd, name))) found.push(name);
  let folder = cwd;
  for (;;) {
    const skills = join(folder, '.agents', 'skills');
    if ((await stat(skills).catch(() => undefined))?.isDirectory()) {
      found.push(folder === cwd ? '.agents/skills' : skills);
      break;
    }
    if (await exists(join(folder, '.git'))) break;
    const parent = dirname(folder);
    if (parent === folder) break;
    folder = parent;
  }
  return found;
}

/** The saved decision that applies to `cwd`: its own or the closest folder's above; undefined without one. */
export async function trustDecision(home, cwd) {
  const saved = await readJson(join(home, 'trust.json')).catch(() => undefined);
  if (!saved) return undefined;
  let folder = await canonical(cwd);
  for (;;) {
    if (typeof saved[folder] === 'boolean') return saved[folder];
    const parent = dirname(folder);
    if (parent === folder) return undefined;
    folder = parent;
  }
}

export async function writeTrust(home, cwd, trusted) {
  const file = join(home, 'trust.json');
  const saved = (await readJson(file).catch(() => undefined)) ?? {};
  await writePrivate(file, `${JSON.stringify({ ...saved, [await canonical(cwd)]: trusted }, null, 2)}\n`);
}

/** The question the chat shows, as askUser takes it. */
export function trustQuestion(cwd, resources) {
  const text = [
    `This workspace has pi settings or extensions of its own: ${resources.join(', ')}.`,
    'Extensions are programs: trusted, they run in every pi chat started in this workspace from now on (this chat goes on without them).',
    `Pi remembers the answer for ${cwd}.`
  ].join('\n\n');
  return {
    toolCall: {
      toolCallId: `codeflower-pi-trust-${randomUUID().slice(0, 8)}`,
      title: `Trust the pi settings of ${basename(cwd) || cwd}?`,
      kind: 'other',
      status: 'pending',
      rawInput: { cwd, resources },
      content: [{ type: 'content', content: { type: 'text', text } }]
    },
    options: [
      { optionId: 'trust', name: 'Trust', kind: 'allow_always' },
      { optionId: 'distrust', name: "Don't trust", kind: 'reject_always' }
    ]
  };
}
