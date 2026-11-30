<p align="center">
  <img src="./apps/desktop/public/marimo-logo.png" alt="Marimo Bot" width="180" />
</p>

<h1 align="center">Marimo Bot</h1>

<p align="center">A local-first desktop AI assistant that works directly inside your project folders.</p>

> [!WARNING]
> Marimo Bot is still in active development. Things change often and updates may break existing setups. Keep backups of anything important.

Marimo Bot runs on your desktop and works inside whatever folder you point it at. It can read and edit your files, remember context across projects, search the web, and run custom bots for repetitive work.

It does not bundle an AI model. By default, it connects to a local model server running on your own machine (like `llama.cpp`, LM Studio, or Ollama)—no account, no API key, and nothing leaves your computer. If you prefer, you can also point it at a hosted provider using your own API key.

## Contents

- [What it does](#what-it-does)
- [Model setup](#model-setup)
- [Privacy and data](#privacy-and-data)
- [Getting started](#getting-started)
- [Current limitations](#current-limitations)
- [Requirements](#requirements)
- [For developers](#for-developers)
- [Licence](#licence)

## What it does

### Spaces (your folders)
A **Space** is just a folder on your computer. Marimo Bot can only read and write files inside the Space you load—nowhere else. On a fresh install, it creates a `Marimo` folder in your home directory, or you can open any existing project folder.

- **Built-in document drawer:** View and edit plain-text (UTF-8) files and preview Markdown right next to the chat. If a file changes on disk while you have it open, the app asks before overwriting.
- **File actions:** Bots can create new files automatically. Overwriting, moving onto an existing file, or deleting files always asks for your confirmation first. (`rename_file`, `move_file`, and `delete_file` are off by default until you enable them in Settings.)
- **Images:** Attach screenshots, diagrams, or photos using the `+` button or by mentioning a filename in your Space. Any vision-capable model can read them.

### Bots and skills
If you do the same kind of work repeatedly, you can create dedicated **bots** (for writing, coding, research, etc.) with their own instructions, tools, memory, and chat history.

- **Roles and Personas:** Each bot has a base Role (its core job and rules) and a Persona (your custom tone and instructions). You can create bots from a template, build them manually, or let Marimo draft one for you through chat.
- **Multi-bot chats:** Mention another bot with `@` to bring it into the current conversation, or let Marimo hand off a task to a specialist bot.
- **Skills:** Reusable procedures saved as `SKILL.md` files (e.g., how you format reports or edit drafts). Bots only load the full steps when a task matches, keeping prompts lean. Bots can also draft new skills for you to approve.
- **Version history:** Every bot and skill keeps a history of changes so you can roll back to an earlier version anytime.

### Memory and Recall
- **Memory:** Personal facts follow you across Spaces, while project notes stay tied to that Space. You can search or delete any memory in Settings, or read the plain-text memory file directly.
- **Recall (`Ctrl+K`):** Semantic search across your files, memory, past chats, and (optionally) media. It runs locally on your CPU using `EmbeddingGemma 2`. It is off by default and downloads on demand (310 MB for text, +555 MB if you enable media search).

### Web search and connectors
- **Web search:** On by default via DuckDuckGo. Requests include your computer's current date and time so searches for "today" or "latest" don't fall back to a model's training cutoff.
- **Page fetching:** `http_fetch` (off by default) lets a bot read web pages up to 512 KiB. Local/network addresses are blocked.
- **MCP Connectors:** Connect external tools—databases, issue trackers, or local services—using the Model Context Protocol (MCP). Connectors are per-bot and untrusted by default, asking for approval before running any tool until you mark them trusted.

### Companion, voice, and scheduled jobs
- **Floating companion:** The moss ball floats above your other windows and shares the same active conversation as the main window.
- **Spoken replies:** Optional local text-to-speech (~92 MB download, 11 English voices, adjustable speed). Audio streams as soon as the first sentence is ready and never leaves your machine.
- **Voice input:** Optional local speech-to-text using Moonshine Streaming Small (~158 MB download, English only). Runs on your CPU so it doesn't compete with your GPU for VRAM.
- **Scheduled jobs:** Ask a bot to run a recurring task on a schedule. Closing the window minimizes Marimo Bot to the system tray, and an optional background worker can wake up to run due jobs even when the window is closed.

## Model setup

Marimo Bot talks to any **OpenAI-compatible chat API**. It does not download, start, or manage your local model server for you.

### Option 1: Local server (default)
Run `llama.cpp`, LM Studio, Ollama, or another OpenAI-compatible server on your machine, then point Settings → **Model server** to `http://127.0.0.1:8080/v1` (or your server's port).

For local setups, the app only allows `localhost`, `127.0.0.1`, or `::1` so your data cannot accidentally leave your machine.

**Tested local setup:**
This build is developed and tested with **Gemma 4 12B IT** (`UD-Q4_K_XL`, ~6.3 GB) plus its vision projector (`mmproj-F16.gguf`) via [llama.cpp](https://github.com/ggml-org/llama.cpp):

```bash
llama-server \
  -m gemma-4-12B-it-qat-UD-Q4_K_XL.gguf \
  --mmproj mmproj-F16.gguf \
  -c 16384 -fa on -ngl 99 \
  --parallel 1 -ub 1120 \
  -ctk q8_0 -ctv q8_0 \
  --jinja --host 127.0.0.1 --port 8080
```

*Notes on the flags:*
- `--mmproj` enables image reading (omit it if you only need text).
- `-c 16384` sets the context window (~12,000 tokens usable per turn; the app reserves a quarter for replies and tool definitions). Drop to `8192` if you are tight on VRAM.
- `-fa on -ctk q8_0 -ctv q8_0` saves memory on the KV cache. Use both or drop both if your build doesn't support them.
- `--jinja` is required so `llama.cpp` uses the model's native tool-calling template.
- `-ngl 99` offloads all layers to your GPU. Change to `-ngl 0` to run on CPU.

Any other model works as long as it supports tool calling. If a local model doesn't support tools, Marimo Bot will warn you and run in chat-only mode (no file access, jobs, or connectors).

### Option 2: Hosted provider
In Settings → **Model server**, switch the source to a hosted provider (OpenAI, Anthropic, Google Gemini, DeepSeek, OpenRouter, Groq, Mistral, xAI, or a custom OpenAI-compatible endpoint), paste your API key, and click **Test connection**.

- Keys are encrypted in your system keychain and never displayed back in the UI.
- If you want scheduled jobs to run via a hosted provider while the window is closed, you'll need to enable **Let the background runner read this key** (which stores the key in a file readable by the background worker).

## Privacy and data

- **Local by default:** Your chats, files, and memory stay on your machine. With a local model server, nothing leaves `localhost`.
- **Network calls happen only when you ask:** Hosted model requests, DuckDuckGo web searches, `http_fetch` (when enabled), MCP connectors, manual update checks on GitHub, and one-time downloads from Hugging Face/GitHub if you enable Recall, spoken replies, or voice input.
- **Data location:** Your project files stay where you put them. App state, settings, and optional models live in `~/.config/Marimo Bot` on Linux (you can override the model path with `MARIMO_MODEL_DIR`).
- **Clean reset:** **Reset Marimo Bot** at the bottom of Settings wipes the app's config folder, downloaded voice/Recall models, and keys without touching your Space folders or your external model server files.

## Getting started

There is no public release binary yet. On Linux, it builds to a standalone AppImage. Windows and macOS installers are written but not built or tested end-to-end yet.

When you launch the app for the first time, a short setup wizard walks you through:

1. **Access level:** Choose **Regular** (everyday tools) or **Power setup** (adds file management, command execution, scheduled jobs, and bot handoffs). You can toggle individual tools anytime in Settings.
2. **Model connection:** Point it at your running local server (`http://127.0.0.1:8080/v1`) or enter a hosted provider API key and test the connection.
3. **Space and bots:** Keep the default `Marimo` folder or pick an existing project folder, and optionally set up a starter bot.

Once you're in, the sidebar holds your Bots and Spaces, `Ctrl+K` opens Recall, and closing the window leaves the app running in the system tray until you quit from there.

## Current limitations

- **Platform builds:** Only the Linux AppImage has been tested end-to-end. Windows and macOS installers are not built yet.
- **Updates:** No auto-updater yet. Settings can check GitHub for new releases, but downloading and installing is manual, and releases are not code-signed.
- **Local network servers:** Local mode only allows `localhost`/`127.0.0.1`/`::1` and has no API key field. To hit a `llama.cpp` server on another machine on your LAN, use the hosted/custom endpoint over HTTPS.
- **API dialect:** Hosted providers must speak the OpenAI chat-completions format (Anthropic and Gemini are accessed through their OpenAI-compatible endpoints).
- **Scheduled jobs:** Jobs are recurring only (no one-off timers yet). The background worker does not have a browser, so jobs that require web search only run while the main app window is open.
- **Voice languages:** Both spoken replies and voice input are English-only in this build. Voice input transcribes after you stop speaking (up to a 60-second cap), not live word-by-word.
- **Work in progress:** Discord integration, notes, and to-do lists are partially built but not exposed in the UI yet.

## Requirements

- **OS:** 64-bit Linux (tested), Windows, or macOS.
- **Memory:** Depends on your model. The tested Gemma 4 12B (4-bit, 16k context + vision) needs ~10 GB of VRAM or system RAM. A 7B 4-bit model needs ~8 GB.
- **Disk space:** ~6.5 GB for the tested model and vision projector. Optional built-in features: Recall (310 MB text / 865 MB with media), spoken replies (~92 MB), voice input (~158 MB).
- **Hardware:** A GPU is recommended for local models, though `llama.cpp` can run on CPU. A microphone is only needed for voice input.

## For developers

- Architecture, code layout, and build instructions: [TECHNICAL.md](./TECHNICAL.md)
- Conversation format specification: [docs/harness-v2.md](./docs/harness-v2.md)
- Working notes and project conventions: [AGENTS.md](./AGENTS.md)

## Licence

Apache-2.0. See [LICENCE](./LICENCE) and [NOTICE](./NOTICE).