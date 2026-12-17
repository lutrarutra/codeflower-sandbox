# syntax=docker/dockerfile:1

# The agents are not in the image: the image pins their versions
# (the labels and /opt/codeflower/agents.json below) and codeflower-agents
# installs them into the agent store, /opt/codeflower/agent-store, which the
# app mounts from its agents folder (read-only in sandboxes; plain Docker uses
# a volume). The image's paths to each agent are links into the store, so an
# agent installed while a sandbox runs is there at once.
# Claude Code: the Claude Agent SDK version the Claude ACP adapter pins in
# package-lock.json (the build checks that), and its CLI.
ARG CLAUDE_AGENT_SDK_VERSION=0.3.341
# DeepSeek Harness: the version agents/dsh/package-lock.json pins; that
# lockfile is in the image, and codeflower-agents installs its packages.
ARG DSH_VERSION=0.2.2-rc.5
# Pi: the version agents/pi/package-lock.json pins, with the npm its
# `pi install` runs; installed like dsh's. Its ACP adapter, pi-acp, is in
# package.json.
ARG PI_VERSION=1.10.0
# Codex, OpenCode and GitHub Copilot CLI: the versions package-lock.json pins
# (the build checks those too; npm installs them for the build only).
ARG CODEX_VERSION=0.177.4
ARG OPENCODE_VERSION=1.19.6
ARG COPILOT_VERSION=1.0.127
# codeflower-audit, for paper audits (the audit stage below).
ARG CODEFLOWER_AUDIT_VERSION=v0.5.0
# Antigravity CLI: the release codeflower-agents downloads and checks against
# the hash. `make antigravity-pin` sets these from Google's release manifests.
ARG ANTIGRAVITY_VERSION=1.5.31
ARG ANTIGRAVITY_URL_AMD64=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.31-6688508300099584/linux-x64/cli_linux_x64.tar.gz
ARG ANTIGRAVITY_SHA512_AMD64=b9ac5518d117a83a2e785a9d8e82f923a3b90fc2babf412fce90d374d82627a1b40e3b54896420e70b2cb2ecbdd92ba83f14b1400ca543d377da1ade3437bb9b
ARG ANTIGRAVITY_URL_ARM64=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.31-6688508300099584/linux-arm/cli_linux_arm64.tar.gz
ARG ANTIGRAVITY_SHA512_ARM64=1d9356f01104f43ad851009ad0afd28edf909fe8e3d217469714841a44e38f788617468fa46990b95a53d3e56b7fe3602b76dc8781364215ddd6d498cd1527b9

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS dsh-runtime
ARG DSH_VERSION
ARG CLAUDE_AGENT_SDK_VERSION
ARG CODEX_VERSION
ARG OPENCODE_VERSION
ARG COPILOT_VERSION
ARG PI_VERSION

# Harness runtimes: the Claude Code and Codex ACP adapters and Codex's
# launcher. Exact versions are pinned in package.json; dsh's in its own.
WORKDIR /opt/codeflower/runtime
COPY package.json package-lock.json ./
COPY agents/dsh/package-lock.json /tmp/dsh-lock.json
COPY agents/pi/package-lock.json /tmp/pi-lock.json
RUN pinned() { \
      locked=$(node -p "require('${4:-./package-lock.json}').packages['node_modules/$1'].version"); \
      if [ "$locked" != "$2" ]; then echo "package-lock.json has $1 $locked: set $3 to it" >&2; exit 1; fi; \
    } \
    && pinned @deepseek-ai/dsh "$DSH_VERSION" DSH_VERSION /tmp/dsh-lock.json \
    && pinned @earendil-works/pi-coding-agent "$PI_VERSION" PI_VERSION /tmp/pi-lock.json \
    && pinned @anthropic-ai/claude-agent-sdk "$CLAUDE_AGENT_SDK_VERSION" CLAUDE_AGENT_SDK_VERSION \
    && pinned @openai/codex "$CODEX_VERSION" CODEX_VERSION \
    && pinned opencode-linux-arm64 "$OPENCODE_VERSION" OPENCODE_VERSION \
    && pinned opencode-linux-x64-baseline "$OPENCODE_VERSION" OPENCODE_VERSION \
    && pinned @github/copilot-linux-arm64 "$COPILOT_VERSION" COPILOT_VERSION \
    && pinned @github/copilot-linux-x64 "$COPILOT_VERSION" COPILOT_VERSION
