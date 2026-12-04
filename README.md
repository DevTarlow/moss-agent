<p align="center">
  <img src="./apps/desktop/public/marimo-logo.png" alt="Marimo Bot" width="180" />
</p>

<h1 align="center">Marimo Bot</h1>

<p align="center">A local-first desktop AI assistant that works directly inside your project folders.</p>

> [!WARNING]
> Marimo Bot is still in active development. Things change often and updates may break existing setups. Keep backups of anything important.

Marimo Bot runs on your desktop and works inside whatever folder you point it at. It can read and edit your files, remember context across projects, search the web, and run custom bots for repetitive work.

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
| Bot | A helper with its own instructions, tools, memory and chats. |
| Model | The part of the AI that writes answers. |
| Model server | The program that runs the model and answers the app. It is separate from Marimo Bot. |
| VRAM | The memory on a graphics card. A local model server uses it, and the app always keeps 1 GB of it free for the window. |
| Token | A small piece of text. Models count tokens to measure how much they can read at once. |
| Context window | How much text the model can hold at once, counted in tokens. |
| Tool | An action a bot can take, such as reading a file or searching the web. |
| Connector | A server you add in Settings to give a bot more tools. |
| Skill | A saved set of steps a bot can follow. |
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
- **File actions:** Bots can create new files automatically. Overwriting, moving onto an existing file, or deleting files always asks for your confirmation first. (`rename_file`, `move_file`, and `delete_file` are off by default until you enable them in Settings.) A rename keeps the file where it is and refuses a name that is taken; a delete removes one file, never a folder, and there is no bin.
- **Undo a turn:** An answer that changed files says what it changed and offers **Undo**, which puts back the copies the turn kept. It reaches the last 20 turns of a conversation. A file you edited since the turn is left alone and named, so an undo can never throw away your own work; a file too large to copy is named as too large, because there is no copy to restore; a command's file changes are not tracked, and the row says so when a command ran.
- **Approval modes:** The control beside the model badge sets how this chat asks for confirmation, for this conversation only. **Read Only** hides the tools that change the Space or run a command, **Space Write** is the default and asks before a file is replaced or deleted, or a command runs, and **Full Access** stops asking for that chat once you confirm **Enable Full Access?**. In a Read Only chat, a connector's tool is offered only when the server marks it read-only. The mode is a ceiling on the bot's own tool switches: it cannot give the bot a tool the bot does not have, and a scheduled job never uses Full Access.
- **Images:** Attach screenshots, diagrams, or photos using the `+` button or by mentioning a filename in your Space. Any vision-capable model can read them.
- **Computer use:** Off by default. When you turn it on in Settings → **Computer use** and give a bot **Look at the screen** or **Control the computer**, it can take a picture of the screen and, through `xdotool` on X11 or `ydotool`/`dotool` on either session, move the mouse, click, scroll and type. Every look and every action asks for approval unless the chat is Full Access, and a Read Only chat may look but not act.
- **Plugins:** A folder with a `plugin.json` under the app’s data folder can offer connector presets and read-only skills, answer lifecycle hooks, and keep memory. Nothing is enabled until you switch it on, the card shows every command it may run, and the app never downloads or updates one.

Drag the drawer's left edge to widen it, and the divider above the editor to give the open file more room. Both are remembered.

### Bots and skills
If you do the same kind of work repeatedly, you can create dedicated **bots** (for writing, coding, research, etc.) with their own instructions, tools, memory, and chat history.

- **Roles and Personas:** Each bot has a base Role (its core job and rules) and a Persona (your custom tone and instructions). You can create bots from a template, build them manually, or let Marimo draft one for you through chat.
- **Multi-bot chats:** Mention another bot with `@` to bring it into the current conversation, or let Marimo hand off a task to a specialist bot. The helper runs with its own tools, and its approval card appears in the same chat.
- **When a model only thinks:** A reasoning model can end a response with its private reasoning and no words, which used to leave an empty bubble. The app now asks it once more with that reasoning handed back, and shows you the reply it should have written; a second silent answer is reported as a failed turn rather than invented. While a turn runs, three pulsing dots and **Thinking** above the answer show the model is working; once it has answered, the row reads **Thought for 8s** with no dots, and clicking either one opens the reasoning behind the reply.
- **Skills:** Reusable procedures saved as `SKILL.md` files (e.g., how you format reports or edit drafts). Bots only load the full steps when a task matches, keeping prompts lean. Settings has a **Skills** card with one switch per skill, and **Learn a skill** in the composer's `+` menu after a conversation asks the bot to write one; it is shown to you and saved only once you approve it.
- **Version history:** Every bot and skill keeps a history of changes so you can roll back to an earlier version anytime. Settings → **Harness**, the bot's history card, shows the conversations, turns, tokens, skills and jobs for the current bot and restores an earlier version of its name, Role, Persona, tools, skills, connectors and how it runs. It leaves the model endpoint, the Space, the icon and memory alone.
- **What turns cost:** An answer records what it cost when the app knows a price — the endpoint's own listing (OpenRouter publishes one), or a figure you type under **Price for this model** in Settings → **Model server**. Settings → **Usage** totals today, the last seven days, the last thirty days and all time, by model and by conversation, with an all-bots total above this bot's breakdown, and separates what scheduled jobs used. A model on this computer has no bill, so its turns are counted in tokens; a model with no price shows tokens only.
- **Removing a bot:** Removing one asks first. It takes the bot's chats, jobs and memory with it, the files it wrote in your Spaces stay, and the last bot stays because something has to answer.

