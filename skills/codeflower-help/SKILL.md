---
name: codeflower-help
description: Answer questions about code flower itself from its user docs, which are in the sandbox. Use when the user asks how code flower works or how to do something with it (the app, VS Code, sandboxes, projects, config.yaml, agents and sign-in, network isolation, HPC and batch jobs, remote access, reports, Roots, audits, reproducing, exporting), or what an error or setting of code flower means.
---

# Answering questions about code flower

code flower's user docs (docs.codeflower.app) are in this sandbox at
`/opt/codeflower/docs`, as Markdown, in the version this image was built with.
Answer from them, not from memory: search, read the page, then answer. When the
docs do not say, say so, rather than guess.

## Where to look

| Folder | What |
| --- | --- |
| `start/` | what code flower is, install, quickstarts |
| `guides/` | how to do things: projects and folders, chatting, HPC, network isolation, sign-in, remote access, reports, audits, reproducing, moving a project, … |
| `reference/` | every command (`reference/cli/codeflower-*.md`), `config.yaml`, environment variables, files and folders, ports |
| `security/`, `gardener/`, `troubleshooting.md` | the security model, the GitHub gardener, error messages and their fixes |
| `data/` | what some reference pages are drawn from: `config.schema.json` (every `config.yaml` key with its description), `agents.json`, `presets.json` (allowlist presets), `extension.json` (VS Code settings), `versions.json` (the releases these docs describe) |

```sh
rg -n -i 'allowlist' /opt/codeflower/docs                     # where a topic comes up
rg -n '^(title|description):' /opt/codeflower/docs/guides     # what each guide is about
```

A page's links (`/guides/hpc/#a-complete-config`) are its path in this folder
without the extension: `guides/hpc.mdx`, section "A complete config". Give the
user the page on the site, `https://docs.codeflower.app/guides/hpc/`, so they can
read it themselves.

## Answering

- **Most of it happens on the user's computer, not here.** `codeflower …`
  commands, `~/.codeflower/config.yaml`, the app's window and VS Code are on
  their computer (or the cluster where `codeflower` runs). You cannot run them or
  read that file: tell the user what to run or change, as the docs show it.
- **Versions.** These docs were taken when this image was built
  (`data/versions.json` names the releases they describe); the app on the
  user's computer may be another release (`$CODEFLOWER_APP_VERSION`, and this
  image's `$CODEFLOWER_IMAGE_VERSION`). When a flag or key is not where the docs
  say, suggest `codeflower <command> --help` or `codeflower update`.
- **What you can check here, check.** Questions about this sandbox (its
  allowlist, CPUs and memory, mounted folders, batch jobs) have live answers:
  `codeflower-doctor`, `codeflower-network`, `codeflower-path`.
