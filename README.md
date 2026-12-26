<div align="center">
  <img src="apps/desktop/assets/moss-logo.png" alt="Moss Agent icon" width="128" height="128" />
  <h1>Moss Agent</h1>
  <p>A local-first desktop agent for open-weight models running on your own computer.</p>
</div>

> [!WARNING]
> **Early beta (`v0.2.1-beta`):** Moss Agent is under active development and built in public — expect rough edges and breaking changes between releases. This beta ships **unsigned Linux builds** (`.AppImage` and `.deb`) only; `plugin-mcp`, `plugin-schedules`, and `plugin-discord` are **Experimental**.

I built Moss Agent to keep local agent work focused: one window, one conversation at a time, and explicit access only to the folders (**Spaces**) you pick. It ships no model weights, downloads nothing in the background, and needs no cloud account or API keys. By default it talks to a local OpenAI-compatible server like `llama.cpp` at `http://127.0.0.1:8080/v1`.

## What it does

- Connects to one or more local or authenticated OpenAI-compatible model endpoints (default `http://127.0.0.1:8080/v1`, with optional `env:VAR` or OS-keychain API keys and per-endpoint concurrency limits). Built-in sampling profiles are tuned for `llama.cpp` with **MiniCPM5 15B A2.5B (`Q4_K_M`)** at a 32K context window, and unknown models keep your server's own sampling settings untouched.
- Keeps each conversation tied to the Space (project folder) it started in. File tools stay confined to that folder, reject path traversal and outside symlinks — `search_files` follows a link only where it lands inside the Space, and names the ones it did not look in rather than answering "nothing matches" — and let you browse the folder tree in the right-hand pane. Both side panes are yours to size: drag the line between them, or focus it and use the arrow keys, and each pane stops where it would start eating the conversation. Double-click a line for the default width. The two buttons beside Search hide either pane, and an open one comes back at the width you left it.
- Pauses for approval with a diff or preview before `edit_file`, `delete_file`, or overwriting an existing file. Every file mutation captures a pre-change checkpoint under your data folder so you can **Undo** edits, overwrites, moves, or deletions right from the transcript (with a warning if you edited the file manually afterward).
- Supports read-only **Plan mode** (toggleable in the composer), mid-turn **Steer** follow-ups while a turn is running, and clean recovery if the app closes unexpectedly mid-turn. A plan turn's specialist is read-only too, so a bot asked to hand work to another bot cannot change the file the plan is about.
- Streams replies with fenced code blocks, copy buttons, daily timestamp dividers, and collapsible **Thought** blocks showing how long the model reasoned. Tool calls are one line each with what they returned folded underneath it, and the output opens on a click; the only rows left open are a refusal, a call still running, and a card waiting for you. Every message also carries a copy button for its own text — yours or the model's, Markdown and all — on the same line as its clock time, and the newest message you sent has a circular arrow beside it that runs it again: the same question a second time rather than a re-typed paragraph.
- Draws an answer's **Markdown** rather than its source: headings, bold and italic, bulleted and numbered lists with their nesting, tables with the alignment the answer asked for, block quotes, and inline code — in the bubble, next to the fenced blocks. A link opens in your browser instead of replacing the window, and only `http` and `https` links open at all.
- Draws its own interface instead of the platform's: a dark-first moss-green palette over forest-charcoal surfaces, a light theme that follows your desktop until you pick one in **Settings → Appearance** (Light, Dark or System, remembered across launches), and three bundled variable fonts (Wix Madefor Display for headings, Instrument Sans for the interface, Source Code Pro for paths and code) served from the app itself, so nothing about the way it looks depends on the fonts you have installed or on a network request.
- Create and customize **specialist Bots** (such as _Coder_, _Reviewer_, _Researcher_, or _Writer_) with their own role, instructions, accent color, permission preset (`Read-only`, `Ask before edits`, `Auto-edit inside Space`), optional model endpoint/sampling mode, and white-box private memory editable in the right-hand **Bot** inspector tab.
- Collaborate across multiple bots via first-party **`plugin-team`**: delegate scoped sub-tasks with `delegate_work` (cycle- and depth-guarded with collapsible Handoff Cards), leave quiet teammate notes with `note_bot`, create **Team Rooms** (group chats with `@Bot` autocomplete, Lead bot default, shared room memory, and bounded bot-to-bot handoffs), or let your Main Bot propose new bots and rooms behind approval cards.
- Supports structured `ask_user` clarifying question cards inline in the transcript when a bot needs a decision before continuing.
- Stores cross-conversation memory for user facts (saved automatically for explicit personal statements or via `update_memory`), which you can read and edit anytime in Settings.
- Summarizes long conversations inline before they overflow the context window so you can keep going in the same thread.
- Reads `AGENTS.md` at a Space's root and picks up `.agents/skills/<name>/SKILL.md` files on demand without dropping hidden config files into your folders.
- Supports built-in opt-in plugins (`plugin-shell`, `plugin-web`, `plugin-team`, plus **Experimental** `plugin-mcp`, `plugin-schedules`, and `plugin-discord` in `0.2.1-beta`) with reversible live enable/disable, declarative permission presets (`read-only`, `ask-writes`, `workspace-auto`), and Space-local `moss-plugin.json` manifest discovery and approval tracking.
- Supports keyboard navigation across the conversation rail (arrow keys, `Home`/`End`, `Enter`), `Ctrl`/`Cmd`+`N` for a new chat, `Ctrl`/`Cmd`+`K` to open the command palette, `Ctrl`/`Cmd`+`F` to search conversations, `Ctrl`/`Cmd`+`,` to open Settings, and `Escape` to close dialogs. Each row's ⋯ menu renames it, archives it, deletes it, or copies its session ID to the clipboard.

