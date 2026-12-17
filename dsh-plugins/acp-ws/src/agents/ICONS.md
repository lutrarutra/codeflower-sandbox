# Agent icons

Each agent's `icon.svg` comes from [@lobehub/icons-static-svg](https://www.npmjs.com/package/@lobehub/icons-static-svg)
1.102.0 (MIT, © LobeHub), with the `width`, `height` and `style` attributes of its `<svg>` removed:

| Agent | File in the package |
|---|---|
| claude | `icons/claudecode-color.svg` |
| codex | `icons/codex-color.svg` (without its white tile, like the others; gradient id renamed `codex-gradient`) |
| dsh | `icons/deepseek-color.svg` |
| opencode | `icons/opencode.svg` (monochrome only: `"mono": true` in its `agent.json`) |
| antigravity | `icons/antigravity-color.svg` (ids renamed `antigravity-N`) |
| copilot | `icons/githubcopilot.svg` (monochrome only: `"mono": true` in its `agent.json`) |

Pi's is not in the package: `pi/icon.svg` is pi.dev's colour logo (`https://pi.dev/logo-auto.svg`, fetched 2026-12-17),
redrawn on the 24×24 grid with its three paths and colours unchanged (the mark is a 4×4 grid, so each cell is 5 units).

The logos are trademarks of their owners and identify the agents only. An icon must stay a plain SVG, with no
script, event attribute or external reference (`test/agents.test.js` checks this).