# Then the agents go: each one's package becomes a link to its folder in the
# agent store (S/ID/VERSION-PLATFORM, as codeflower-agents installs it), which
# resolves once it is installed: dsh (its packages in the folder's
# node_modules, where Node finds its imports; .bin/dsh), the Claude Agent SDK
# (its CLI is CLAUDE_CODE_EXECUTABLE), Codex's native build (its launcher
# @openai/codex stays), OpenCode's (the x86_64 build without AVX2, as cluster
# nodes vary) and GitHub Copilot CLI's, linked as .bin/opencode and
# .bin/copilot, and Copilot's unpacked copy of itself, where
# COPILOT_PKG_CACHE_HOME below points. Source maps and type declarations go too.
RUN npm ci --omit=dev --no-audit --no-fund \
    && S=/opt/codeflower/agent-store \
    && P=linux-$(dpkg --print-architecture) \
    && N=linux-$(node -p process.arch) \
    && OPENCODE=opencode-$N && if [ "$N" = linux-x64 ]; then OPENCODE=opencode-linux-x64-baseline; fi \
    && cd node_modules \
    && mkdir -p @deepseek-ai \
    && ln -s "$S/dsh/$DSH_VERSION-$P/node_modules/@deepseek-ai/dsh" @deepseek-ai/dsh \
    && ln -sf ../@deepseek-ai/dsh/lib/bin.js .bin/dsh \
    && mkdir -p @earendil-works \
    && ln -s "$S/pi/$PI_VERSION-$P/node_modules/@earendil-works/pi-coding-agent" @earendil-works/pi-coding-agent \
    && ln -s "$S/pi/$PI_VERSION-$P/node_modules/npm" /opt/codeflower/runtime/pi-npm \
    && rm -rf @anthropic-ai/claude-agent-sdk @anthropic-ai/claude-agent-sdk-* @openai/codex-linux-* opencode-linux-* @github/copilot-linux-* \
    && ln -s "$S/claude/$CLAUDE_AGENT_SDK_VERSION-$P/sdk" @anthropic-ai/claude-agent-sdk \
    && ln -s "$S/codex/$CODEX_VERSION-$P/package" "@openai/codex-$N" \
    && ln -s "$S/opencode/$OPENCODE_VERSION-$P/package" "$OPENCODE" \
    && ln -sf "../$OPENCODE/bin/opencode" .bin/opencode \
    && mkdir -p @github \
    && ln -s "$S/copilot/$COPILOT_VERSION-$P/package" "@github/copilot-$N" \
    && ln -sf "../@github/copilot-$N/copilot" .bin/copilot \
    && ln -s "$S/copilot/$COPILOT_VERSION-$P/cache" /opt/codeflower/runtime/copilot-cache \
    && find . \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete

WORKDIR /opt/codeflower/acp-ws
COPY dsh-plugins/acp-ws/package.json dsh-plugins/acp-ws/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY dsh-plugins/acp-ws/src ./src

# storyteller, the report library the agent uses (and may change: the entrypoint
# installs a copy in the project, editable). Pinned by tag; a development build
# uses the workspace checkout instead: --build-context storyteller=../storyteller.
FROM scratch AS storyteller
ADD --keep-git-dir=false https://github.com/lutrarutra/storyteller.git#v0.9.1 /

# codeflower-audit, for paper audits: the command that checks, scores, seals and
# verifies them (the same module the app's `codeflower audit` requires), the
# agent's gathering commands and the codeflower-audit skill. Pinned by tag; a
# development build uses the workspace checkout instead: --build-context audit=../audit.
FROM scratch AS audit
ARG CODEFLOWER_AUDIT_VERSION
ADD --keep-git-dir=false https://github.com/lutrarutra/codeflower-audit.git#${CODEFLOWER_AUDIT_VERSION} /

FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS audit-build
ARG CODEFLOWER_AUDIT_VERSION
WORKDIR /audit
COPY --from=audit / ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-X main.version=${CODEFLOWER_AUDIT_VERSION}" -o /codeflower-audit ./cmd/codeflower-audit

