.PHONY: sandbox-build sandbox-build-linux bridge-install bridge-test antigravity-pin

# STORYTELLER_SRC=../storyteller builds with a local storyteller checkout instead of
# the tag pinned in the Dockerfile (the workspace passes its submodule).
STORYTELLER_SRC ?=
# PAGE_SRC=../ui/dist-web takes the chat page from a local codeflower-ui build
# (npm run build:web) instead of building the tag pinned in the Dockerfile.
PAGE_SRC ?=
# AUDIT_SRC=../audit builds codeflower-audit and its skill from a local checkout.
AUDIT_SRC ?=
# DOCS_SRC=../site takes the user docs from a local codeflower-docs checkout.
DOCS_SRC ?=
BUILD_CONTEXTS := $(if $(STORYTELLER_SRC),--build-context storyteller=$(STORYTELLER_SRC)) \
	$(if $(PAGE_SRC),--build-context page=$(PAGE_SRC)) \
	$(if $(AUDIT_SRC),--build-context audit=$(AUDIT_SRC)) \
	$(if $(DOCS_SRC),--build-context docs=$(DOCS_SRC))

sandbox-build:
	docker build $(BUILD_CONTEXTS) -t codeflower-sandbox .

# The image for an x86_64 cluster, saved for `apptainer build … docker-archive://…`.
sandbox-build-linux:
	mkdir -p build
	docker build --platform linux/amd64 $(BUILD_CONTEXTS) -t codeflower-sandbox:amd64 .
	docker save codeflower-sandbox:amd64 -o build/codeflower-sandbox-amd64.tar

bridge-install:
	npm --prefix dsh-plugins/acp-ws ci

bridge-test:
	npm --prefix dsh-plugins/acp-ws test

# Pins the Antigravity CLI release Google's manifests name now (the newest):
# its version, and each Linux archive's URL and sha512, in the Dockerfile's ARGs.
ANTIGRAVITY_MANIFESTS ?= https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests
antigravity-pin:
	node scripts/antigravity-pin.mjs $(ANTIGRAVITY_MANIFESTS) Dockerfile
