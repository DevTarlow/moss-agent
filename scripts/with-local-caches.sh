#!/usr/bin/env bash
#
# Run a command with every tool cache pointed inside the repository.
#
# This exists because the environment this project is developed in only permits
# writes under the workspace, and several tools insist on writing to `$HOME`
# regardless of what the project asks for:
#
#   - pnpm's package store and npm's cache  -> set in `pnpm-workspace.yaml`
#   - Vite's dependency pre-bundle          -> `node_modules/.vite`, already in
#                                              the repository, so nothing to do
#   - cargo's registry and git checkouts    -> `$CARGO_HOME`, which defaults to
#                                              `~/.cargo` and is not covered here
#   - anything that reaches for `$XDG_*`    -> the variables below
#
# The app's own data directory is one of the last: the Tauri backend asks the
# platform for it, so a run under this script keeps its conversations inside the
# repository instead of in `~/.local/share`. That is the behaviour this wrapper
# was written for, and `MOSS_USER_DATA_DIR` overrides it when a run wants a
# throwaway folder somewhere else.
#
#   ./scripts/with-local-caches.sh pnpm install
#   ./scripts/with-local-caches.sh pnpm --filter @moss/desktop build
#
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

export XDG_CACHE_HOME="$repo_root/.xdg-cache"
export XDG_DATA_HOME="$repo_root/.xdg-data"
export XDG_CONFIG_HOME="$repo_root/.xdg-config"
export XDG_STATE_HOME="$repo_root/.xdg-state"
export PNPM_HOME="$repo_root/.pnpm-home"
export npm_config_cache="$repo_root/.npmcache"

# Cargo has no XDG story: `CARGO_HOME` is the only switch, and the build's own
# `target/` tree is already inside the repository. Pointing the registry here is
# opt-in because a fresh `CARGO_HOME` downloads the whole dependency graph again
# — say `MOSS_LOCAL_CARGO_HOME=1` when the environment needs it.
if [ "${MOSS_LOCAL_CARGO_HOME:-0}" = "1" ]; then
  export CARGO_HOME="$repo_root/.cargo-home"
  mkdir -p "$CARGO_HOME"
fi

mkdir -p "$XDG_CACHE_HOME" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" \
  "$XDG_STATE_HOME" "$PNPM_HOME" "$npm_config_cache"

exec "$@"