# The chat page the worker serves with `codeflower sandbox --server`:
# codeflower-ui's web build, pinned by tag. A development build uses the
# workspace's build instead: --build-context page=../ui/dist-web.
FROM scratch AS ui-source
ADD --keep-git-dir=false https://github.com/lutrarutra/codeflower-ui.git#v0.54.0 /

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS page-build
WORKDIR /ui
COPY --from=ui-source / ./
RUN npm ci --no-audit --no-fund && npm run build:web

FROM scratch AS page
COPY --from=page-build /ui/dist-web /

# The user docs (docs.codeflower.app, codeflower-docs), which the agent searches to
# answer questions about code flower itself (the codeflower-help skill). The site
# has no tags: pinned by commit. A development build uses the workspace checkout
# instead: --build-context docs=../site.
FROM scratch AS docs
ADD --keep-git-dir=false https://github.com/lutrarutra/codeflower-docs.git#121536bad0739e109d83bea4dfb5c51a48a8abef /

FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2
ARG DSH_VERSION
ARG CLAUDE_AGENT_SDK_VERSION
ARG CODEX_VERSION
ARG OPENCODE_VERSION
ARG COPILOT_VERSION
ARG PI_VERSION
ARG ANTIGRAVITY_VERSION
ARG ANTIGRAVITY_URL_AMD64
ARG ANTIGRAVITY_SHA512_AMD64
ARG ANTIGRAVITY_URL_ARM64
ARG ANTIGRAVITY_SHA512_ARM64
# Miniforge: conda and mamba on conda-forge, with Python 3.14 in the base environment.
ARG MINIFORGE_VERSION=26.9.4-1
ARG MINIFORGE_SHA256_X86_64=571b410272cc434f28bc6c5c49ca8ffd4a4d1bcba9f57f1b6baccdb46446cfcc
ARG MINIFORGE_SHA256_AARCH64=1f4e2f1898c054dd35133f778b92794116c28af330e5d5936d56d5f765401db4

# The agents the image runs from the agent store, at these versions: the app
# mounts its agents folder there (codeflower.agent-store) and installs these
# versions with codeflower-agents. Older images named Claude Code's and
# Antigravity's under codeflower.claude-agent-sdk and codeflower.antigravity-cli,
# which the app bound in one by one; this one has neither, so an older app
# binds nothing onto the links.
LABEL codeflower.agent-store=1 \
      codeflower.agent.dsh=$DSH_VERSION \
      codeflower.agent.claude=$CLAUDE_AGENT_SDK_VERSION \
      codeflower.agent.codex=$CODEX_VERSION \
      codeflower.agent.opencode=$OPENCODE_VERSION \
      codeflower.agent.copilot=$COPILOT_VERSION \
      codeflower.agent.antigravity=$ANTIGRAVITY_VERSION \
      codeflower.agent.pi=$PI_VERSION
# The image runs batch jobs (job.sh) and has codeflower-job, which the app checks before it offers jobs.
LABEL codeflower.jobs=1
# The bridge takes CODEFLOWER_KEY_PROXY: the app keeps the agents' API keys and adds them to their requests.
LABEL codeflower.key-proxy=1

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    RENV_CONFIG_PAK_ENABLED=TRUE \
    AGY_CLI_DISABLE_AUTO_UPDATE=true \
    COPILOT_AUTO_UPDATE=false \
    COPILOT_PKG_CACHE_HOME=/opt/codeflower/runtime/copilot-cache \
    PATH="/opt/codeflower/bin:/opt/conda/bin:/opt/codeflower/runtime/node_modules/.bin:$PATH"

WORKDIR /opt/codeflower

