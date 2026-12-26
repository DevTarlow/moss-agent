# Changelog

All notable changes to Moss Agent are documented in this file.

## [0.2.1-beta] - 2026-12-26

First public beta release on the native Tauri v2 / Rust harness.

> **Release scope:** This beta ships **unsigned Linux binaries** (`.AppImage` and `.deb`) only. macOS and Windows users can build from source; see `README.md` for prerequisites and launch notes.

### Experimental Plugins

The following opt-in plugins are labeled **Experimental** in `0.2.1-beta` and remain disabled by default in **Settings → Plugins**:

- `plugin-discord` — native WebSocket Discord bridge
- `plugin-schedules` — in-app interval/cron scheduled tasks
- `plugin-mcp` — stdio and Streamable HTTP MCP bridge

### Added

- Tag-triggered Linux release workflow (`.github/workflows/release.yml`) building `.AppImage` and `.deb` bundles with `SHA256SUMS.txt` and automatic prerelease publishing.
- Community and governance files: `CHANGELOG.md`, `SECURITY.md`, `CONTRIBUTING.md`, GitHub issue templates, and pull request template.
- Bundled SIL Open Font License 1.1 text (`apps/desktop/src/renderer/fonts/OFL.txt`) and updated `NOTICE` for Tauri v2 crates, `@tauri-apps/api`, and bundled variable webfonts.
- Quick-start setup hints for Ollama (`http://127.0.0.1:11434/v1`) and LM Studio (`http://127.0.0.1:1234/v1`) alongside `llama.cpp`.
- Interactive UI, composer, transcript, rail, and dialog regression tests, plus expanded Rust harness and plugin security tests.

### Fixed

#### Security & Reliability (P0)

- Validated `session_id` in Team Room memory IPC commands (`rooms_memory_get`/`set`) and guarded against path traversal inside `engine/team.rs`.
- Wired Stop/abort and turn timeout cancellation into a child token so in-flight model streams, scheduler waits, and tools cancel promptly without leaking driver tasks.
- Filtered workspace-requiring tools and refused workspace-mutating pending gates when a conversation's Space folder is missing or deleted.
- Canonicalized `manifest.main` inside Space-local plugin dirs and capped manifest entry reads in `plugins/loader.rs` to block symlink escapes and unbounded reads.
- Fixed the Command Palette shortcut/event in the rail so opening Command Palette no longer wipes the open conversation.
- Tracked running state per session and guarded `open()` with a request nonce so slow transcript fetches cannot overwrite a newer selection.

#### Harness, Plugins & UI Polish (P1)

- Preserved and replayed `reasoning_content` (and `reasoning_ms`) on tool-calling steps, canonicalized tool call argument JSON for duplicate-call loop detection, and enforced `max_tool_calls` before parallel execution.
- Fixed compaction cut boundaries for multi-call tool batches, used the active endpoint's context window, buffered SSE bytes before UTF-8 decoding, disabled HTTP redirects on authenticated model/MCP requests, and kept `endpoints_upsert` from clobbering keys on duplicate names.
- Guarded `plugin-web` non-2xx JSON search errors as `Blocked` instead of empty results, isolated search snippets, allowed explicitly configured loopback/LAN custom search endpoints, handled fatal Discord gateway close codes, stabilized cron schedule boundaries, improved MCP subprocess cleanup and stderr reporting, and fixed non-unix shell process-tree termination.
- Atomic writes across `settings.json`, checkpoints, bots, and sessions; refused overwriting corrupt `settings.json`; streamed/capped `read_file` on UTF-8 boundaries; added symlink cycle protection in `search_files`; enforced `update_memory` bot-scope isolation.
- Routed external links through the IPC bridge, memoized Markdown rendering, added Undo drift confirmation in the Activity panel, added IME composition guards on Enter submit, improved transcript auto-scroll lock during pending approvals, fixed dialog backdrop dismissal on WebKitGTK, added `Experimental` badges in Settings → Plugins, displayed app version alongside core version, and improved dark-mode contrast and accessibility attributes.

### Changed

- Bumped package, Cargo, and Tauri bundle versions to `0.2.1-beta`.
- Configured `tauri.conf.json` bundle metadata (`copyright`, `license`, `licenseFile`, descriptions, `category: "DeveloperTool"`) and explicit Linux targets `["appimage", "deb"]`.
- Added `pnpm format:check` and `cargo clippy --all-targets` to CI.
- Updated `NOTICE` to remove the stale `zod` entry and document bundled fonts and `@tauri-apps/api`.