### Memory and Recall
- **Memory:** Personal facts follow you across Spaces, while project notes stay tied to that Space. You can search or delete any memory in Settings, or read the plain-text memory file directly. A detail you state about yourself is written before the answer, and a changed value replaces the old line rather than sitting beside it. Memory has a soft limit; the bot is told when it is close and can remove what no longer matters.
- **Corrections:** If an answer is wrong, choose **Not quite** and say what it should have been. The correction is recorded, and the next review turns it into a remembered fact. A review reads a conversation after it goes quiet and writes only what a sentence in that conversation supports, so it cannot invent one and file it away. You do not approve memories one by one: they appear in Settings, where **Forget** removes any line.
- **Recall (`Ctrl+K`):** Semantic search across your files, memory, past chats, and (optionally) media. It runs locally on your CPU using `EmbeddingGemma 2`. It is off by default and downloads on demand (310 MB for text, +555 MB if you enable media search). The index catches up in the background after each answer and when you search, **Index now** forces a pass, and a result shows how close the match is and whether the file has changed since it was indexed.

### Learning
The bot can ask to change what it is able to do: a tool or a connector it kept needing, or a change to how it runs. None of that happens on its own.

Each request waits in **Learning** in Settings, with the reason it gave and the part of the conversation it came from. A tool or connector request names the capability; a change to how it runs covers how memory is recalled, how much room a turn has before it is summarised, and how many tools a turn may use. If you say no, it remembers for about six months and stops asking, and the card lists those refusals with a way to clear them.

The bot cannot change its Role, its Persona or the app's rules, and it cannot give itself the ability to run commands or delete a file. It also suggests housekeeping: forgetting the oldest fact when memory is over the limit you set, or retiring a skill nobody has used. Both wait for you. Remembering a fact is not one of these requests; that is written straight into Memory.

### Web search and connectors
- **Web search:** On by default via DuckDuckGo. Requests include your computer's current date and time so searches for "today" or "latest" don't fall back to a model's training cutoff.
- **Page fetching:** `http_fetch` (off by default) lets a bot read web pages up to 512 KiB. Local/network addresses are blocked.
- **MCP Connectors:** Connect external tools—databases, issue trackers, or local services—using the Model Context Protocol (MCP). Connectors are per-bot and untrusted by default, asking for approval before running any tool until you mark them trusted. A connector that is not ticked is not offered to that bot at all, and its secret is stored like any other key: encrypted, unless you let the background runner read it. A bot can ask for one it does not have, and the request waits in **Learning**. Anything that is one person's own workflow — a dashboard, a task board, a tracker — belongs here rather than in the app; [docs/connectors.md](./docs/connectors.md) is the contract, with a worked example.

### The browser
A bot granted **Use the browser** can work a page instead of describing it: open an address, read the text, click a link or button by its visible label, type into a field, press a key, and go back.

Anything that is not a browser is reached the other way: **Read the screen tree** lists the roles and names of what is on screen and clicks one by name, through the desktop's accessibility tree. That works on X11 and Wayland, and needs accessibility turned on and the AT-SPI Python bindings installed: the tool names the package for your distribution — `python3-pyatspi` on Debian and Ubuntu, Fedora and openSUSE, `python-pyatspi` on Arch — and the screen tools below are the fallback where it is missing.

It is the app's own browser, not yours. It has its own profile under the app's data folder, so a login you make in it once is still there next week, and it cannot see the pages, cookies or passwords you have open in your own browser. The window appears when a bot opens an address, and every action asks for approval unless the chat is **Full Access** — including a read, because reading a page is still reaching the internet on your behalf. A scheduled job never has it: the runner has no window to drive.

The floating companion can do this too. It uses the same bot, the same conversation and the same grant, so asking the moss to open a page opens this window and puts the same approval card on the moss.


Settings → **Capabilities** decides who looks at a picture and who draws one, and an install that sets neither behaves as it always has.

- **Reading pictures:** with no row set, whoever answers the turn looks at an attached image — a local server needs its vision projector. Setting a row sends a turn with a picture to that provider and model instead, which is how a small local chat model can hand screenshots to a hosted one; a turn answered while a card was pending keeps the model it was already frozen to.
- **Drawing pictures:** with no row set there is no picture tool at all, so no bot offers one it cannot carry out. With a row set, a bot granted **Draw a picture** can be asked for an image: the picture is written into the Space under `images/` and the answer names the file. Nothing is overwritten — a repeated request makes a second file — and **Test connection** on the **Model server** card is what proves the address and key, because a capability borrows that provider's config rather than typing its own.