## Install (`0.2.1-beta`)

> [!NOTE]
> `0.2.1-beta` ships **unsigned Linux binaries** (`.AppImage` and `.deb`) only. macOS and Windows installers are not published for this beta — see **Prerequisites** below to build from source.

Download the Linux bundle and `SHA256SUMS.txt` from the GitHub Releases page into the same folder, then verify the checksum before installing or running:

```bash
sha256sum -c SHA256SUMS.txt
```

- **AppImage (portable):**

  ```bash
  chmod +x Moss*.AppImage
  ./Moss*.AppImage
  ```

- **Debian / Ubuntu (`.deb`):**

  ```bash
  sudo apt install ./moss-agent_*.deb
  ```

  (Alternatively, `sudo dpkg -i moss-agent_*.deb`.)

Because these beta builds are unsigned, if you compile and package on **macOS** or **Windows** yourself:

- **macOS (Gatekeeper):** right-click the app and choose **Open** (or remove the quarantine attribute with `xattr -cr "/Applications/Moss Agent.app"`).
- **Windows (SmartScreen):** click **More info → Run anyway** on the "Windows protected your PC" prompt.

## Prerequisites

- Node.js `20.19` or newer
- pnpm `11`
- Rust toolchain (`rustc` and `cargo` via `rustup`)
- Tauri v2 system prerequisites for your OS:
  - **Linux (Ubuntu/Debian):** `build-essential`, `curl`, `wget`, `file`, `libxdo-dev`, `libssl-dev`, `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`
  - **macOS:** Xcode Command Line Tools (`xcode-select --install`)
  - **Windows:** Microsoft Edge WebView2 Runtime (preinstalled on Windows 11) and Visual Studio C++ Build Tools (Desktop development with C++)
- A local model server with an OpenAI-compatible API (such as `llama-server` from `llama.cpp`, Ollama, or LM Studio)

## Getting started

1. Install dependencies and launch the window:

   ```bash
   pnpm install
   pnpm tauri:dev
   ```

2. Start your local model server:

   If nothing answers at `http://127.0.0.1:8080/v1`, the first screen shows the address it checked, a ready-to-copy `llama-server` command, and a **Test again** button (no app restart needed once your server is up).

   The reference setup runs `llama.cpp` with **MiniCPM5 15B A2.5B (`Q4_K_M`)** at a 32K context window:

   ```bash
   llama-server -m MiniCPM5-15B-A2.5B-Q4_K_M.gguf -a MiniCPM5-15B-A2.5B --port 8080 -ngl 99 -fa on --min-p 0 -c 32768 --jinja
   ```

   A few flags to keep in mind for this model:
   - `--min-p 0` overrides `llama.cpp`'s default (`0.05`), which causes MiniCPM5 to repeat itself.
   - `--jinja` enables tool-call template rendering.
   - `-c 32768` sets a 32K context window (lower this if your VRAM or RAM is tighter).
   - Tool calling with MiniCPM5 needs a `llama.cpp` build that includes the MiniCPM5 XML tool parser.

   **Using Ollama or LM Studio instead:**

   - **Ollama:** start Ollama, pull a tool-capable model, and set your endpoint URL in **Settings → Models** to `http://127.0.0.1:11434/v1` (with the model tag you pulled).
   - **LM Studio:** start the Local Server in LM Studio and set your endpoint URL in **Settings → Models** to `http://127.0.0.1:1234/v1`.

   Unknown models keep your server's own sampling settings untouched.

