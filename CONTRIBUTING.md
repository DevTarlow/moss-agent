# Contributing to Moss Agent

Thanks for helping improve Moss Agent! Before making non-trivial changes, read `AGENTS.md` — it documents the repository architecture and the invariants that keep the harness safe and reliable.

## Development Setup

### Prerequisites

- **Node.js** `20.19` or newer
- **pnpm** `11`
- **Rust** toolchain (`rustc` and `cargo` via `rustup`)
- **Tauri v2 system dependencies** for your OS (see `README.md` for Linux, macOS, and Windows lists)

### Running Locally

```bash
pnpm install
pnpm tauri:dev
```

Development launches against a separate `Moss Agent Dev` user-data directory so your regular conversations remain untouched. You can isolate any run with `MOSS_USER_DATA_DIR=/path/to/dir`.

To test turn flows without running a local model server, set `MOSS_SCRIPTED=1`:

```bash
MOSS_SCRIPTED=1 pnpm tauri:dev
```

## Key Invariants

- **The Rust harness is the only runtime.** Any change to turn execution, tool behavior, safety gates, or plugins belongs in `apps/desktop/src-tauri/src` with tests beside it. `packages/core` holds shared protocol types and `panes.ts` only.
- **Keep renderer imports narrow.** Inside `apps/desktop/src/renderer`, import `@moss/core` for types only (except `@moss/core/panes`), and route all backend calls through `apps/desktop/src/renderer/tauri.ts`.
- **Gate in code, not in prompts.** Tool absence, path/symlink confinement, approval gates, and loop-breaking limits must be enforced in Rust before execution.
- **Keep diffs focused and honest.** Do not commit API keys, personal local paths, or unrequested background traffic.

## Verification Checklist

Run the checks relevant to your change before opening a pull request:

```bash
pnpm format:check
pnpm -r build
pnpm -r typecheck
pnpm -r test
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets
node scripts/check-docs.mjs
```

If you changed window mounting, IPC commands/events, startup, or transcript persistence, also run the booted-window smoke test:

```bash
pnpm smoke:tauri
```

## Pull Requests

- Use the pull request template (`.github/PULL_REQUEST_TEMPLATE.md`) and summarize what changed and how it was verified.
- Update `README.md`, `AGENTS.md`, or `docs/design-system.md` when behavior, paths, or design tokens change (`node scripts/check-docs.mjs` enforces tracked path references).
- Note any new dependencies or bundled assets in `NOTICE` with their license information.