The picture is saved, not shown in the conversation: a model that cannot look at its own work will not claim to have. Attach the file back to the chat when you want the picture read.

### Computer use
This is the widest permission in the app, so it has three layers and all three are off or narrow until you decide otherwise.

1. **The install's switch.** Settings → **Computer use** has **Let this app use the computer**. With it off, **Look at the screen** and **Control the computer** are absent from every bot's tool list — not refused when the model tries one, simply not there.
2. **The bot's grant.** Turn on one or both tools in Your bots → Tools. **Power user** does not grant them for you: desktop control is not something a preset should hand out.
3. **The call's approval.** Every look and every action waits for a card that names it exactly. **Full Access** removes those cards for that chat; a **Read Only** chat may look but cannot act.

**Look at the screen** captures the primary display, downsizes it to 1280 pixels wide and sends it to the model with the tool result. **Control the computer** takes `x` and `y` in that picture's pixels, so it must look before it clicks; a screenshot older than five minutes is refused. The actions are click, double-click, right-click, move, scroll up or down, type and key (for a chord such as `ctrl+s`).

On Linux the card reads what this machine actually has before a model tries. `xdotool` drives X11 and needs nothing else; `ydotool` and `dotool` write to `/dev/uinput`, so they drive either an X11 or a Wayland session. `ydotool` needs its daemon running as your user, and its 1.0 release cannot send a wheel event, so **scrolling presses Page Up or Page Down** on the window with keyboard focus — the card and the tool result say so rather than pretending a wheel turned. A backend that is missing is a sentence naming what to install for this session, never an X11 tool name on a Wayland desktop. The card also says whether **Read the screen tree** can work: that needs accessibility turned on and the AT-SPI Python bindings, and the row names the package for your distribution when they are missing. Windows and macOS have no pointer backend in this build and say so; the app's own browser is the reach path there. The headless runner never has the driver, so a scheduled job has no computer tools. **Test screen capture** proves the capture path without keeping the picture, and **Clear screenshots** deletes every screenshot the app has taken.

### Plugins
A plugin is a folder, not an install package. Put it under the app’s data folder — Settings → **Plugins** has **Open plugins folder** and **Reload** — and it appears in the card with its version, author and what it contributes. Nothing runs until you enable it. The app never downloads, updates or removes a plugin, and there is no marketplace or ClawHub: the folder is the whole install.

A `plugin.json` can contribute four things:

- **connector presets.** Settings → **Connectors** lists them under **From plugins**. **Add** copies one into your connector list, where the normal trust switch and secret storage apply. A plugin never connects to anything behind your back.
- **read-only skills.** Every folder under the plugin’s `skills/` with a `SKILL.md` becomes a skill. It is marked “From <plugin>; read-only” in the **Skills** card, and the bot’s existing skill switch grants it. The plugin’s folder is not written to; save your own version under a different name.
- **lifecycle hooks.** A command may answer **UserPromptSubmit** (allow or block the turn), **PreToolUse** (allow, deny, or ask for an approval card) and **PostToolUse** (observe the result). A hook can never grant a tool, answer an approval or remove a gate; a prompt hook that fails is logged and the turn continues, a tool hook that fails denies the call.
- **a memory store.** Choose it in Settings → **Memory provider** under **Where memory is kept**. One provider at a time replaces the app’s markdown files for every bot; switching back leaves those files untouched. The app does not parse the provider’s document, so the Memory card shows only what it reports.

The card shows every command a plugin may run. A plugin command runs with your permissions and is not sandboxed, so only enable one you trust. A command that does not finish inside its timeout is killed, and a plugin with a malformed or newer manifest is listed with its problem instead of being half-read.

A small, safe example is in [docs/plugins/example](./docs/plugins/example/plugin.json). Copy the folder into the plugins folder to see the card, its skill and its allow-only hook, then switch it off or remove the folder.