3. Configure Settings (optional):

   Click the gear icon (or the model badge in the header) to switch the theme (`Light`, `Dark`, `System`), change the server URL, run **Test connection** diagnostics, manage Spaces, switch sampling mode (`Thinking`, `Creative`, `Direct`), adjust turn budgets (`Model steps`, `Tool calls`, `Turn timeout`), or edit stored memory.

## How it works

### Tools and safety

Moss Agent gives the model nine built-in tools by default. Shell execution and external connectors are opt-in plugins in Settings rather than built-in tools:

| Tool            | Purpose                                            | Approval required                        |
| --------------- | -------------------------------------------------- | ---------------------------------------- |
| `read_file`     | Read files (supports line offsets for large files) | No                                       |
| `list_dir`      | List directory contents                            | No                                       |
| `search_files`  | Search text in a file or folder                    | No                                       |
| `write_file`    | Create or overwrite a file                         | When overwriting an existing file        |
| `edit_file`     | Replace a unique snippet in a file                 | Always (shows diff preview)              |
| `move_file`     | Move or rename a file                              | When overwriting an existing destination |
| `delete_file`   | Permanently delete a file                          | Always                                   |
| `current_time`  | Read the current local date and time               | No                                       |
| `update_memory` | Save user preferences and facts across chats       | No                                       |

Large file reads cap automatically based on the server's context window and report the next line number to continue from. Whole-file overwrites (`write_file`) are refused on files larger than one read so nothing gets truncated; `edit_file` handles targeted edits on large files.

A turn that announces work and then stops without doing it — "Let me check that page" with no page fetched — is asked once more with its tools, and reported as a failed turn if it does it twice. A promise is never shown as an answer.

A turn is also stopped before it can spend itself on one dead end. The same call with the same arguments a third time is refused, and so is a fourth call to a tool that has already failed three times in that turn — a reworded question is the same question, and on 2026-12-16 eight reworded searches were one turn's whole budget. The refusal is a result the model reads, so the turn goes on and can still answer. A turn that spends its `Model steps` budget before answering is asked once more, without tools, for what it has: you get the answer it was holding plus a sentence saying what it could not get, instead of a report about step budgets.

### Workspace instructions and skills

If a Space has an `AGENTS.md` at its root, its contents are added to the system prompt (capped at 2,000 characters, with a note pointing to `read_file` for the rest). Any `.agents/skills/<name>/SKILL.md` files in the Space are listed by name and description so the model can read them when needed.

## Development and packaging

```bash
pnpm tauri:dev                                                  # Run the Tauri desktop app in development
pnpm tauri:build                                                # Build the release Tauri binary and bundles
pnpm dev                                                        # Run the Vite frontend dev server only
pnpm build                                                      # Type-check and build the Vite frontend
pnpm typecheck                                                  # Type-check the shared protocol and desktop TypeScript
pnpm test                                                       # Run the renderer's Vitest tests
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml    # Run Rust backend unit tests
pnpm smoke:tauri                                                # Boot the debug app under xvfb and drive a scripted turn + reload
pnpm smoke:packaged                                             # Run the same smoke against the release binary
pnpm check:docs                                                 # Fail when README.md or AGENTS.md names a missing repo path
```

- `pnpm tauri:dev` starts Vite on `http://localhost:5273` and launches the native Tauri window backed by the Rust backend (using a separate `Moss Agent Dev` user-data directory, or `MOSS_USER_DATA_DIR` if set).
- Set `MOSS_SCRIPTED=1` to run deterministic scripted turns through the real Tauri backend without requiring a local model server.
- `pnpm smoke:tauri` and `pnpm smoke:packaged` boot the built app with `MOSS_SMOKE=1` on a throwaway user-data folder and assert React mounts, a scripted turn runs through the bridge, and a reload restores the transcript. In CI, the debug smoke runs on every push and pull request; the packaged release smoke runs on `workflow_dispatch` (and release tag builds produce the Linux bundles).
- `pnpm tauri:build` compiles the production renderer and release Linux bundles (`.AppImage` and `.deb`) under `apps/desktop/src-tauri/target/release/bundle/`.
- **Data directories:** Tauri stores app data (`settings.json`, `memory.md`, conversations, bots, rooms, checkpoints, and plugins) under your OS data directory for `com.moss.agent` (Linux: `~/.local/share/com.moss.agent`, macOS: `~/Library/Application Support/com.moss.agent`, Windows: `%APPDATA%\com.moss.agent`). Set `MOSS_USER_DATA_DIR=/path/to/dir` to override it.
- **Upgrading from the Electron build:** the first launch finds the legacy folder (Linux: `~/.config/Moss Agent`, macOS: `~/Library/Application Support/Moss Agent`, Windows: `%APPDATA%\Moss Agent`; or `Moss Agent Dev` in a source run) and copies your settings, conversations, bots and memory into the new one, showing a dismissible notice naming what it copied (or why it left the folder alone). It never overwrites a file the app already has, and it will not take a settings file written by a newer version. An API key is the one thing that cannot cross, because the old app encrypted it with a key inside its own profile — add it again in Settings.

