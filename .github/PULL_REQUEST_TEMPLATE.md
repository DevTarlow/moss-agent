## Summary

- What changed and why?

## Invariant check

Does this change affect turn execution, gates/approvals, paths/symlinks, truncation, settings migration, plugins, or the renderer/IPC contract? Check `AGENTS.md` if yes.

- [ ] Changes to turn/tool/plugin behavior live in `apps/desktop/src-tauri/src` with tests beside them.
- [ ] Any renderer imports from `@moss/core` remain type-only (except `@moss/core/panes`).
- [ ] No new unrequested network traffic, secrets, or personal local paths committed.

## Verification

- [ ] `pnpm format:check`
- [ ] `pnpm -r build`
- [ ] `pnpm -r typecheck`
- [ ] `pnpm -r test`
- [ ] `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`
- [ ] `cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets`
- [ ] `node scripts/check-docs.mjs`
- [ ] `pnpm smoke:tauri` (if window, IPC, or startup behavior changed)
