#!/bin/sh
# Pi as code flower starts it, for chats (pi's ACP adapter runs this:
# PI_ACP_PI_COMMAND), the shell's `pi` and the terminal UI: the store's pi
# with code flower's extension, and the model an endpoint of the user's own
# starts on.
here=$(dirname "$0")
if [ -z "$CODEFLOWER_PI_CLI" ] || [ ! -f "$CODEFLOWER_PI_CLI" ]; then
  echo "Pi is not installed in this sandbox: codeflower agents install pi" >&2
  exit 1
fi
# pi's own commands (`pi install`, `pi list`, …) take no extension or
# model: pi reads them only as its first argument.
case $1 in
  install|remove|uninstall|update|list|config|auth|mcp)
    exec "${CODEFLOWER_PI_NODE:-node}" "$CODEFLOWER_PI_CLI" "$@" ;;
esac
# The model of an endpoint of the user's own, for a new chat only: one
# opened again (--session, --continue, --resume) keeps its own.
model=$CODEFLOWER_PI_MODEL
for argument in "$@"; do
  case $argument in --session|--continue|-c|--resume|-r|--version) model= ;; esac
done
set -- -e "$here/codeflower-extension.js" "$@"
if [ -n "$model" ]; then set -- --model "$model" "$@"; fi
exec "${CODEFLOWER_PI_NODE:-node}" "$CODEFLOWER_PI_CLI" "$@"