### Companion, voice, and scheduled jobs
- **Floating companion:** The moss ball floats above your other windows and shares the same active conversation as the main window. Settings chooses how long its answers are, how many messages float above it, whether it floats above other windows, and whether clicks pass through the empty space around it. It can use every ability the active bot has — ask it to open a page there and the app's own browser opens, with the same approval card on the moss — and its answers are written as plain sentences rather than formatted notes, because they are meant to be read at a glance or heard.
- **Spoken replies:** Optional local text-to-speech (~92 MB download, 11 English voices, adjustable speed). Audio streams as soon as the first sentence is ready and never leaves your machine. A spoken answer is **Brief** by default, and **How long spoken answers are** changes that. **Play sample** speaks the selected voice, **Speed** runs from 0.5× to 2.0×, and one bot can have its own voice and speed under **This bot**. Every stored answer has a **Speak** button, so **Read answers aloud** can stay off, and **Stop** ends a playback without stopping the turn. With the microphone open, **Approving by voice** lets a short "yes" answer a card for a file being replaced — and nothing else: running a command, deleting a file, controlling the computer and every connector's tool still need the button, so a word heard from the next room cannot do them. **Remove voice model…** deletes the cached files while speech is off.
- **Voice input:** Optional local speech-to-text using Moonshine Streaming Small (~158 MB download, English only). Runs on your CPU so it doesn't compete with your GPU for VRAM. One microphone at a time: while a recording or transcription is open, the other window's microphone is disabled. The card lists the input devices and remembers the one you chose, **Test microphone** shows the level before the model is downloaded, **Listen while the app runs** opens the microphone in the floating companion instead of waiting for a press and hears the sentence after **hey marimo**; **stop** said aloud, or the **Listening** pill, closes it. A stop word ends the conversation rather than the feature: the microphone and the switch stay on, and nothing is sent until you say the phrase again — say **hey marimo** to wake it up, without going back into Settings. The card lists every word it honours. After an answer the phrase may be skipped for a few seconds. While a reply is being read aloud, or a turn is running, the microphone is ignored — there is no echo cancellation, so the alternative is the app answering its own voice — and a burst too brief to be speech is dropped rather than decoded, which is what used to turn a breath after an answer into “Thank you.” and a phantom turn. A sentence that arrives while a turn is running is held and sent when that turn finishes, so a pause in the middle of a long answer does not lose the rest of it. A spoken turn says what it is about to do before it does it — "let me put that on your dashboard" — and then answers in a sentence. **Send the transcript immediately** and **Stop after silence** are off by default, and **Remove voice input model…** deletes the files. A clip stops at 60 seconds, and the model unloads after five quiet minutes.
- **Scheduled jobs:** Ask a bot to run a recurring task on a schedule. Closing the window minimizes Marimo Bot to the system tray, and an optional background worker can wake up to run due jobs even when the window is closed. The **Jobs** card lists every bot's jobs—the bot that owns it, what it will run, when it next runs, and how the last run went—with pause, resume and delete. The worker takes turns with the app so the two never write to one chat at once, and a job that hits an approval stays paused, with the request surviving a restart.

## Model setup

Marimo Bot talks to any **OpenAI-compatible chat API**. It does not download, start, or manage your local model server for you.