## Scope and limits

Moss Agent keeps its core small and local-first, while letting you opt into extra capabilities through lightweight plugins:

- **Built-in opt-in plugins** (disabled by default in Settings → Plugins): `plugin-shell` (always-gated `run_command` started in the Space folder; the command runs with your account's access to the host, not confined to the Space), `plugin-web` (SSRF-guarded `web_fetch` that refuses loopback and private IPv4 and IPv6 ranges, including IPv4-mapped, ULA, link-local, NAT64, 6to4 and Teredo forms, pins the vetted DNS answer, re-vets every redirect hop, reads up to 256 KB of a page and strips its scripts and styles before the text is capped to a share of your context window, so a page whose words sit past the markup still arrives, and says when a page is drawn by its own scripts rather than returning a menu; `web_search` returns titles, links and snippets from a public search page, and a configured JSON endpoint such as your own SearXNG replaces where it looks (Settings → Plugins → `plugin-web` has a **Search endpoint** field with `{query}` checked before it saves), because a bot with a fetch and no search guesses addresses and a guess is a 404; a search page that answers with a bot challenge instead of results is reported to the model as a block rather than as "no results", so a blocked search is not retried in different words — measured from one machine on 2026-12-16, DuckDuckGo's HTML endpoint answered every query that way, with either method and either user agent, and the configured endpoint is the way around it), and the three **Experimental (`0.2.1-beta`)** plugins: `plugin-mcp` (stdio & Streamable HTTP MCP bridge), `plugin-schedules` (in-app interval/cron tasks while Moss Agent is open), and `plugin-discord` (native WebSocket Discord bridge with gateway resume/reconnect, OS keychain token storage, and deny-by-default sender pairing).
- **Per-bot plugin access**: enabling a plugin mounts it, while each Bot's `enabledPlugins` chooses which plugins it may use. Settings shows how many bots have each plugin enabled and can enable it for Moss or all bots with confirmation; the Bot inspector keeps the per-bot checkboxes. Space-local `moss-plugin.json` manifests are discovered and quarantine-tracked by absolute path and SHA-256 content digest; standalone JavaScript ESM (`.mjs`) plugins are not executed by the native Rust runtime and report as unsupported (`plugin-mcp` handles external tools).
- **Team collaboration** (`plugin-team`, enabled by default): specialist Bots with layered memory, bounded `delegate_work`, silent `note_bot`, and multi-bot Team Rooms with `@mention` routing.
- **No bundled weights or embedded server**: Moss Agent connects to your local OpenAI-compatible server (or any additional endpoints you add in Settings). The one destination it uses that you did not name is `plugin-web`'s search: with the plugin on and no endpoint configured it reads a public search page, and the query is all it sends.
- Desktop builds target Tauri v2 (verified on Linux/WebKitGTK). Release bundles for `0.2.1-beta` are **Linux-only** (`.AppImage` and `.deb`) and **unsigned** unless configured with your own signing keys.

## Documentation & community

- [CHANGELOG.md](CHANGELOG.md) — release notes and notable changes
- [CONTRIBUTING.md](CONTRIBUTING.md) — local setup, invariants, and pull request checklist
- [SECURITY.md](SECURITY.md) — security model and private vulnerability reporting
- [NOTICE](NOTICE) — third-party software and bundled webfont attributions

## Inspirations

A few open-source projects I drew ideas from while shaping Moss Agent's harness, plugin system, and multi-bot setup:

- [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot): specialist bots, Team Rooms, and bots collaborating through delegation and notes.
- [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness): the Cordis `apply(ctx)` plugin pattern with dependency injection and reversible cleanup.
- [milind-soni/OpenMausBot](https://github.com/milind-soni/OpenMausBot): calm 3-pane layout and treating bots like contacts you open a thread with.
- [OpenBMB/PilotDeck](https://github.com/OpenBMB/PilotDeck): white-box editable memory, pre-mutation workspace undo checkpoints, Plan mode, and MCP bridging.
- [CopilotKit/OpenBot](https://github.com/CopilotKit/OpenBot): enforcing permission rules in code before tools run and inline `ask_user` cards.
- [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent): mid-turn steering, cross-session search, gated skill capture, local schedules, and plugin-based chat bridges.

## License

Apache-2.0. See [LICENCE](LICENCE).
