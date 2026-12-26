#!/usr/bin/env bash
# Boot the real Tauri binary under a throwaway data folder and drive one scripted turn.
#
# The binary is MOSS_SCRIPTED=1 with MOSS_SMOKE=1 and exits non-zero if the window does
# not mount, the turn does not answer through the IPC/event bridge, or a reload does not
# restore the transcript. When there is no display it wraps itself in xvfb-run, so CI can
# call this script directly after installing xvfb.
set -euo pipefail

binary="${1:-apps/desktop/src-tauri/target/debug/moss-agent}"
if [[ ! -x "$binary" ]]; then
  echo "tauri-smoke: binary not found or not executable: $binary" >&2
  exit 2
fi

data_dir="$(mktemp -d "${TMPDIR:-/tmp}/moss-smoke.XXXXXX")"
log_file="$(mktemp "${TMPDIR:-/tmp}/moss-smoke.XXXXXX.log")"
cleanup() {
  rm -rf "$data_dir" "$log_file"
}
trap cleanup EXIT

runner=()
if [[ -z "${DISPLAY:-}" ]] && command -v xvfb-run >/dev/null 2>&1; then
  runner=(xvfb-run -a)
fi

set +e
if command -v timeout >/dev/null 2>&1; then
  "${runner[@]}" timeout "${MOSS_SMOKE_TIMEOUT:-120}" \
    env MOSS_SCRIPTED=1 MOSS_SMOKE=1 MOSS_USER_DATA_DIR="$data_dir" "$binary" 2>&1 | tee "$log_file"
  status=${PIPESTATUS[0]}
else
  "${runner[@]}" \
    env MOSS_SCRIPTED=1 MOSS_SMOKE=1 MOSS_USER_DATA_DIR="$data_dir" "$binary" 2>&1 | tee "$log_file"
  status=${PIPESTATUS[0]}
fi
set -e

# xvfb-run's own cleanup can return non-zero after the X server has already exited
# (seen on a machine with a broken EGL driver), so the app's sentinel line decides a
# pass. A run that never reached that line still fails with the process status.
if grep -q '^MOSS_SMOKE_OK:' "$log_file"; then
  exit 0
fi
if [[ "$status" -ne 0 ]]; then
  if grep -q 'React mount and app info' "$log_file"; then
    echo "tauri-smoke: hint: timed out waiting for React mount. Verify the binary was built with embedded frontend assets via 'pnpm --filter @moss/desktop tauri build --debug --no-bundle' (or '--no-bundle' for release), not plain 'cargo build'." >&2
  fi
  exit "$status"
fi
echo "tauri-smoke: process exited 0 without printing MOSS_SMOKE_OK" >&2
exit 1