### Option 1: Local server (default)
Run `llama.cpp`, LM Studio, Ollama, or another OpenAI-compatible server on your machine, then point Settings → **Model server** to `http://127.0.0.1:8080/v1` (or your server's port).

For local setups, the app only allows `localhost`, `127.0.0.1`, or `::1` so your data cannot accidentally leave your machine. The address is tidied up: `localhost:8080` becomes `http://localhost:8080/v1`, and a trailing slash is ignored.

After **Test connection**, the models the endpoint reports appear as a row of choices, each with its window and — when the endpoint publishes one — its price. Typing a model name still works for anything the endpoint does not list.

**Recommended local setup:**
This build recommends [OpenBMB's MiniCPM](https://huggingface.co/openbmb) models through [llama.cpp](https://github.com/ggml-org/llama.cpp). The **Model server** card reads this computer's graphics card and memory, holds a strict **1 GB of VRAM** back for the window and the desktop compositor, and prints the exact command for the setup that fits. The app never starts, downloads or selects that server.

| This computer | The setup it recommends |
| --- | --- |
| No usable graphics card | **MiniCPM5-2B** (`Q4_K_M`, about 1.6 GB of RAM), or **MiniCPM5-1B** under 8 GB of RAM, at 8K context with `-ngl 0`. On Linux, grant **Read the screen tree** and a bot can work a desktop app without vision VRAM. |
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

**Pictures.** An attached screenshot or photo goes to **Reading pictures** in Settings → **Capabilities**. With no row set, the chat model has to see it itself, which means starting the server with `--mmproj` and a vision model. The recommended split runs **MiniCPM-V 4.7 1B** on `:8081`, and **Apply Vision / Quick routing ports** on the Model server card points the row there in one click, using the existing OpenAI-compatible entry rather than a new setting; with routing on, it fills **Quick** when that tier has no model of its own. A screenshot a turn takes with **Look at the screen** still goes to the chat model, so a text-only chat model needs **Read the screen tree** on Linux for GUI control.

Any other model works as long as it supports tool calling. If a local model doesn't support tools, Marimo Bot will warn you and run in chat-only mode (no file access, jobs, or connectors). The first run's button then reads **Continue without tools**, and the Model server card and the composer's **no tools** badge keep saying it afterwards. The fix is a model that knows how to ask for tools; `--jinja` is what makes `llama.cpp` use the model's own instructions.

### Option 2: Hosted provider
In Settings → **Model server**, switch the source to a hosted provider (OpenAI, Anthropic, Google Gemini, DeepSeek, OpenRouter, Groq, Mistral, xAI, or a custom OpenAI-compatible endpoint), paste your API key, and click **Test connection**.

- Keys are encrypted in your system keychain and never displayed back in the UI.
- If you want scheduled jobs to run via a hosted provider while the window is closed, you'll need to enable **Let the background runner read this key** (which stores the key in a file readable by the background worker).

If a provider refuses the key, the chat says so and offers **Update API key**, which opens the Model server card. If the account is out of credit or over its quota, it says that instead and offers **Model settings**, because the fix is the provider's billing page or another endpoint. The app checks a local server on its own every twenty seconds; it calls a hosted provider only when you press **Test connection**, when the window opens, or when a turn needs the model name.

### Which model answers

If you have more than one model — a small one on this computer and a larger one at a provider, say — Settings → **Custom routing** can give one to each kind of work. Turn on **Choose a model for each kind of work** and fill in up to three: **Quick**, **Standard** and **Deep**. Standard is the endpoint you already chose until you name another, and Quick and Deep fall back to Standard until you fill them in, so turning the switch on changes nothing by itself. The price beside a model, when the app knows it, is there to compare them; nothing is picked because it is cheaper.

If the endpoint does not publish prices, or you know a better one, **Price for this model** takes dollars per million input and output tokens. A price you type is used before the endpoint's listing.

Each chat then has a chooser beside the approval mode: **Auto**, **Quick**, **Standard** or **Deep**. **Auto** reads the message and the conversation rather than guessing broadly, and **When Auto chooses** in the **Custom routing** card is where you say which tier each kind of work gets:

- a message with a picture goes to the tier you chose (Deep by default);
- a code block, or a request that asks for work (implement, refactor, review, audit, plan, debug, test), or a message longer than about 400 characters goes to the tier you chose (Deep by default);
- a conversation over the token threshold you set — estimated at four characters per token, 12,000 by default — goes to the tier you chose. Standard means no long-context rule, which is the default;
- a short question in a **Read Only** chat may go to **Quick**;
- a helper bot doing work for this chat, or a background memory review, uses the tier you chose for it (Standard by default). That is the cheap-sub-agent arrangement: a planning turn on Deep can hand work to a helper on Quick;
- everything else is **Standard**.

A tier with no model falls back to Standard, and a rule set to Standard means Auto does not treat that kind of work specially. A picture on a local server still needs a model whose projector can see it; routing cannot give a model eyes.

Choosing a tier pins it: **Deep** means this chat always asks the Deep model, until you set it back to **Auto**.

If the model a turn went to refuses — a revoked key, an account out of credit, a model the provider no longer lists — the next one in line answers instead: Standard, then the endpoint the app was on before. A turn records the model it actually started on and never moves to another one halfway through an answer.

### Old model files
An install from before this change may still have old chat files: **Qwen2.5 VL 7B**, the app's own llama.cpp engine, or the **LFM3 1.7B**, **LFM3 VL 2B**, **LFM3 Audio 2B** and **LFM3 Omni 2B** files. They are not used any more. Settings → **Model server** lists whichever are still there, and **Remove…** deletes one after you confirm. Recall's files are under `model/recall/`, the voice model under `model/tts/` and the voice-input model under `model/listen/`; none of those is in that list.

## Privacy and data

- **Local by default:** Your chats, files, and memory stay on your machine. With a local model server, nothing leaves `localhost`.
- **Hardware detection:** the **Model server** card asks this computer which graphics card and how much memory it has — `nvidia-smi`, `rocm-smi` or the kernel's VRAM file, `sysctl` or `system_profiler` — so it can recommend a setup. It starts nothing, downloads nothing, stores nothing and sends nothing anywhere.
- **Network calls happen only when you ask:** Hosted model requests, DuckDuckGo web searches, `http_fetch` (when enabled), MCP connectors, manual update checks on GitHub, and one-time downloads from Hugging Face/GitHub if you enable Recall, spoken replies, or voice input.
- **Data location:** Your project files stay where you put them. App state, settings, and optional models live in `~/.config/Marimo Bot` on Linux (you can override the model path with `MARIMO_MODEL_DIR`).
- **Approvals:** A command, a save over a file that already exists, a move onto a name already taken, or any delete waits for your answer. A new file is written without asking. The chooser beside the composer changes this for one chat: **Read Only** hides the tools that change the Space or run a command and offers only connector tools the server marks read-only, **Space Write** is the default, and **Full Access** stops asking in that chat. A scheduled job never uses Full Access, and one that hits an approval stays paused with the request surviving a restart.
- **Tool switches:** Every built-in tool is a switch in Settings. A tool that is off is not offered to the model at all, rather than refused when the model proposes it. The first run's two grants are repeated in Settings as **Standard** and **Power user**: choosing one writes the whole list, and every switch stays there to tune.
- **Connector secrets:** A connector's secret is in your system keychain, except one you let a background job read; that one is stored in the app's data folder so the worker can read it.
- **The screen tree:** **Read the screen tree** sends the roles and accessible names of what is open — window titles, buttons, labels, the text of a document if the app publishes it — to the model that answers the turn. It is the same information a screen reader gets, from the same place, and it is why that tool asks before every read.
- **The browser:** a page a bot opens is fetched by this app directly, with the site's cookies in the app's own browser profile. What the page contains comes back to the model that answers the turn, and a click or a typed value goes to that site. Nothing is shared with your own browser's profile, and a login you make in this window is remembered in the app's data folder (both can be cleared with **Reset Marimo Bot**).
- **Pictures:** a prompt for **Draw a picture** goes to the provider the **Capabilities** row names, which may be a hosted one, even when the chat endpoint is this computer. The picture that comes back is written into the Space. Reading a picture is the same rule: it goes to the vision row when one is set, and to the model answering the turn otherwise.
- **Model routing:** If **Quick** or **Deep** names a hosted provider, a turn routed there sends the conversation to that provider, even when the active endpoint is this computer. A turn routed to this computer stays here. The **Custom routing** card and the chat's own chooser say which model answers, and nothing is routed by price.
- **Computer use:** A screenshot is whatever is on the screen — other apps, messages and notifications included. It goes to the model that answers the turn, and to that provider when the turn is routed there. Pictures are kept in `computer/` under the app's data folder, deleted with the conversation, and only the newest one is sent again on a later turn. The switch, the bot's tool grant and the approval card are three separate permissions.
- **Plugins:** A plugin’s hook or memory command runs on this computer with your permissions and can reach whatever that command reaches. A connector preset is only a suggestion until **Add** copies it into Connectors; then its secret and trust are the connector’s, not the plugin’s. The memory provider replaces the app’s files for every bot until you switch back; those files are not edited or deleted by switching.
- **Clean reset:** **Reset Marimo Bot** at the bottom of Settings wipes the app's config folder, downloaded voice/Recall models, and keys without touching your Space folders or your external model server files.

## Getting started

There is no public release binary yet. On Linux, it builds to a standalone AppImage. Windows and macOS installers are written but not built or tested end-to-end yet.

When you launch the app for the first time, a short setup wizard walks you through:

1. **Access level:** Choose **Regular** (everyday tools) or **Power setup** (adds file management, command execution, scheduled jobs, and bot handoffs). You can toggle individual tools anytime in Settings.
2. **Model connection:** Pick where the model runs — **This computer** for your own server, or a hosted provider — then point it at the address (`http://127.0.0.1:8080/v1` for llama.cpp) or paste the API key, and test the connection. With **This computer** chosen, the step also shows which MiniCPM setup fits this machine and the command to start it. The models the endpoint reports become choices you can click; anything else is still a typed name.
3. **Space and bots:** Keep the default `Marimo` folder or pick an existing project folder, and optionally set up a starter bot.

The wizard also asks what you want to do—files, the web, writing, code, bots, pictures or jobs. Those answers choose which steps appear and which starter bot is suggested; they grant no tools. **Continue** on the model step stays disabled until the endpoint answers, and **Set this up later** closes the flow so Settings can connect it. Every step has a Back button, so an earlier answer can be changed without starting over. The last step reviews the setup and links to Settings → **Custom routing**, where Quick, Standard and Deep can be given different models for different kinds of work.

Settings itself is four everyday areas — **Model server**, **Capabilities & computer use**, **Companion, voice & recall**, and **Bots & memory** — with the power-user cards (**Advanced / Harness**: Harness, Usage, Learning, Custom routing, Connectors, Plugins, Memory provider and Commands) folded into one at the bottom. The fold is layout, not a mode: every control is still on the one screen.

Once you're in, the sidebar holds your Bots and Spaces, `Ctrl+K` opens Recall, and closing the window leaves the app running in the system tray until you quit from there.

## Questions

### Do I need an account?

Not for the local setup. The model runs in a server you start on your own computer, with no account and no key to paste. A hosted provider needs the account and key that provider gives you.

### How big is the download?

The app downloads no chat model. It downloads Recall's search model (310 MB, or 865 MB with media search) only if you turn Recall on, the voice model (about 92 MB) only if you turn spoken replies on, and the voice-input model (about 158 MB) only if you turn voice input on. The chat model is whatever you loaded in your server, or whatever model you name at a hosted provider. Settings → **Model server** lists any old chat files from an earlier version so you can remove them.

### How much does a turn cost?

Whatever the endpoint charges, and only when the app knows the price. A hosted provider's listing supplies one when it publishes prices (OpenRouter does), and **Price for this model** in Settings → **Model server** supplies one for the providers that do not. Each answer shows what its turn cost when a price was known, and Settings → **Usage** totals today, seven days, thirty days and all time, by model and by conversation, with an all-bots total at the top and scheduled jobs counted separately.

A turn on this computer has no bill, so it is counted in tokens rather than dollars. A provider that reports no token counts shows no cost either, and a model with no price shows tokens only. All figures are US dollars per million tokens; nothing is converted between currencies.

### Can I use it without making a bot?

Yes. Marimo Bot is useful on its own, and bots are for work you repeat. The setup only offers the bot step when a goal asks for one, and the `+` beside Bots makes one later.

### Does it work offline?

Yes, with the local setup, when the server and the model are on this computer. No network is needed for a conversation, your files, memory, spoken replies after the voice model is downloaded, or voice input after its model is downloaded. A hosted provider needs a network connection. A web search, a page fetch, a connector and the update check need one too.

### Do I need a graphics card?

Not with the local setup: `llama.cpp` runs on the processor when it has no usable card, and the **Model server** card recommends the smaller setup for that case, with `-ngl 0`. With a card, the recommendation uses it — and always keeps 1 GB of VRAM back, so the window and the desktop compositor are not competing with the model. Which server and which flags run is still the server's setting, not this app's; the app only sends the request. Recall and voice input always run on the processor.

### How much memory does it need?

Whatever the model you loaded needs, plus what the server needs to run. The recommended 12 GB setup (MiniCPM5-15B-A2.5B at 4-bit, a 16,000-token window and the small vision server) holds about 10.3 GB, which leaves about 1.7 GB of a 12 GB card free after the 1 GB reserve. The 6–8 GB Compact Trio holds about 3.5 GB. A larger model or a larger window needs more; a machine with under 24 GB of RAM drops the MoE setup to an 8,000-token window. The app asks the server how much text it can hold and keeps a quarter back for the reply and the descriptions of the tools it may use. Voice input uses about 450 MB for a short clip, or about 1 GB at its 60-second cap, then unloads after five minutes.

### Where are my files?

Your Space files stay in the folder you chose. The app's own data is in its data folder, which on Linux is `~/.config/Marimo Bot`. Old chat files, Recall's model, the voice model and the voice-input model are under `model/` inside that folder unless `MARIMO_MODEL_DIR` points somewhere else. A hosted provider's key is under `secrets/` in that folder. The copies a turn keeps for **Undo** are under `checkpoints/` there, and deleting a conversation deletes its copies. The model your server loaded is wherever you keep it; the app never copies it.

### What happens when I close the window?

The app stays in the tray and a scheduled job keeps going, if **Keep jobs running when the app is closed** is on and the endpoint can answer: your local server is running, or the provider's key is readable by the background runner. You quit from the tray menu when you want it to stop.

### Can I change a bot later?

Yes. Settings has its Role, Persona, tools, Space and icon. The bot's history card, **Harness**, can also restore an earlier version of the bot's name, Role, Persona, tools, skills and connectors, along with how it runs. It leaves the model endpoint, the Space, the icon and memory alone.

### Does it send my work anywhere?

Only where you ask it to. A web search sends the query, a page fetch goes to the address it was given, and a connector receives what it is asked to do. The conversation itself, including this computer's date and time zone, goes to the model endpoint in Settings: a server on this computer in the local setup, or the hosted provider you chose. A spoken reply is made on this computer. Voice input records only while the microphone button is on, transcribes the audio on this computer, and sends only the finished text, and only if you send it.

If you set up **Quick** or **Deep** on a hosted provider, a turn that routes there goes to that provider even when the active endpoint is this computer. The **Custom routing** card names the provider; a turn routed to this computer stays here.

A **Look at the screen** result is a picture, and it goes to the model that answers the turn in the same way the words do. **Control the computer** runs this machine's input backend (`xdotool`, `ydotool` or `dotool`) and sends nothing itself.

**A plugin’s commands run on this computer.** A hook or memory provider may contact a service you configured, and a connector you added from a preset receives whatever its tools are asked to do. The app does not send anything to a plugin author.

Recall's download contacts Hugging Face for its model and GitHub for its search program. The voice model and the voice-input model each contact Hugging Face once, when you press their buttons. The update check contacts GitHub only when you press the button.

### What is still missing?

[Current limitations](#current-limitations) lists what is missing.

## Current limitations

- **Platform builds:** Only the Linux AppImage has been tested end-to-end. Windows and macOS installers are not built yet.
- **Updates:** No auto-updater yet. Settings can check GitHub for new releases, but downloading and installing is manual, and releases are not code-signed.
- **Local network servers:** Local mode only allows `localhost`/`127.0.0.1`/`::1` and has no API key field. To hit a `llama.cpp` server on another machine on your LAN, use the hosted/custom endpoint over HTTPS.
- **API dialect:** Hosted providers must speak the OpenAI chat-completions format (Anthropic and Gemini are accessed through their OpenAI-compatible endpoints).
- **Scheduled jobs:** Jobs are recurring only (no one-off timers yet). The background worker does not have a browser, so jobs that require web search only run while the main app window is open.
- **The accessibility tree needs Linux with it turned on.** **Read the screen tree** and its click work through the AT-SPI Python bindings and the desktop's own accessibility setting. Where that is missing, the tool answers with the package your distribution calls it and the **Look at the screen** + **Control the computer** pair is the fallback — so a desktop app can still be used by pixel, just less reliably.
- **The two-server split is manual, and a screenshot is not rerouted.** The app prints both `llama-server` commands and can point the pictures row at `:8081`, but it starts neither server. A picture you attach goes where **Capabilities** says; a screenshot a turn takes with **Look at the screen** goes to the chat model that answers that turn, so a text-only chat model needs **Read the screen tree** on Linux for GUI control.
- **A drawn picture is not shown in the conversation.** It is written into the Space and named in the answer, so the model cannot see what it made and a person has to open the file (or attach it) to look. A hosted picture maker is also billed by that provider, which the app cannot price.
- **Model routing is a rule, not a judge.** **Auto** picks from the message and the conversation — a picture, code, the work words, length, a token estimate, and whether the chat can write — rather than asking a model, so a turn can go to Quick when it needed more. The chooser beside the composer pins the right tier for a chat, and a turn that has started is never moved to a different model.
- **Computer control is Linux only.** X11 with `xdotool`, or either session with `ydotool` (its daemon must be running, and a scroll is Page Up or Page Down on the focused window) or `dotool`. Windows and macOS are refused with a sentence. Screen capture still works through Electron where the desktop allows it. The headless runner never has the driver, so a scheduled job cannot look or act.
- **Plugins are local folders, and their commands are not sandboxed.** There is no marketplace, no download and no update. A hook cannot change a tool’s arguments or add context to a prompt, only allow, block, deny or ask. One memory provider is active at a time, for the whole install.
- **Undo covers the file tools, for a while.** A turn's copies are kept for the last 20 of that conversation; a file edited since the turn is left alone, and a command's own writes cannot be known, so a turn that used `run_shell` cannot fully undo what it did.
- **Cost is only as good as the price.** A provider that reports no token counts shows no cost, a model with no price shows tokens only, and a price you set is not applied back to turns that already finished. The figures are US dollars per million tokens.
- **Voice languages:** Both spoken replies and voice input are English-only in this build. Voice input transcribes after you stop speaking (up to a 60-second cap), not live word-by-word.
- **Work in progress:** Discord integration is partially built but not exposed in the UI yet.

## Requirements

- **OS:** 64-bit Linux (tested), Windows, or macOS.
- **Memory:** Depends on your model. The recommended 12 GB setup (MiniCPM5-15B-A2.5B at 4-bit, a 16K window and the small vision server) holds about 10.3 GB of VRAM, and the app keeps 1 GB of the card free on top of that. The 6–8 GB Compact Trio holds about 3.5 GB; a CPU-only machine runs MiniCPM5-2B in about 1.6 GB of system RAM.
- **Disk space:** about 9 GB for the 15B MoE at 4-bit plus about 1.2 GB for the vision server; the Compact Trio is about 2.8 GB in total. Optional built-in features: Recall (310 MB text / 865 MB with media), spoken replies (~92 MB), voice input (~158 MB). An install from an older version keeps its leftover chat files until you remove them in Settings → **Model server**.
- **Hardware:** A GPU is recommended for local models, though `llama.cpp` can run on CPU; the **Model server** card reads this computer and recommends the setup that fits. A microphone is only needed for voice input.
- **The screen tree:** Linux with accessibility turned on and the AT-SPI Python bindings installed for your distribution.
- **Computer control:** A Linux session with `xdotool` (X11) or `ydotool`/`dotool` (either session, with `ydotool`'s daemon running). Screen capture alone needs no extra package.
- **Plugins:** Whatever a plugin’s own commands need — a Node.js or Python runtime, for example. The app supplies none of it.

## For developers

- Architecture, code layout, and build instructions: [TECHNICAL.md](./TECHNICAL.md)
- Conversation format specification: [docs/harness-v2.md](./docs/harness-v2.md)
- Connecting your own tool server, with a worked example: [docs/connectors.md](./docs/connectors.md)
- Working notes and project conventions: [AGENTS.md](./AGENTS.md)

## Where the ideas came from

Marimo Bot is not a fork of another agent. Its shape owes a debt to five projects, and design is all that travelled: no code, assets, models or skills from any of them are in this repository. The third-party software and downloaded models the app does use are listed in [NOTICE](./NOTICE).

| Project | What it showed |
| --- | --- |
| [PilotDeck](https://github.com/OpenBMB/PilotDeck) | A workspace as the unit: its own files, memory and skills, so parallel projects do not bleed into each other. Memory that can be read, corrected and rolled back. One agent core behind several front-ends, a switch for letting the bot use the computer, and a `plugin.json` that extends an install without changing its core. |
| [Claude Code Router](https://github.com/musistudio/claude-code-router) | Routing a request by what it is — ordinary, background, reasoning, long context — rather than sending everything to one model. |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent) | An agent that lives on the machine it was given, keeps what it learns across sessions, and writes down its own procedures as skills. |
| [OpenBot](https://github.com/CopilotKit/OpenBot) | A bot hosted by its owner, using the model and tools already on the machine instead of shipping its own. |
| [OpenMausBot](https://github.com/milind-soni/OpenMausBot) | A desktop bot that works inside a machine, rather than answering in a chat window. |

Marimo Bot is the version of those ideas that fits a local desktop: a model server on this computer, a folder the app is allowed to touch, and an approval in front of anything that writes or runs.

## Licence

Apache-2.0. See [LICENCE](./LICENCE) and [NOTICE](./NOTICE).
