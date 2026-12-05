<p align="center">
  <img src="./apps/desktop/public/marimo-logo.png" alt="Marimo Bot" width="180" />
</p>

<h1 align="center">Marimo Bot</h1>

<p align="center">A local-first desktop AI assistant that works directly inside your project folders.</p>

> [!WARNING]
> Marimo Bot is still in active development. Things change often and updates may break existing setups. Keep backups of anything important.

Marimo Bot runs on your desktop and works inside whatever folder you point it at. It can read and edit your files, remember context across projects, search the web, and look at your screen when you allow it.

It does not bundle an AI model. By default, it connects to a local model server running on your own machine (like `llama.cpp`, LM Studio, or Ollama)—no account, no API key, and nothing leaves your computer. If you prefer, you can also point it at a hosted provider using your own API key.

It can also look at this computer's graphics card and memory and tell you which local model setup fits, with the command to start it.

## Contents

- [Words this guide uses](#words-this-guide-uses)
- [What it does](#what-it-does)
- [Model setup](#model-setup)
- [Privacy and data](#privacy-and-data)
- [Getting started](#getting-started)
- [Questions](#questions)
- [Current limitations](#current-limitations)
- [Requirements](#requirements)
- [For developers](#for-developers)
- [Where the ideas came from](#where-the-ideas-came-from)
- [Licence](#licence)

## Words this guide uses

| Word | What it means |
| --- | --- |
| Space | A folder the app is allowed to work in. |
| Assistant | Marimo Bot, the one agent you talk to. It has a name, a Role, a Persona, and one set of tools. |
| Model | The part of the AI that writes answers. |
| Model server | The program that runs the model and answers the app. It is separate from Marimo Bot. |
| VRAM | The memory on a graphics card. A local model server uses it, and the app always keeps 1 GB of it free for the window. |
| Token | A small piece of text. Models count tokens to measure how much they can read at once. |
| Context window | How much text the model can hold at once, counted in tokens. |
| Tool | An action it can take, such as reading a file or searching the web. |
| Connector | A server you add in Settings to give it more tools. |
| Skill | A saved set of steps it can follow. |
| API | The common way two programs talk. The endpoint has to speak the same API as OpenAI's chat service, whether it is a server on this computer or a hosted provider. |
| MCP | The Model Context Protocol, the standard connectors use to describe their tools. |
| GGUF | The model file format `llama.cpp` uses. |
| UTF-8 | The common plain-text format. The editor opens these files. |
| Markdown | A plain-text format for notes with headings, lists and links. The editor shows a Preview for these files. |

## What it does

### Spaces (your folders)
A **Space** is just a folder on your computer. Marimo Bot can only read and write files inside the Space you load—nowhere else. On a fresh install, it creates a `Marimo` folder in your home directory, or you can open any existing project folder.

- **Built-in document drawer:** View and edit plain-text (UTF-8) files and preview Markdown right next to the chat. The files are shown as folders nested one level at a time, the way a file manager shows them: a deep path is an indent, not a long label. **New folder** takes a name, or a slashed path such as `guides/advanced` for one inside another, and a folder with no files in it yet is still listed. Each folder collapses, **Collapse all** folds the whole tree, **Open folder** shows the Space in your file manager, and a filter opens every folder it matches. If a file changes on disk while you have it open, the app asks before overwriting. A picture opens in the viewer at the size a picture in the chat gets; a PDF or another non-text file is listed and refused when opened, rather than decoded into text and saved back as damage.
- **Chats as documents:** **Keep this chat** in the drawer writes the conversation into the folder as markdown, with each message under its author's name. It refuses a name that is already taken rather than overwriting it.
- **File actions:** With **write_file** switched on, it can create a file without asking. Overwriting, moving onto an existing file, or deleting files always asks for your confirmation first. `write_file`, `rename_file`, `move_file`, `delete_file` and `run_shell` are off in **Standard** until you switch them on under **What it can do**; **Full assistant** turns them all on. A rename keeps the file where it is and refuses a name that is taken; a delete removes one file, never a folder, and there is no bin.
- **Undo a turn:** An answer that changed files says what it changed and offers **Undo**, which puts back the copies the turn kept. It reaches the last 20 turns of a conversation. A file you edited since the turn is left alone and named, so an undo can never throw away your own work; a file too large to copy is named as too large, because there is no copy to restore; a command's file changes are not tracked, and the row says so when a command ran.
- **Approval modes:** The approval-mode control on the moss sets how this chat asks for confirmation, for this conversation only. **Read Only** hides the tools that change the Space or run a command, **Space Write** is the default and asks before a file is replaced or deleted, or a command runs, and **Full Access** stops asking for that chat once you confirm it. In a Read Only chat, a connector's tool is offered only when the server marks it read-only. The mode is a ceiling on the assistant's own tool switches: it cannot give it a tool it does not have, and a scheduled job never uses Full Access.
- **Images:** Attach screenshots, diagrams, or photos from the moss's `+` button, or mention a filename in your Space. Any vision-capable model can read them.
- **Computer use:** Off by default. When you turn it on in Settings → **Computer use** and switch on **Look at the screen** or **Control the computer** under **What it can do**, it can take a picture of the screen and, through `xdotool` on X11 or `ydotool`/`dotool` on either session, move the mouse, click, scroll and type. Every look and every action asks for approval unless the chat is Full Access, and a Read Only chat may look but not act.

Drag the drawer's left edge to widen it, and the divider above the editor to give the open file more room. Both are remembered.

### Assistant and skills
There is one assistant, and you can change who it is. The **Assistant** card in Settings holds its name, its Role and its Persona.

- **Role and Persona:** The Role is the app's brief: its core job, what it may claim, and the rules every answer follows. The Persona is your own text — its character, the job in your words, and how you want to be spoken to. The Role can be put back to the app's text; the Persona can be replaced with the starter text after asking, because those are your words.
- **When a model only thinks:** A reasoning model can end a response with its private reasoning and no words, which used to leave an empty bubble. The app now asks it once more with that reasoning handed back, and shows you the reply it should have written; a second silent answer is reported as a failed turn rather than invented. While a turn runs, three pulsing dots and **Thinking** above the answer show the model is working; once it has answered, the row reads **Thought for 8s** with no dots, and clicking either one opens the reasoning behind the reply.
- **Skills:** Reusable procedures saved as `SKILL.md` files (e.g., how you format reports or edit drafts). It loads the full steps only when a task matches, keeping prompts lean. Settings has a **Skills** card with one switch per skill, and **Learn a skill** in the moss's `+` menu after a conversation asks it to write one; it is shown to you and saved only once you approve it. The command appears only when **save_skill** is switched on.
- **Skill history:** Each skill keeps the versions it was saved under, so you can restore an earlier one from its editor. The assistant has no history card of its own: its name, Role, Persona and tools are settings, and changing one keeps no earlier version.

### Memory and Recall
- **Memory:** Personal facts follow you across Spaces, while project notes stay tied to that Space. You can search or delete any memory in Settings, or read the plain-text memory file directly. A detail you state about yourself is written before the answer, and a changed value replaces the old line rather than sitting beside it. Memory has a soft limit; the assistant is told when it is close and can remove what no longer matters.
- **Corrections:** If an answer is wrong, choose **Not quite** and say what it should have been. The correction is recorded, and the next review turns it into a remembered fact. A review reads a conversation after it goes quiet and writes only what a sentence in that conversation supports, so it cannot invent one and file it away. You do not approve memories one by one: they appear in Settings, where **Forget** removes any line.
- **Recall (`Ctrl+K`):** Semantic search across your files, memory, past chats, and (optionally) media. It runs locally on your CPU using `EmbeddingGemma 2`. It is off by default and downloads on demand (310 MB for text, +555 MB if you enable media search). The index catches up in the background after each answer and when you search, **Index now** forces a pass, and a result shows how close the match is and whether the file has changed since it was indexed.

### Web search and connectors
- **Web search:** On by default via DuckDuckGo. Requests include your computer's current date and time so searches for "today" or "latest" don't fall back to a model's training cutoff.
- **Page fetching:** `http_fetch` (off by default) lets it read web pages up to 512 KiB. Local/network addresses are blocked.
- **MCP Connectors:** Connect external tools—databases, issue trackers, or local services—using the Model Context Protocol (MCP). Connectors belong to the install and are untrusted by default, asking for approval before running any tool until you mark them trusted. A connector is offered as soon as it is added, and removing it takes it away. Its secret is stored like any other key: encrypted, unless you let the background runner read it. Anything that is one person's own workflow — a dashboard, a task board, a tracker — belongs here rather than in the app; [docs/connectors.md](./docs/connectors.md) is the contract, with a worked example.

### Pictures
Settings → **Reading pictures** decides which endpoint looks at a picture. With no row set, the model answering the turn looks at an attached image, which means a local server needs its vision projector. Setting a row sends a turn with a picture to that provider and model instead, which is how a small local chat model can hand screenshots to a hosted one. **Test connection** on the **Model server** card is what proves the address and key, because the row borrows that provider's config rather than typing its own.

### Computer use
This is the widest permission in the app, so it has three layers and all three are off or narrow until you decide otherwise.

1. **The install's switch.** Settings → **Computer use** has **Let this app use the computer**. With it off, **Look at the screen** and **Control the computer** are absent from the tool list — not refused when the model tries one, simply not there.
2. **The tool switch.** Turn on one or both tools under **What it can do**. **Full assistant** does not grant them for you: desktop control is not something a preset should hand out.
3. **The call's approval.** Every look and every action waits for a card that names it exactly. **Full Access** removes those cards for that chat; a **Read Only** chat may look but cannot act.

**Look at the screen** captures the primary display, downsizes it to 1280 pixels wide and sends it to the model with the tool result. **Control the computer** takes `x` and `y` in that picture's pixels, so it must look before it clicks; a screenshot older than five minutes is refused. The actions are click, double-click, right-click, move, scroll up or down, type and key (for a chord such as `ctrl+s`).

On Linux the card reads what this machine actually has before a model tries. `xdotool` drives X11 and needs nothing else; `ydotool` and `dotool` write to `/dev/uinput`, so they drive either an X11 or a Wayland session. `ydotool` needs its daemon running as your user, and its 1.0 release cannot send a wheel event, so **scrolling presses Page Up or Page Down** on the window with keyboard focus — the card and the tool result say so rather than pretending a wheel turned. A backend that is missing is a sentence naming what to install for this session, never an X11 tool name on a Wayland desktop. Windows and macOS have no pointer backend in this build and say so. The headless runner never has the driver, so a scheduled job has no computer tools. **Test screen capture** proves the capture path without keeping the picture, and **Clear screenshots** deletes every screenshot the app has taken.

**Read the screen tree** is the other way to reach a desktop app: it lists the roles and names of what is on screen and clicks one by name, through the desktop's accessibility tree. That works on X11 and Wayland, and needs accessibility turned on and the AT-SPI Python bindings installed: it names the package for your distribution — `python3-pyatspi` on Debian, Ubuntu, Fedora and openSUSE, `python-pyatspi` on Arch — and the screen tools above are the fallback where it is missing. The **Computer use** card says whether it can work on this session.

### Companion, voice, and scheduled jobs
- **Floating companion:** The moss ball is the app. It floats above your other windows, answers appear above it, and an approval card appears on it so you can allow or refuse without leaving what you were doing. It can use every ability the assistant has, and its answers are written as plain sentences rather than formatted notes, because they are meant to be read at a glance or heard. Right-click it for the folder it works in, search, settings and quitting; the cog beside its message box opens Settings. Settings chooses how long its answers are, how many messages float above it, whether it floats above other windows, and whether clicks pass through the empty space around it — the moss steps out of the way while Settings is open.
- **Spoken replies:** Optional local text-to-speech (~92 MB download, 11 English voices, adjustable speed). Audio streams as soon as the first sentence is ready and never leaves your machine. A spoken answer is **Brief** by default, and **How long spoken answers are** changes that. **Play sample** speaks the selected voice, and **Speed** runs from 0.5× to 2.0×. Every stored answer has a **Speak** button, so **Read answers aloud** can stay off, and **Stop** ends a playback without stopping the turn. With the microphone open, **Approving by voice** lets a short "yes" answer a card for a file being replaced — and nothing else: running a command, deleting a file, controlling the computer and every connector's tool still need the button, so a word heard from the next room cannot do them. **Remove voice model…** deletes the cached files while speech is off.
- **Voice input:** Optional local speech-to-text using Moonshine Streaming Small (~158 MB download, English only). Runs on your CPU so it doesn't compete with your GPU for VRAM. One microphone at a time: while a recording or transcription is open, the other window's microphone is disabled. The card lists the input devices and remembers the one you chose, **Test microphone** shows the level before the model is downloaded, **Listen while the app runs** opens the microphone in the floating companion instead of waiting for a press and hears the sentence after **hey marimo**; **stop** said aloud, or the **Listening** pill, closes it. A stop word ends the conversation rather than the feature: the microphone and the switch stay on, and nothing is sent until you say the phrase again — say **hey marimo** to wake it up, without going back into Settings. The card lists every word it honours. After an answer the phrase may be skipped for a few seconds. While a reply is being read aloud, or a turn is running, the microphone is ignored — there is no echo cancellation, so the alternative is the app answering its own voice — and a burst too brief to be speech is dropped rather than decoded, which is what used to turn a breath after an answer into “Thank you.” and a phantom turn. A sentence that arrives while a turn is running is held and sent when that turn finishes, so a pause in the middle of a long answer does not lose the rest of it. A spoken turn says what it is about to do before it does it — "let me put that on your dashboard" — and then answers in a sentence. **Send the transcript immediately** and **Stop after silence** are off by default, and **Remove voice input model…** deletes the files. A clip stops at 60 seconds, and the model unloads after five quiet minutes.
- **Scheduled jobs:** Ask it to run a recurring task on a schedule. Hiding the moss or closing Settings leaves Marimo Bot running in the system tray, and an optional background worker can wake up to run due jobs even when nothing is on screen. The **Jobs** card lists every job and the conversation it came from, with what it will run, when it next runs and how the last run went, plus pause, resume and delete. The worker takes turns with the app so the two never write to one chat at once, and a job that hits an approval stays paused, with the request surviving a restart.

## Model setup

Marimo Bot talks to any **OpenAI-compatible chat API**. It does not download, start, or manage your local model server for you.

### Option 1: Local server (default)
Run `llama.cpp`, LM Studio, Ollama, or another OpenAI-compatible server on your machine, then point Settings → **Model server** to `http://127.0.0.1:8080/v1` (or your server's port).

For local setups, the app only allows `localhost`, `127.0.0.1`, or `::1` so your data cannot accidentally leave your machine. The address is tidied up: `localhost:8080` becomes `http://localhost:8080/v1`, and a trailing slash is ignored.

After **Test connection**, the models the endpoint reports appear as a row of choices, each with its window. Typing a model name still works for anything the endpoint does not list.

**Recommended local setup:**
This build recommends [OpenBMB's MiniCPM](https://huggingface.co/openbmb) models through [llama.cpp](https://github.com/ggml-org/llama.cpp). The **Model server** card reads this computer's graphics card and memory, holds a strict **1 GB of VRAM** back for the window and the desktop compositor, and prints the exact command for the setup that fits. The app never starts, downloads or selects that server.

| This computer | The setup it recommends |
| --- | --- |
| No usable graphics card | **MiniCPM5-2B** (`Q4_K_M`, about 1.6 GB of RAM), or **MiniCPM5-1B** under 8 GB of RAM, at 8K context with `-ngl 0`. On Linux, **Read the screen tree** lets it work a desktop app without vision VRAM. |
| 6–8 GB VRAM | **MiniCPM5-2B** at 16K as the chat model, plus **MiniCPM-V 4.7 1B** on a second server at `:8081` for pictures. **MiniCPM-OCR 1.0** is the alternative on the same port when dense terminal or document text matters more. |
| 12 GB VRAM | **MiniCPM5-15B-A2.5B** (`Q4_K_M`, about 8.8 GB of weights) on `:8080`. Only 2.5B of its 15B parameters are active per token, so it answers quickly; the 1B vision server joins it on `:8081` when the safe budget has room for both, and the window drops to 8K when the machine has under 24 GB of RAM. |
| 16 GB VRAM or more | **MiniCPM5-15B-A2.5B** at `Q6_K` or `Q8_0`, plus **MiniCPM-V 4.7 1B** — or **MiniCPM-V 4.7 35B-A3B** with a card big enough for both. |

The 12 GB card with 64 GB of RAM this recommendation is written around runs:

```bash
llama-server \
  -m MiniCPM5-15B-A2.5B-Q4_K_M.gguf \
  -c 16384 -ngl 99 \
  -fa on \
  -ctk q8_0 -ctv q8_0 \
  --jinja --host 127.0.0.1 --port 8080 \
  --temp 1.0 --top-p 0.95 --min-p 0.0
```

*Notes on the flags:*
- `-c 16384` sets the context window (~12,000 tokens usable per turn; the app reserves a quarter for replies and tool definitions). Drop to `8192` if you are tight on VRAM or RAM.
- `-fa on -ctk q8_0 -ctv q8_0` compresses the KV cache. Use both or drop both if your build doesn't support them.
- `--jinja` is required so `llama.cpp` uses the model's native tool-calling template.
- `-ngl 99` offloads all layers to your GPU. Change to `-ngl 0` to run on CPU.
- `--temp 1.0 --top-p 0.95 --min-p 0.0` is OpenBMB's sampling advice for MiniCPM; `min_p 0` is what stops a small model repeating itself. The app sends no sampling values of its own, so these flags are what apply. Drop them on a llama.cpp build too old to know them.
- The file names are the ones OpenBMB's GGUF repositories use. Rename the `-m` value to the file you actually downloaded.

**Pictures.** An attached screenshot or photo goes to **Reading pictures** in Settings. With no row set, the chat model has to see it itself, which means starting the server with `--mmproj` and a vision model. The recommended split runs **MiniCPM-V 4.7 1B** on `:8081`, and **Point reading pictures here** on the Model server card points the row there in one click, using the existing OpenAI-compatible entry rather than a new setting. A screenshot a turn takes with **Look at the screen** still goes to the chat model, so a text-only chat model needs **Read the screen tree** on Linux for GUI control.

Any other model works as long as it supports tool calling. If a local model doesn't support tools, Marimo Bot will warn you and run in chat-only mode (no file access, jobs, or connectors). The first run's button then reads **Continue without tools**, and the Model server card keeps saying it afterwards. The fix is a model that knows how to ask for tools; `--jinja` is what makes `llama.cpp` use the model's own instructions.

### Option 2: Hosted provider
In Settings → **Model server**, switch the source to a hosted provider (OpenAI, Anthropic, Google Gemini, DeepSeek, OpenRouter, Groq, Mistral, xAI, or a custom OpenAI-compatible endpoint), paste your API key, and click **Test connection**.

- Keys are encrypted in your system keychain and never displayed back in the UI.
- If you want scheduled jobs to run via a hosted provider while the window is closed, you'll need to enable **Let the background runner read this key** (which stores the key in a file readable by the background worker).

If a provider refuses the key, the next answer says so, and Settings → **Model server** is where the key is replaced. If the account is out of credit or over its quota, it says that instead, because the fix is the provider's billing page or another endpoint. The app checks a local server on its own every twenty seconds; it calls a hosted provider only when you press **Test connection**, when Settings opens, or when a turn needs the model name.

### One endpoint

Every turn goes to the model server you chose in Settings: a server on this computer or one hosted provider. There is no second model to nominate for a kind of work, and a chat never moves to another endpoint partway through an answer. A picture is the one exception, and it is a row rather than a rule: **Reading pictures** may name a different endpoint, and with no row set the picture goes to the model answering the turn.

### Old model files
An install from before this change may still have old chat files: **Qwen2.5 VL 7B**, the app's own llama.cpp engine, or the **LFM3 1.7B**, **LFM3 VL 2B**, **LFM3 Audio 2B** and **LFM3 Omni 2B** files. They are not used any more. Settings → **Model server** lists whichever are still there, and a **Remove** button beside one deletes it after you confirm. Recall's files are under `model/recall/`, the voice model under `model/tts/` and the voice-input model under `model/listen/`; none of those is in that list.

## Privacy and data

- **Local by default:** Your chats, files, and memory stay on your machine. With a local model server, nothing leaves `localhost`.
- **Hardware detection:** the **Model server** card asks this computer which graphics card and how much memory it has — `nvidia-smi`, `rocm-smi` or the kernel's VRAM file, `sysctl` or `system_profiler` — so it can recommend a setup. It starts nothing, downloads nothing, stores nothing and sends nothing anywhere.
- **Network calls happen only when you ask:** Hosted model requests, DuckDuckGo web searches, `http_fetch` (when enabled), MCP connectors, manual update checks on GitHub, and one-time downloads from Hugging Face/GitHub if you enable Recall, spoken replies, or voice input.
- **Data location:** Your project files stay where you put them. App state, settings, and optional models live in `~/.config/Marimo Bot` on Linux (you can override the model path with `MARIMO_MODEL_DIR`).
- **Approvals:** A command, a save over a file that already exists, a move onto a name already taken, or any delete waits for your answer. A new file is written without asking. The mode you choose on the moss changes this for one chat: **Read Only** hides the tools that change the Space or run a command and offers only connector tools the server marks read-only, **Space Write** is the default, and **Full Access** stops asking in that chat. A scheduled job never uses Full Access, and one that hits an approval stays paused with the request surviving a restart.
- **Tool switches:** Every built-in tool is a switch under **What it can do**. A tool that is off is not offered to the model at all, rather than refused when the model proposes it. The first run's two grants are repeated as **Standard** and **Full assistant**: choosing one writes the whole list, and every switch stays there to tune.
- **Connector secrets:** A connector's secret is in your system keychain, except one you let a background job read; that one is stored in the app's data folder so the worker can read it.
- **The screen tree:** **Read the screen tree** sends the roles and accessible names of what is open — window titles, buttons, labels, the text of a document if the app publishes it — to the model that answers the turn. It is the same information a screen reader gets, from the same place, and it is why that tool asks before every read.
- **Pictures:** reading a picture goes to the **Reading pictures** row when one is set, and to the model answering the turn otherwise. That provider may be a hosted one, even when the chat endpoint is this computer.
- **Computer use:** A screenshot is whatever is on the screen — other apps, messages and notifications included. It goes to the model that answers the turn. Pictures are kept in `computer/` under the app's data folder, deleted with the conversation, and only the newest one is sent again on a later turn. The switch, the tool switch and the approval card are three separate permissions.
- **Clean reset:** **Reset Marimo Bot** at the bottom of Settings wipes the app's config folder, downloaded voice/Recall models, and keys without touching your Space folders or your external model server files.

## Getting started

There is no public release binary yet. On Linux, it builds to a standalone AppImage. Windows and macOS installers are written but not built or tested end-to-end yet.

When you launch the app for the first time, a small welcome window asks three questions:

1. **A model server that answers.** Pick where the model runs — **This computer** for your own server, or a hosted provider — then point it at the address (`http://127.0.0.1:8080/v1` for llama.cpp) or paste the API key, and test the connection. With **This computer** chosen, the step also shows which MiniCPM setup fits this machine and the command to start it. The models the endpoint reports become choices you can click; anything else is still a typed name. **Continue** stays disabled until the endpoint answers, and **Set this up later** hands over to the app anyway, leaving the **Model server** card to finish it.
2. **A Space.** The step starts in the `Marimo` folder the app made and names the folder it is showing. **Choose a folder…** opens an existing project folder instead, and **Continue** keeps the one on screen.
3. **How much access.** **Standard** reads files, searches the web and keeps notes. **Full assistant** adds writing, moving and deleting files, running commands and scheduling jobs. Both are grants rather than modes: Settings repeats them as the same switches under **What it can do**, and turning one afterwards makes a mix of your own.

Every step has a Back button, so an earlier answer can be changed without starting over. **Start chatting** closes the welcome window and puts the moss on your desktop with a short greeting. That is the app: a moss ball, and a compact Settings window when you ask for it. Right-click the moss for **Show Marimo** or **Hide Marimo**, **Switch Folder (Space)…**, **Search Memory & Files**, **Settings…**, **Start at login** and **Quit Marimo Bot**; click the cog beside its message box for Settings (the round button to the right of the box, with the up arrow, is send); use the tray for the same commands; or press `Ctrl+Shift+Space` (Command+Shift+Space on macOS) to show or hide the moss and `Ctrl+Shift+,` to open Settings. The three questions are also in Settings if you need to change them later.

Settings is one screen, in five areas that stay open: **Model server**; **Capabilities, computer & connectors**; **Companion, voice & recall**; **Assistant**, with its name, Role and Persona, the **Standard** and **Full assistant** cards, the tool switches and **Skills**; and **Memory & jobs**. An **Appearance & About** footer at the bottom holds the theme, the shortcuts, the update check and **Reset Marimo Bot**.

`Ctrl+K` in the moss or in Settings opens Search — files, memory and conversations, by meaning. Closing the Settings window or hiding the moss leaves the app running in the system tray until you quit from there.

## Questions

### Do I need an account?

Not for the local setup. The model runs in a server you start on your own computer, with no account and no key to paste. A hosted provider needs the account and key that provider gives you.

### How big is the download?

The app downloads no chat model. It downloads Recall's search model (310 MB, or 865 MB with media search) only if you turn Recall on, the voice model (about 92 MB) only if you turn spoken replies on, and the voice-input model (about 158 MB) only if you turn voice input on. The chat model is whatever you loaded in your server, or whatever model you name at a hosted provider. Settings → **Model server** lists any old chat files from an earlier version so you can remove them.

### How much does a turn cost?

Whatever the endpoint charges. The app keeps no price list and no running total: a hosted provider bills you directly, and a model on this computer has no bill. The conversation's own menu counts the tokens a chat has used, which is not the same as money.

### Does it work offline?

Yes, with the local setup, when the server and the model are on this computer. No network is needed for a conversation, your files, memory, spoken replies after the voice model is downloaded, or voice input after its model is downloaded. A hosted provider needs a network connection. A web search, a page fetch, a connector and the update check need one too.

### Do I need a graphics card?

Not with the local setup: `llama.cpp` runs on the processor when it has no usable card, and the **Model server** card recommends the smaller setup for that case, with `-ngl 0`. With a card, the recommendation uses it — and always keeps 1 GB of VRAM back, so the window and the desktop compositor are not competing with the model. Which server and which flags run is still the server's setting, not this app's; the app only sends the request. Recall and voice input always run on the processor.

### How much memory does it need?

Whatever the model you loaded needs, plus what the server needs to run. The recommended 12 GB setup (MiniCPM5-15B-A2.5B at 4-bit, a 16,000-token window and the small vision server) holds about 10.3 GB, which leaves about 1.7 GB of a 12 GB card free after the 1 GB reserve. The 6–8 GB Compact Trio holds about 3.5 GB. A larger model or a larger window needs more; a machine with under 24 GB of RAM drops the MoE setup to an 8,000-token window. The app asks the server how much text it can hold and keeps a quarter back for the reply and the descriptions of the tools it may use. Voice input uses about 450 MB for a short clip, or about 1 GB at its 60-second cap, then unloads after five minutes.

### Where are my files?

Your Space files stay in the folder you chose. The app's own data is in its data folder, which on Linux is `~/.config/Marimo Bot`. Old chat files, Recall's model, the voice model and the voice-input model are under `model/` inside that folder unless `MARIMO_MODEL_DIR` points somewhere else. A hosted provider's key is under `secrets/` in that folder. The copies a turn keeps for **Undo** are under `checkpoints/` there, and deleting a conversation deletes its copies. The model your server loaded is wherever you keep it; the app never copies it.

### What happens when I close Settings?

The moss is still there, the app stays in the tray, and a scheduled job keeps going, if **Keep jobs running when the app is closed** is on and the endpoint can answer: your local server is running, or the provider's key is readable by the background runner. You quit from the moss's menu or the tray when you want it to stop.

### Can I change how it behaves later?

Yes. The **Assistant** card in Settings holds its name, its Role and its Persona, and **What it can do** holds its tools. A skill keeps the versions it was saved under, but the assistant does not: changing its Role, Persona or tools keeps no earlier version.

### Does it send my work anywhere?

Only where you ask it to. A web search sends the query, a page fetch goes to the address it was given, and a connector receives what it is asked to do. The conversation itself, including this computer's date and time zone, goes to the model endpoint in Settings: a server on this computer in the local setup, or the hosted provider you chose. A spoken reply is made on this computer. Voice input records only while the microphone button is on, transcribes the audio on this computer, and sends the finished text when you send it, or straight away if you turned on **Send the transcript immediately**.

A **Look at the screen** result is a picture, and it goes to the model that answers the turn in the same way the words do. **Control the computer** runs this machine's input backend (`xdotool`, `ydotool` or `dotool`) and sends nothing itself.

Recall's download contacts Hugging Face for its model and GitHub for its search program. The voice model and the voice-input model each contact Hugging Face once, when you press their buttons. The update check contacts GitHub only when you press the button.

### What is still missing?

[Current limitations](#current-limitations) lists what is missing.

## Current limitations

- **Platform builds:** Only the Linux AppImage has been tested end-to-end. Windows and macOS installers are not built yet.
- **Updates:** No auto-updater yet. Settings can check GitHub for new releases, but downloading and installing is manual, and releases are not code-signed.
- **Local network servers:** Local mode only allows `localhost`/`127.0.0.1`/`::1` and has no API key field. To hit a `llama.cpp` server on another machine on your LAN, use the hosted/custom endpoint over HTTPS.
- **API dialect:** Hosted providers must speak the OpenAI chat-completions format (Anthropic and Gemini are accessed through their OpenAI-compatible endpoints).
- **Scheduled jobs:** Jobs are recurring only (no one-off timers yet). The background worker has no window, so a job cannot search the web or look at the screen; those jobs run only while the app is open.
- **The accessibility tree needs Linux with it turned on.** **Read the screen tree** and its click work through the AT-SPI Python bindings and the desktop's own accessibility setting. Where that is missing, the tool answers with the package your distribution calls it and the **Look at the screen** + **Control the computer** pair is the fallback — so a desktop app can still be used by pixel, just less reliably.
- **The two-server split is manual, and a screenshot does not follow the picture row.** The app prints both `llama-server` commands and can point the **Reading pictures** row at `:8081`, but it starts neither server. A picture you attach goes where that row says; a screenshot a turn takes with **Look at the screen** goes to the chat model that answers that turn, so a text-only chat model needs **Read the screen tree** on Linux for GUI control.
- **Computer control is Linux only.** X11 with `xdotool`, or either session with `ydotool` (its daemon must be running, and a scroll is Page Up or Page Down on the focused window) or `dotool`. Windows and macOS are refused with a sentence. Screen capture still works through Electron where the desktop allows it. The headless runner never has the driver, so a scheduled job cannot look or act.
- **Plugins run as separate processes, and there is no marketplace.** A plugin is a folder you put in `userData/plugins/` with a `marimo-plugin.json`; Settings → **Plugins** lists it, asks for its settings and switches it on. Its tools ask before they run until you trust it, a plugin never runs in the background runner, and nothing installs one for you. The bundled Discord example shows the shape; see `docs/plugins.md`.
- **Undo covers the file tools, for a while.** A turn's copies are kept for the last 20 of that conversation; a file edited since the turn is left alone, and a command's own writes cannot be known, so a turn that used `run_shell` cannot fully undo what it did.
- **Voice languages:** Both spoken replies and voice input are English-only in this build. Voice input transcribes after you stop speaking (up to a 60-second cap), not live word-by-word.

## Requirements

- **OS:** 64-bit Linux (tested), Windows, or macOS.
- **Memory:** Depends on your model. The recommended 12 GB setup (MiniCPM5-15B-A2.5B at 4-bit, a 16K window and the small vision server) holds about 10.3 GB of VRAM, and the app keeps 1 GB of the card free on top of that. The 6–8 GB Compact Trio holds about 3.5 GB; a CPU-only machine runs MiniCPM5-2B in about 1.6 GB of system RAM.
- **Disk space:** about 9 GB for the 15B MoE at 4-bit plus about 1.2 GB for the vision server; the Compact Trio is about 2.8 GB in total. Optional built-in features: Recall (310 MB text / 865 MB with media), spoken replies (~92 MB), voice input (~158 MB). An install from an older version keeps its leftover chat files until you remove them in Settings → **Model server**.
- **Hardware:** A GPU is recommended for local models, though `llama.cpp` can run on CPU; the **Model server** card reads this computer and recommends the setup that fits. A microphone is only needed for voice input.
- **The screen tree:** Linux with accessibility turned on and the AT-SPI Python bindings installed for your distribution.
- **Computer control:** A Linux session with `xdotool` (X11) or `ydotool`/`dotool` (either session, with `ydotool`'s daemon running). Screen capture alone needs no extra package.

## For developers

- Architecture, code layout, and build instructions: [TECHNICAL.md](./TECHNICAL.md)
- Conversation format specification: [docs/harness-v2.md](./docs/harness-v2.md)
- Connecting your own tool server, with a worked example: [docs/connectors.md](./docs/connectors.md)
- Working notes and project conventions: [AGENTS.md](./AGENTS.md)

## Where the ideas came from

Marimo Bot is not a fork of another agent. Its shape owes a debt to four projects, and design is all that travelled: no code, assets, models or skills from any of them are in this repository. The third-party software and downloaded models the app does use are listed in [NOTICE](./NOTICE).

| Project | What it showed |
| --- | --- |
| [PilotDeck](https://github.com/OpenBMB/PilotDeck) | A workspace as the unit: its own files, memory and skills, so parallel projects do not bleed into each other. Memory that can be read, corrected and rolled back. One agent core behind several front-ends, and a switch for letting the app use the computer. |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent) | An agent that lives on the machine it was given, keeps what it learns across sessions, and writes down its own procedures as skills. |
| [OpenBot](https://github.com/CopilotKit/OpenBot) | A bot hosted by its owner, using the model and tools already on the machine instead of shipping its own. |
| [OpenMausBot](https://github.com/milind-soni/OpenMausBot) | A desktop bot that works inside a machine, rather than answering in a chat window. |

Marimo Bot is the version of those ideas that fits a local desktop: a model server on this computer, a folder the app is allowed to touch, and an approval in front of anything that writes or runs.

## Licence

Apache-2.0. See [LICENCE](./LICENCE) and [NOTICE](./NOTICE).
