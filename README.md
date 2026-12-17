<p align="center">
  <img src="assets/icon.svg" width="112" height="112" alt="code flower sandbox icon">
</p>

<h1 align="center">code flower sandbox</h1>

<p align="center">The isolated image the agents work in, and the bridge to VS Code.</p>

<p align="center">
  <a href="https://github.com/lutrarutra/codeflower-app"><img src="https://raw.githubusercontent.com/lutrarutra/codeflower-app/main/assets/icon.png" width="20" height="20" alt=""> app</a>
  &nbsp;·&nbsp;
  <b><img src="assets/icon.png" width="20" height="20" alt=""> sandbox</b>
  &nbsp;·&nbsp;
  <a href="https://github.com/lutrarutra/codeflower-vsc-extension"><img src="https://raw.githubusercontent.com/lutrarutra/codeflower-vsc-extension/main/media/icon.png" width="20" height="20" alt=""> VS Code extension</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/lutrarutra/storyteller"><img src="https://raw.githubusercontent.com/lutrarutra/storyteller/main/assets/icon.png" width="20" height="20" alt=""> storyteller</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/lutrarutra/codeflower-tunnel"><img src="https://raw.githubusercontent.com/lutrarutra/codeflower-tunnel/main/assets/icon.png" width="20" height="20" alt=""> tunnel</a>
  &nbsp;·&nbsp;
  <a href="https://docs.codeflower.app">docs.codeflower.app</a>
</p>

The container image a code flower worker runs: the tools agents use to work on your data, the bridge
that connects VS Code and the browser to them over one authenticated WebSocket, and the installer of the
agents themselves, none of which is in the image. DeepSeek Harness (dsh), Claude Code, Codex, OpenCode,
Antigravity, GitHub Copilot and Pi are each downloaded, unmodified, from their publishers by `codeflower-agents` into an
agents folder outside the image, which keeps the image small and each agent under its own terms. The image
pins the version of each (`/opt/codeflower/agents.json`, and the labels `codeflower.agent.<id>`), and
its paths to them are links into `/opt/codeflower/agent-store`, where the app mounts the folder read-only.

## Install

You normally do not install it yourself: the [app](https://github.com/lutrarutra/codeflower-app)
downloads the release it was tested with and starts it (`codeflower pull`, `codeflower sandbox`).
To get it by hand:

```sh
docker pull ghcr.io/lutrarutra/codeflower-sandbox:0.13
apptainer pull codeflower-sandbox.sif docker://ghcr.io/lutrarutra/codeflower-sandbox:0.13
```

Releases are published for linux/amd64 and linux/arm64, tagged `X.Y.Z`, `X.Y`, `latest` and
`sha-<commit>`. Run your own build with `codeflower sandbox --image codeflower-sandbox` (or
`--image FILE.sif`).

### Agents without the app

The app installs the agents for you (`codeflower agents install codex`, or the Install button in a
sandbox). With plain Docker, give the image a volume at the agent store and run its installer once:

```sh
docker volume create codeflower-agents
docker run --rm -v codeflower-agents:/opt/codeflower/agent-store \
  --entrypoint codeflower-agents ghcr.io/lutrarutra/codeflower-sandbox:0.13 install codex
docker run -it -v codeflower-agents:/opt/codeflower/agent-store \
  --entrypoint bash ghcr.io/lutrarutra/codeflower-sandbox:0.13 -c 'codex --version'
```

`codeflower-agents list` shows each agent's pinned version and whether it is installed, and
`codeflower-agents install all` installs every one. The folder may be shared by images of different
releases: each version has its own folder (`<id>/<version>-linux-<arch>`). With the store writable,
the window's Install button runs the installer itself. To bake an agent into an image of your own
instead, run `codeflower-agents install codex` in a `RUN` step of a `FROM` this image.

## Contents

- `Dockerfile`, `entrypoint.sh`: the image and its start script, which prepares the project's
  environment and starts the bridge
- `package.json`: the agents' adapters and launchers, pinned exactly; the agents themselves are links into the
  agent store
- `agents/dsh/`: dsh's own `package.json` and lockfile, which the image carries and `codeflower-agents` installs
  package by package, each checked against its integrity
- `licenses/`: the licenses of what the image includes without them (the Single-cell best practices
  book in `skills/`); the agents outside it come with their own
- `bin/codeflower-agents`: the agents' installer (`list`, `install ID...|all`), which the app, the
  bridge's Install button and plain Docker users run; it reads `/opt/codeflower/agents.json`
- `bin/`: commands for the agent: `codeflower-show`, `codeflower-pty`, `codeflower-env-export`, `codeflower-env-restore` and `codeflower-export-check`
  (the environment's recipe, installing it again, and the workspace checked and `EXPORT.md` written for
  `codeflower projects export`/`import`),
  `codeflower-network`, `codeflower-doctor` (the worker's resources, whether the app submits batch jobs for it and, when isolated, its
  allowlist), `codeflower-job` (batch jobs the app submits, each run in a sandbox like this one), `codeflower-watch` (waits for a condition without holding the agent's turn: a command the worker runs every so often, which tells the chat when it holds), `codeflower-inventory` (describes the mounted data: formats, shapes, columns),
  `codeflower-repro` (reproducible pipeline archives) and `snakemake` (run with the project's Python)
- `job.sh`: the entrypoint `codeflower job-run` starts instead of `entrypoint.sh` for a batch job:
  the job's command with the project's environment, without agent or bridge
- `reproduce.sh` and `lib/`: the entrypoint `codeflower reproduce` starts instead of `entrypoint.sh`:
  it restores a pipeline archive's environment, runs it without network and compares the results,
  with no agent or bridge; `lib/env-setup.sh` is the environment setup both share
- `python/snakemake.txt`: Snakemake's hash-pinned requirements (its own venv in the image)
- `templates/`: the agent instructions copied into a new workspace, and those of `codeflower task`
  (`TASK.md`, `task/continue.md`, `task/wrap-up.md`)
- `dsh-plugins/acp-ws/`: the bridge: ACP over WebSocket, session recording, sign-in relay
- `dsh-plugins/acp-ws/src/agents/<id>/`: one folder per agent: `agent.json` (name, launch script,
  home, credential variables, provider hosts) and an optional `index.js` (login checks, where a key
  goes). To add an agent, add its folder and its adapter to `package.json`; for one installed outside
  the image, also its recipe in `bin/codeflower-agents`, its version ARG, link and label in the
  `Dockerfile`, and its entry in `agents.json`. Then run `make agents` in the app, which embeds the
  descriptors.
- `scripts/antigravity-pin.mjs` (`make antigravity-pin`): pins the Antigravity CLI release
  `codeflower-agents` downloads, from Google's release manifests, in the Dockerfile's ARGs

## Development

```sh
make sandbox-build          # the image codeflower-sandbox (Docker)
make sandbox-build-linux    # build/codeflower-sandbox-amd64.tar for an x86_64 cluster (Apptainer)
make bridge-install bridge-test
```

To develop it with the other components, clone
[codeflower-workspace](https://github.com/lutrarutra/codeflower-workspace), which has this repo as the
`sandbox/` submodule. Its [architecture document](https://github.com/lutrarutra/codeflower-workspace/blob/main/docs/architecture.md)
describes how the parts fit together and the `CODEFLOWER_*` environment and `/opt/codeflower` paths
the app relies on.
