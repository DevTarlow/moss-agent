<div align="center">
  <img src="apps/desktop/assets/moss-logo.png" alt="Moss Agent icon" width="128" height="128" />
  <h1>Moss Agent</h1>
  <p>A local-first desktop AI agent that connects to a model server running on your own computer.</p>
</div>

Moss Agent keeps things focused: one window, one conversation at a time, and explicit access only to the folders (**Spaces**) you choose. It ships no model weights, downloads nothing in the background, and requires no cloud account or API keys—it simply talks to an OpenAI-compatible local server (such as `llama.cpp`) at `http://127.0.0.1:8080/v1` by default.

## Key Features

- **Bring your own local model:** Connects to any local OpenAI-compatible endpoint. Built and tuned around `llama.cpp` with **MiniCPM5 15B A2.5B (`Q4_K_M`)**, while leaving unknown models' server-side sampling settings untouched.
- **Scoped workspaces ("Spaces"):** Add project folders in the left rail. Each conversation stays bound to the folder it started in, file tools are strictly confined to that folder (rejecting path traversal and symlinks that point outside), and the right-hand pane lets you browse the workspace tree.
- **Approval cards before destructive changes:** Editing, deleting, or overwriting existing files pauses for your confirmation with a preview of the exact text changing (or the file being removed). Deletions are permanent and always ask first.
- **Readable transcripts & folded reasoning:** Streams responses with fenced code blocks, copy buttons, message timestamps grouped by day, and collapsible **Thought** blocks that record how long the model reasoned.
- **Cross-conversation memory:** Remembers user details across chats (writable automatically for explicit personal facts or via the `update_memory` tool), and lets you inspect and edit stored memory directly in Settings.
- **Automatic context compaction:** Long conversations that approach the model's context window are summarized inline so you can keep working without losing the thread.
- **Project instructions & skills (`AGENTS.md`):** Place an `AGENTS.md` file at the root of a Space (or skills in `.agents/skills/<name>/SKILL.md`) to give the agent project-specific guidance. Moss Agent reads these files on demand and never writes hidden config files into your folders.
- **Keyboard-friendly navigation:** Navigate the conversation rail with arrow keys, `Home`/`End`, and `Enter`, manage conversations with `Ctrl`/`Cmd`+`N` (new) and `Ctrl`/`Cmd`+`K` (search), and close modals with `Escape`.

## Prerequisites

- **Node.js** `20.19` or newer
- **pnpm** `11`
- **A local model server** serving an OpenAI-compatible API (e.g., `llama-server` from `llama.cpp`)

## Getting Started

1. **Install dependencies and launch the app:**

   ```bash
   pnpm install
   pnpm dev
   ```

2. **Start your local model server:**

   If no server is running at `http://127.0.0.1:8080/v1`, the first screen shows the address it checked, a ready-to-copy `llama-server` command, and a **Test again** button (no restart required once your server is up).

   The reference configuration uses `llama.cpp` with **MiniCPM5 15B A2.5B (`Q4_K_M`)** at a 32K context window:

   ```bash
   llama-server -m MiniCPM5-15B-A2.5B-Q4_K_M.gguf -a MiniCPM5-15B-A2.5B --port 8080 -ngl 99 -fa on --min-p 0 -c 32768 --jinja
   ```

   Notes on the reference flags:
   - `--min-p 0` overrides `llama.cpp`'s default (`0.05`), which can cause repetition with MiniCPM5.
   - `--jinja` enables tool-call template rendering.
   - `-c 32768` sets a 32K context window (adjust to fit your available VRAM/RAM).
   - Tool calling with MiniCPM5 requires a `llama.cpp` build that includes the MiniCPM5 XML tool parser.

3. **Configure Settings (optional):**

   Click the gear icon (or the model badge in the header) to change the server URL, run a diagnostic **Test connection** check, manage Spaces, adjust sampling mode (`Thinking`, `Creative`, `Direct`), tune turn budgets (`Model steps`, `Tool calls`, `Turn timeout`), or edit memory.

## How It Works

### Tools & Safety

Moss Agent provides nine built-in tools—no arbitrary shell execution or external network connectors:

| Tool            | Purpose                                            | Approval Required                        |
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

- Large file reads are automatically capped relative to the server's context window and report the next line number to continue from.
- Whole-file overwrites (`write_file`) on files larger than a single read are refused so content cannot be silently truncated; `edit_file` handles targeted edits on large files.

### Workspace Instructions & Skills

When a Space contains an `AGENTS.md` file at its root, its instructions are included in the system prompt (capped at 2,000 characters, with a pointer to read the rest via `read_file`). Any `.agents/skills/<name>/SKILL.md` files are listed by name and description so the model can read them on demand.

## Development & Packaging

Common workspace commands:

```bash
pnpm dev                               # Run the Electron app in development
pnpm test                              # Run unit tests across all packages
pnpm typecheck                         # Type-check core and desktop packages
pnpm --filter @moss/desktop verify     # Boot the real app and run scripted UI/IPC verification
pnpm --filter @moss/desktop live       # Smoke-test against a live local model server
pnpm --filter @moss/desktop eval       # Run 11 end-to-end agent evaluation jobs against your server
pnpm --filter @moss/desktop package    # Build a Linux AppImage in apps/desktop/release/
pnpm --filter @moss/desktop packaged   # Boot and verify the unpacked packaged build
```

- **`verify`** and **`packaged`** launch a real Electron window with a scripted turn to validate the UI, IPC bridge, and transcript storage without needing a running model server.
- **`eval`** runs 11 real tasks (renaming, targeted edits, searching, refusing out-of-bounds paths, cross-conversation memory, large-file handling, context compaction, etc.) against your live server and scores the resulting state on disk.
- **`package`** produces an unsigned Linux AppImage (`apps/desktop/release/Moss Agent-0.2.0.AppImage`).

## Scope & Limitations

By design, Moss Agent does **not** include:

- Hosted model providers or API key management
- Bundled models or an embedded inference server
- Shell command execution or third-party service connectors
- Scheduled background jobs, a system tray app, or a built-in code editor
- Multi-agent orchestration

Packaging currently targets **Linux** (`AppImage`).

## Licence

Apache-2.0. See [LICENCE](LICENCE).