# The system layer first: it changes least, so new releases mostly reuse it.
# libglib2.0-0, libsm6, libxext6 and libxrender1 are for pip wheels that expect
# them (e.g. opencv-python). The command-line tools after them are ones agents
# and the user's shells expect and cannot install without root (about 45 MB);
# ping, dig and nc show why a host is out of reach under network isolation.
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    bzip2 \
    ca-certificates \
    curl \
    fonts-dejavu-core \
    fonts-liberation2 \
    git \
    libglib2.0-0 \
    librsvg2-bin \
    libsm6 \
    libxext6 \
    libxrender1 \
    openssh-client \
    procps \
    ripgrep \
    bc \
    dnsutils \
    file \
    htop \
    iputils-ping \
    jq \
    less \
    lsof \
    nano \
    ncdu \
    netcat-openbsd \
    parallel \
    pigz \
    rsync \
    sqlite3 \
    strace \
    time \
    tmux \
    tree \
    vim-tiny \
    wget \
    xxd \
    && rm -rf /var/lib/apt/lists/* \
    && arch=$(uname -m) \
    && case "$arch" in \
         x86_64) sum=$MINIFORGE_SHA256_X86_64 ;; \
         aarch64) sum=$MINIFORGE_SHA256_AARCH64 ;; \
         *) echo "No Miniforge checksum for $arch" >&2; exit 1 ;; \
       esac \
    && curl -fsSL -o /tmp/miniforge.sh \
         "https://github.com/conda-forge/miniforge/releases/download/$MINIFORGE_VERSION/Miniforge3-$MINIFORGE_VERSION-Linux-$arch.sh" \
    && echo "$sum  /tmp/miniforge.sh" | sha256sum -c - \
    && bash /tmp/miniforge.sh -b -p /opt/conda \
    && rm /tmp/miniforge.sh /opt/conda/micromamba \
    && /opt/conda/bin/python -c 'import sys; assert sys.version_info[:2] == (3, 14), sys.version' \
    && /opt/conda/bin/conda clean --all --force-pkgs-dirs --yes \
    && ln -s /opt/conda/etc/profile.d/conda.sh /etc/profile.d/conda.sh \
    && ln -s /usr/bin/vim.tiny /usr/local/bin/vim

# R from Debian, with the headers the most common source builds need (CRAN
# packages without a binary, Bioconductor, GitHub). The image's R packages go to
# the site library, from a dated Package Manager snapshot; the agent's go to the
# project's (R_LIBS_USER). ggplot2 and the devices for publication figures,
# pak for installs from CRAN, GitHub and Bioconductor, renv for pinned project
# environments, BiocManager for Bioconductor's own installer. The libraries
# after r-recommended are ones common packages link, which the agent cannot
# install without root even for Package Manager's binaries: HDF5 (hdf5r, for
# Seurat and .h5 files), GLPK (igraph), GSL, cairo (Cairo), udunits (units),
# SQLite and PostgreSQL clients.
ARG R_PACKAGES_DATE=2026-11-02
RUN apt-get update && apt-get install -y --no-install-recommends \
    cmake \
    libcurl4-openssl-dev \
    libfontconfig1-dev \
    libfreetype-dev \
    libfribidi-dev \
    libgit2-dev \
    libharfbuzz-dev \
    libjpeg-dev \
    libpng-dev \
    libssl-dev \
    libtiff-dev \
    libwebp-dev \
    libxml2-dev \
    r-base-core \
    r-base-dev \
    r-recommended \
    libcairo2-dev \
    libglpk-dev \
    libgsl-dev \
    libhdf5-dev \
    libpq-dev \
    libsqlite3-dev \
    libudunits2-dev \
    zlib1g-dev \
    && rm -rf /var/lib/apt/lists/* \
    && Rscript -e 'pkgs <- c("ggplot2", "ragg", "svglite", "patchwork", "pak", "renv", "BiocManager", "remotes")' \
         -e 'options(HTTPUserAgent = sprintf("R/%s R (%s)", getRversion(), paste(getRversion(), R.version$platform, R.version$arch, R.version$os)))' \
         -e 'install.packages(pkgs, lib = "/usr/local/lib/R/site-library", Ncpus = parallel::detectCores(),' \
         -e '  repos = c(CRAN = "https://packagemanager.posit.co/cran/__linux__/trixie/'"$R_PACKAGES_DATE"'"))' \
         -e 'for (p in pkgs) library(p, character.only = TRUE)' \
    && rm -rf /tmp/Rtmp*
COPY R/Rprofile.site /etc/R/Rprofile.site

# LibreOffice, headless, draws storyteller's slide decks (pptx to PDF) for their live
# view; Carlito has Calibri's metrics, for decks made from PowerPoint templates.
RUN apt-get update && apt-get install -y --no-install-recommends \
    fonts-crosextra-carlito \
    libreoffice-impress-nogui \
    && rm -rf /var/lib/apt/lists/*

# Each chat's browser (codeflower-browser): Chrome's headless shell and
# playwright-cli come in the browser bundle (browser/bundle.json pins it), which
# the bridge installs into the project on first use; the image has only what
# Chrome needs from the system and cannot be installed without root. Chrome
# links libgbm but renders without a GPU (SwiftShader, WebGL included), so only
# libgbm.so.1 is taken from its package: the package would bring Mesa and LLVM
# (about 190 MB) that Chrome never loads here.
RUN apt-get update && apt-get install -y --no-install-recommends \
    libasound2t64 \
    libatk-bridge2.0-0t64 \
    libatk1.0-0t64 \
    libatspi2.0-0t64 \
    libdrm2 \
    libwayland-server0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    && cd /tmp && apt-get download libgbm1 \
    && dpkg-deb -x libgbm1_*.deb gbm \
    && cp -a gbm/usr/lib/*/libgbm.so.1* /usr/local/lib/ \
    && ldconfig \
    && rm -rf gbm libgbm1_*.deb /var/lib/apt/lists/*

COPY --from=ghcr.io/astral-sh/uv:0.13.6@sha256:af22a52f5eafef3d78e551599d405c02df61919d18028f0cea8eda93bc9986d0 /uv /uvx /usr/local/bin/

# Snakemake runs reproducible pipelines (codeflower-repro). It has a venv of its own, so its
# dependencies do not change the conda base that project venvs see; bin/snakemake runs it with the
# project's Python, so a pipeline's Python steps see the project's packages.
COPY python/snakemake.txt /tmp/snakemake.txt
RUN uv venv --quiet --python /opt/conda/bin/python /opt/codeflower/snakemake \
    && uv pip install --quiet --no-cache --require-hashes --python /opt/codeflower/snakemake/bin/python -r /tmp/snakemake.txt \
    && rm /tmp/snakemake.txt \
    && /opt/codeflower/snakemake/bin/snakemake --version
COPY --from=dsh-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=dsh-runtime /opt/codeflower/runtime /opt/codeflower/runtime
COPY --from=dsh-runtime /opt/codeflower/acp-ws /opt/codeflower/acp-ws

# storyteller's dependencies and build backend live in the base environment, which
# project venvs see, so the entrypoint can install the editable copy offline.
COPY --from=storyteller / /opt/codeflower/src/storyteller
COPY --from=page / /opt/codeflower/page
# python-pptx (with lxml, XlsxWriter, typing-extensions) and pypdfium2 are for its decks.
# playwright (with greenlet, pyee) is for `storyteller pdf`, which an audit runs to seal its report as a
# PDF; it drives the browser codeflower-browser installs (CODEFLOWER_BROWSER_BIN) and downloads none.
RUN pip install --no-cache-dir pillow==13.0.0 markdown-it-py==4.2.0 mdurl==0.1.2 hatchling==1.33.0 editables==0.6 pygments==2.21.0 \
        python-pptx==1.0.2 lxml==6.1.3 XlsxWriter==3.3.1 typing-extensions==4.16.0 pypdfium2==5.14.0 \
        playwright==1.64.1 greenlet==3.5.6 pyee==14.0.0 \
    && python -c "import sys; sys.path.insert(0, '/opt/codeflower/src/storyteller/src'); import storyteller, storyteller.deck, storyteller.pdf, playwright.sync_api"

COPY entrypoint.sh reproduce.sh job.sh /opt/codeflower/
COPY lib /opt/codeflower/lib
COPY profile.d/codeflower.sh /etc/profile.d/codeflower.sh
COPY bin /opt/codeflower/bin
COPY --from=audit-build /codeflower-audit /opt/codeflower/bin/codeflower-audit
COPY --from=audit --chmod=755 /gather/codeflower-audit-gather /opt/codeflower/bin/codeflower-audit-gather
COPY templates /opt/codeflower/templates
COPY skills /opt/codeflower/skills
COPY --from=audit /skill /opt/codeflower/skills/codeflower-audit
# The docs' pages as Markdown, without the release notes, and the data the reference
# pages are drawn from (config.yaml's schema, agents, presets, the versions described).
COPY --from=docs --exclude=releases /src/content/docs /opt/codeflower/docs
COPY --from=docs /src/data /opt/codeflower/docs/data
COPY --from=docs /public/schema/config.json /opt/codeflower/docs/data/config.schema.json
COPY browser/bundle.json /opt/codeflower/browser/bundle.json
# Licenses of what the image includes without them.
COPY licenses /opt/codeflower/licenses
# Reports dsh's token counts to the bridge (agents.js adds it with --patch).
COPY dsh-plugins/usage /opt/codeflower/dsh-usage
# The lockfile of dsh's packages, which codeflower-agents installs.
COPY agents/dsh/package.json agents/dsh/package-lock.json /opt/codeflower/agent-locks/dsh/
# And Pi's, with npm.
COPY agents/pi/package.json agents/pi/package-lock.json /opt/codeflower/agent-locks/pi/

# Bind targets must exist in the image on Apptainer installs without underlay.
# The user's folders are mounted one level below /data/{input,output,code,skills},
# which such installs cannot create: they need underlay (Apptainer's default).
# /data/icons is the user's icon gallery (codeflower-sketch); /repro/* are reproduce.sh's folders;
# /opt/codeflower/agent-store is the agent store. Claude Code is
# /opt/codeflower/agents/claude, its CLI `claude` on the PATH; Antigravity is
# /opt/codeflower/agents/antigravity, `agy` on the PATH (its self-updater is
# off: the copy is read-only and codeflower-agents installs the next): links
# into the store. /opt/codeflower/agents.json pins what codeflower-agents installs.
RUN mkdir -p /codeflower-state /codeflower-net /data/input /data/output /data/code /data/skills /data/icons \
        /repro/pipeline /repro/data /repro/work /repro/out /opt/codeflower/agent-store /opt/codeflower/agents \
    && S=/opt/codeflower/agent-store \
    && P=linux-$(dpkg --print-architecture) \
    && ln -s "$S/claude/$CLAUDE_AGENT_SDK_VERSION-$P" /opt/codeflower/agents/claude \
    && ln -s "$S/antigravity/$ANTIGRAVITY_VERSION-$P" /opt/codeflower/agents/antigravity \
    && ln -s /opt/codeflower/agents/claude/claude /opt/codeflower/bin/claude \
    && ln -s /opt/codeflower/agents/antigravity/antigravity /opt/codeflower/bin/agy \
    && case "$P" in \
         linux-amd64) ANTIGRAVITY_URL=$ANTIGRAVITY_URL_AMD64 ANTIGRAVITY_SHA512=$ANTIGRAVITY_SHA512_AMD64 ;; \
         linux-arm64) ANTIGRAVITY_URL=$ANTIGRAVITY_URL_ARM64 ANTIGRAVITY_SHA512=$ANTIGRAVITY_SHA512_ARM64 ;; \
         *) echo "No agents for $P" >&2; exit 1 ;; \
       esac \
    && P=$P DSH_VERSION=$DSH_VERSION PI_VERSION=$PI_VERSION ANTIGRAVITY_URL=$ANTIGRAVITY_URL ANTIGRAVITY_SHA512=$ANTIGRAVITY_SHA512 node -e ' \
         const e = process.env; \
         const agents = { \
           dsh: { name: "DeepSeek Harness", version: e.DSH_VERSION, lockfile: "agent-locks/dsh/package-lock.json" }, \
           claude: { name: "Claude Code", version: e.CLAUDE_AGENT_SDK_VERSION }, \
           codex: { name: "Codex", version: e.CODEX_VERSION }, \
           opencode: { name: "OpenCode", version: e.OPENCODE_VERSION }, \
           copilot: { name: "Copilot", version: e.COPILOT_VERSION }, \
           antigravity: { name: "Antigravity", version: e.ANTIGRAVITY_VERSION, url: e.ANTIGRAVITY_URL, sha512: e.ANTIGRAVITY_SHA512 }, \
           pi: { name: "Pi", version: e.PI_VERSION, lockfile: "agent-locks/pi/package-lock.json" } \
         }; \
         for (const [id, agent] of Object.entries(agents)) if (!agent.version) throw new Error(`no version for ${id}`); \
         process.stdout.write(JSON.stringify({ platform: e.P, store: "/opt/codeflower/agent-store", agents }, null, 2) + "\n"); \
       ' > /opt/codeflower/agents.json

ENTRYPOINT ["/opt/codeflower/entrypoint.sh"]
