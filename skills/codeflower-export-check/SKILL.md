---
name: codeflower-export-check
description: Get the project ready to move to another computer (a cluster, a laptop, a colleague) with `codeflower projects export`, which the user runs outside the sandbox. Checks the workspace layout and the size of each part and folder, fixes what is in the wrong place, and writes EXPORT.md, the note the next computer's agent reads after import, which says what the project is, how to rerun it, and how to get back each file the export leaves behind. Use when the user wants to export, move, share or hand over the project, asks what an export would take or how big it is, or asks you to tidy the layout for that. You cannot export from here.
---

# Getting a project ready for export

## How export works (outside the sandbox)

The user exports and imports with the `codeflower` app on their own computers. **You cannot run either, and
never try**: there is no `codeflower` command in the sandbox, and you must not make an archive of your own
(tar, zip, copies into `/data/output`) as a substitute. Your part is to make the project travel well, then tell
the user the command.

- `codeflower projects export NAME [FILE]` writes one `.codeflower.tar.gz`. It always takes the **code** part of
  the workspace and the environment's **recipe** (`/codeflower-state/env/exports`, refreshed at export). Flags add
  parts: `--with-results` (`figures/`, `results/`, `reports/`), `--with-data` (`data/`, `logs/`, any file over
  10 MiB, what `.gitignore` names), `--with-inputs` (the input folders), `--with-env` (the installed environment,
  for the same platform and image). `--dry-run` lists what goes where.
- Never exported: sign-ins, keys, chats, the sandbox image, the agents, caches (`__pycache__`, `.snakemake`, …)
  and what `.codeflowerignore` (gitignore syntax, at the workspace's top) names. Settings that are this
  computer's (folders' paths, binds, ports) stay behind too; folder names go.
- The archive lists what it leaves out, why, and how to get each back, read from the table in your
  `EXPORT.md`.
- `codeflower projects import FILE [NEW]` makes a new project, rebuilds the environment from its recipe, and
  writes `IMPORTED.md` into the workspace: what came along, what is left to do, and every missing file with its
  how. The next agent reads `IMPORTED.md`, then `EXPORT.md`.

So a project travels well when its code reruns from its inputs, its large data is in `data/` and can be made
or downloaded again, and `EXPORT.md` says how.

## Steps

1. **Look.** Run `codeflower-export-check`. It sorts the workspace as the export does and prints each part's
   and folder's files and size, the inputs' and environment's sizes, what a default export leaves behind, and
   what to fix. `--json` gives the same as data; `--size-limit` follows the export's flag.
2. **Fix the layout** (AGENTS.md's: `scripts/` code and configs, `data/` large data, `figures/`, `results/`
   small tables, `reports/`, `logs/`):
   - `code-too-big` comes first: only the top's `data/`, `results/`, `figures/`, `reports/` and `logs/` decide a
     part by name, so in a workspace older than that layout nearly everything is code. Don't move the user's
     folders for it: from the biggest folders the check lists, write what never goes (old experiments, scratch,
     copies) into `.codeflowerignore` and the data into `.gitignore` (it then goes only with `--with-data`), then
     check again. Until then the check reads only part of the code, so it does not list data without a source.
   - `nested-data`: a `data/` or `results/` below the top (`eval/data/`) goes as code. Add it to `.gitignore`
     if it is data or results, to `.codeflowerignore` if it never should go, or leave it if it is code (a
     package's own `data/`).
   - `large`, `data-in-code`: move the file to `data/`, and change the code that writes and reads it.
   - `table-in-code`, `figure-in-code`, `script-at-top`: move it where it belongs, and fix the paths that name
     it.
   - `host-path`: a path of one computer (`/Users/…`, `/home/…`): use paths relative to the workspace, or
     `/data/input/NAME`.
   - `not-mounted`: the code names a folder that is not mounted here: fix the path, or say in `EXPORT.md`
     what the folder is.
   - `links`: symbolic links never go along: copy what they point to, or say where it is.
   - `no-source`: a file in `data/` that no script names: add the step that downloads or makes it (with its
     URL or accession), or give it its own row in `EXPORT.md`'s table.
   - `recipe`: run `codeflower-env-export`. Write in `EXPORT.md` what a recipe cannot hold: system tools,
     downloaded models or references, environment variables the code needs (their names, never their values).

   Move what you made. Ask before moving the user's own files, and before deleting anything. After moving,
   rerun the steps you touched and check that they still work.
3. **Write `EXPORT.md`.** `codeflower-export-check --write` makes it from a template if it is missing, and
   (re)writes its table of what stays behind, keeping what you wrote in it. Then:
   - Fill in its sections: what the project is, the inputs (what each holds, its size, where to get it), the
     steps to rerun in order with their commands and about how long each takes, and the results that show a
     rerun worked (a few values, with their file).
   - Fill in the **How to get it** cell of every row. A cell the command guessed starts with `?`: check it, then
     drop the `?`. A how is something the next agent can act on: "run `scripts/01_clean.py` (2 min)",
     "download GSE123456 with `scripts/00_download.py`", "ask the user: the clinic's export, not public".
   - When files in one left-out folder come from different places, add a row for each inside the table
     (`data/raw/`, `data/clean.parquet`): the import lists them under the folder.
   - Keep the table between its two marker lines. The first cell is the path in backticks, the last the how; write
     `\|` for a bar in a cell. Rows outside the markers are yours and not read.
4. **Check again** until `codeflower-export-check` has nothing to fix, or only what you tell the user about.
5. **Tell the user** what a default export takes and what each flag adds, with sizes; which parts you advise
   (results are often small and worth taking; data that reruns in minutes is not), and the command to run on
   their computer, for example `codeflower projects export "$CODEFLOWER_PROJECT_ARG" --with-results` with the
   variable's value written out: it is what their `codeflower` commands call this project (its name, or its
   folder when it is outside their projects folder). The check prints that command. Then `codeflower projects
   import FILE` on the other one. Name what the other computer needs: the
   input folders, and `codeflower pull` first where compute nodes have no internet.

Keep `EXPORT.md` current when the steps, the inputs or the results change: it goes with every export. After an
import, the new project's agent follows `IMPORTED.md`, then keeps `EXPORT.md` for the next move.
