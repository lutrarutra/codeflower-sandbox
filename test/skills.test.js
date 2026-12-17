import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const skills = fileURLToPath(new URL('../skills', import.meta.url));

// Every agent reads the skills' front matter, some with a strict YAML parser
// (Copilot leaves out a skill it cannot parse). In an unquoted value, ": "
// starts a mapping and " #" a comment: quote the value or reword it.
test("the skills' front matter is plain YAML a strict parser takes", () => {
  const names = readdirSync(skills, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  assert.ok(names.length > 0);
  for (const name of names) {
    const text = readFileSync(join(skills, name, 'SKILL.md'), 'utf8');
    const front = text.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(front, `${name}: no front matter`);
    for (const line of front[1].split('\n')) {
      const field = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
      if (!field) continue;
      const value = field[2];
      if (/^["'|>]/.test(value)) continue;
      assert.ok(!/:\s/.test(value) && !/\s#/.test(value), `${name}: ${field[1]} needs quotes or rewording: ${value.slice(0, 80)}…`);
    }
  }
});
