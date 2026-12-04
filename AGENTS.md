# AGENTS.md — Marimo Bot

Working notes for anyone — human or agent — changing this repository. The
project's design decisions live in `TECHNICAL.md`, and the guide for people using
the app is `README.md`; this file is the shorter, blunter list of things that are
easy to get wrong and expensive to discover.

## What this is

A standalone, always-on desktop agent. A chat window and a floating companion,
an agent harness whose capabilities are opt-in, and a headless runner that keeps
scheduled jobs going while the app is closed. By default it answers with **an
OpenAI-compatible model server the person runs on the same computer** — llama.cpp
on `127.0.0.1:8080`, or anything else that speaks the API. The app does not ship,
download, start or stop that server; it probes it, discovers the model and window,
and sends each turn there. Settings → Model server can instead point a turn at a
**hosted provider** with an API key, and then that provider receives the
conversation; the local setup remains the default and the one with no account.
The folder it works in is what the user calls a **Space**. Marimo Bot is the
agent the person talks to; they also make **bots**, each with its own name,
instructions, tools and permissions. A chat can hold more than one of them,
and Marimo Bot can hand work to one. Recall downloads its own small embedding
model, spoken replies download a small voice model, and voice input downloads
a small speech-to-text model; nothing else does.

## Layout

```
packages/protocol   The typed contract: zod schemas for every IPC call, the
                    AgentUiEvent union, the model endpoint block and status,
                    cron, the profile and job documents, and the Role/Persona
                    seeds. No Electron, no Node, no React.
packages/agent      Everything ADK: the OpenAI-compatible client, tool set,
                    skills that compose the system instruction, the file-backed
                    memory and session stores, AgentHost, and the
                    document-version machinery. No Electron.
packages/runtime    The Electron-free half of the app proper: where files live,
                    secrets with the cipher injected, the jobs/profiles/
                    workspaces/settings/skills/proposals stores, the documents
                    service, the model-server probe, the recall supervisor,
                    installer and pins, the voice model's pins, installer,
                    front end and WAV engine, and voice input's pins, installer,
                    tokenizer and five-graph engine, and the hardware advisor's
                    probe and tier rules. Re-exports the version machinery it
                    uses.
apps/desktop        The Electron app: src/main (window, IPC, tray, adapters),
                    src/preload (the sandboxed bridge), src/runner (the headless
                    job runner), src/renderer (React), src/shared.
```

**The dependency rule that matters:** `packages/*` import nothing from Electron.
That is what lets the same agent core run in the window and in the headless
runner, which is the same binary started as plain Node. Adding
`import {app} from 'electron'` to a package breaks the background service,
quietly, at boot rather than at build time.

## The invariants

Each of these is silent when it breaks. That is the whole reason they are listed.

1. **One turn at a time, and the conversation on disk is the state machine.** A
   paused turn's pending calls are derived from the stored thread, never held in
   memory — that is what lets a reloaded window answer a card, and a restarted
   process lose a typing animation rather than a conversation.
2. **A gate is live only in the newest invocation.** A resume is a new turn
   carrying the confirmation. `pendingGatesIn` tracks the newest invocation rather
   than looking for unanswered calls anywhere — get this wrong and a card the user
   walked away from comes back on every reload.
3. **Every tool call gets an answer.** An assistant message with tool calls must
   be followed by one result per call or the engine refuses the whole request —
   on that turn _and every later turn of that conversation_.
4. **Reasoning is replayed.** A reasoning model rejects a tool-carrying turn whose
   `reasoning_content` is missing from a later request. It is not decoration.
   This build does not ask for a thinking mode, but the model server is whatever
   the person loaded: a thought part that did arrive is preserved and replayed.
5. **Gated means gated in code, not in the prompt.** Whether a call pauses the
   turn is decided before the tool is offered to the model.
6. **A refused path is refused after resolution.** `..`, an absolute path outside
   the workspace, and a symlink that leaves it are one refusal.
7. **Truncation is visible.** A capped tool result says so, so the model knows
   there is more rather than believing it read everything.
8. **Secrets never cross to the renderer.** Settings report whether a connector's
   secret or a hosted provider's key is _set_, never its value — and there is a
   test that walks the payload rather than trusting one call site.
9. **A capability the user turned off is absent, not discouraged.** An ungranted
   connector is missing from the tool list rather than refused when the model
   proposes it.
10. **One turn at a time holds across processes.** The app and the runner are
    serialised by a lock, not by hope.
11. **Unattended means unapproved stays unapproved.** A headless run never
    answers its own approval gate.
12. **A newer document is never overwritten.** See "Documents" below.
13. **The app and the runner resolve the same user-data directory.** When they do
    not, nothing errors: the window writes one `jobs.json`, the service reads
    another, finds nothing due, and exits 0. Recall's model directory is the
    second half of the same fact and is resolved by the same `modelDir` helper:
    under `userData/model/`, or wherever `MARIMO_MODEL_DIR` points. The chat
    model is not a directory any more; it is the endpoint in settings. The folder
    was `Marimo Agent` for the whole life of the app called Marimo, so the rename is
    `adoptFormerUserDataDir` in `shared/product.ts`, called by both entry points.
14. **An MCP server's tools cannot take a built-in name.** The reserved set is
    every built-in name _before_ the profile filter — a tool the profile has
    switched off still owns its name.
15. **A turn that says nothing is a failure, not an answer.** A small model can
    end a turn with reasoning in `thought` parts, no content and no tool call.
    `drive` treats a turn with no visible text and no pending gate as broken: it
    asks once more with the model's own reasoning handed back, stores the reply,
    and reports `turn.failed` if that is empty too. The rescue shares the turn's
    clock and its Stop: it cannot hold the one-turn lock open, and a reply that
    lands after either is discarded rather than stored.
16. **The secrets are a connector's and a hosted provider's key, and the runner
    must be able to read each one.** The headless runner has no `app`, therefore
    no `safeStorage`, so a secret is stored readable only when the user ticks that
    connector's or that provider's "let the background runner read it" box.
    `keysReadableIn` answers for the active model endpoint and every enabled
    connector together. The local endpoint is still a loopback address the
    settings schema validates and takes no key; a hosted provider's key is one
    file under `secrets/`, and its value never crosses to the renderer.
17. **A model is a pair, and the live endpoint settles it.**
    `{provider, model}` is what a turn records and what a harness version
    freezes; the provider is `local` or one of the hosted catalogue's ids. A local
    turn probes the address in settings per turn and gets the model and window
    back. A hosted turn reads its address and model from settings and its key
    from the secret store, because the address is stable and a `GET /models`
    before every answer is traffic nobody asked for; it probes only when the
    model name is blank. A stored pair
    is history; a resume resolves again rather than replaying an address that may
    be dead. A picture is still an `image_url` part on the same request; whether
    the endpoint can see it depends on the local projector, or on the provider's
    model.
18. **A delegation is a tool call in the same conversation.** `ask_agent` builds
    the helper over the parent's session service and session id — never
    `this.host(childProfileId)`. Depth is one by construction. A helper's gate is
    answered from the parent's card, and the parent's tool sends ADK the
    confirmation for the child's call rather than telling the child the news and
    asking it to redo the work. The name is matched the way it is spoken — case,
    a leading "the", a trailing "bot" or "agent" — because a model asked for "the
    Fern bot" was refused, while an exact name still wins and a name two bots
    share is refused with the roster.
19. **ADK ends the invocation at a gate, so a tool cannot wait inside one.** The
    helper parking on an approval ends _its_ invocation, and a parent tool that
    sat waiting would leave the model's own call unanswered. `ask_agent` raises a
    card of its own with `requestConfirmation`, and the click resumes _it_.
20. **An editor write is refused against a stale revision, and the draft is
    kept.** A write carries the revision it was based on — size and modification
    time — and a mismatch writes _nothing_ and answers with what is on disk now.
    A missing parent folder is never created, and a write over the read cap is
    refused.
21. **A Space's documents are the folder's files, not a second copy.** The
    library lists every regular file, hidden ones included, and every folder its
    walk entered — an empty folder is what makes **New folder** a visible
    result. The editor opens the UTF-8 text ones. A picture is opened in the
    viewer through the same `marimo-asset://` URL the transcript uses: it is
    shown, not read as text.
    `.marimo/` and `.git/` are skipped. Any other file that is not UTF-8 text is
    listed and refused when opened, never decoded into a string and saved back as
    damage. `createFolder` is the one path that makes a directory, the levels its
    path names included, because that is what the person asked for; a file write
    still never invents one. The caps (500 files, eight levels, one megabyte) say
    when they stopped rather than answering as if the folder ended there.
22. **A prompt must not advertise a capability the profile does not have.** The
    tool list and the prompt agree, or the model narrates a capability it was
    never given. The `# Tools you have` block is built from the definitions the
    driver actually wraps, not from `tools.grants`, so a grant with no Space or
    service behind it is absent from both. `DEFAULT_AGENT_ROLE` /
    `DEFAULT_AGENT_PERSONA` are the agent the person talks to; `botRoleFor(name, template)` / `botPersonaFor(template)` are a bot. The starter roles name no
    tool; the capability skills follow the grant.
23. **A skill is advertised, not carried, and its grant is the switch.**
    `userData/skills/<name>/SKILL.md` prints its name and one line in the prompt;
    `load_skill` reads the body when a task matches. `enabledSkills` is the one
    grant and three things read it — the prompt, the library behind `load_skill`,
    and the Settings switches. The reader is offered whenever the skill library
    exists, not when the profile lists `load_skill`: there is no such switch, and
    requiring one made the reader unreachable while the prompt kept advertising
    the skill. A grant change is not a reason to drop a host.
24. **The app starts no chat model.** The local server is the person's process,
    and a hosted provider is somebody else's. `ModelServer` in
    `packages/runtime/src/model-server.ts` probes the chosen endpoint and answers
    where a turn goes; nothing downloads weights, picks a port, spawns an engine,
    sleeps it or writes a pid file. The model-shaped child process is recall's
    own engine under `LocalModelService`; computer use starts the input
    backend it probed — `xdotool`, `ydotool` or `dotool` — for an approved
    action, and a plugin's declared command will run only when that
    plugin is enabled (invariant 34). A probe is a read: `resolve()` for a local
    turn or one with routing off, `resolvePair()` for a routed candidate,
    `status()` cached for the badge, and a watcher that emits only when
    something the person can see changed. `poll()` refreshes a local server and
    returns the cached answer for a hosted one, so the app does not call a
    provider every twenty seconds for a status nobody requested. Speech is not a
    chat model: the voice and voice-input models are downloaded, verified and run
    inside the main process, and no turn is ever sent to either.
25. **A download is verified before it is used, and a marker is not a hint.**
    Recall's installer, the voice model's installer and the voice-input model's
    installer check every file against a pinned SHA-256 and write their marker
    only when all of them are in place; `installLocalModel` is gone with the
    chat model. The engine carries its own
    `.pinned` marker, so a build that moves to a new llama.cpp tag replaces the
    binary instead of running the old one. A half-written file is never loaded.
26. **Tool calls depend on the server's chat template, and the app cannot patch
    one it did not start.** `--jinja` or a model whose own template renders
    `tool_calls` is the person's setup. The probe reads `/props.chat_template_caps`
    first and the template text only as a fallback, and reports `tools: false` as
    a warning rather than a refusal: on the Model server card, at the first run
    (where the button reads **Continue without tools**) and on the composer
    badge, because a green dot over a bot that cannot touch a file is the failure
    this warning exists to prevent. The app's old template asset and
    `localModelArgs` are gone with the engine they configured. The warning is
    local-only: `/props` is llama.cpp's endpoint, and a hosted provider's tool
    support is the provider's and the model's. A turn that gets prose where a
    call was wanted is a model choice to fix, not a prompt bug: use a model whose
    template renders tools.
27. **A false file-tool denial is corrected in the prompt, never in the log.** A
    replayed assistant message that says it cannot edit files is replaced with a
    user-role correction when the turn actually offers `write_file`; the stored
    message stays what the person saw. When that denial is the last thing said,
    the turn also carries a short ephemeral note beside the question, because a
    small model copies its own last answer and the correction has to be in the
    person's voice to break the pattern. The note names only `write_file` and
    never the whole tool list: sent on every turn, the list was read back to the
    person as "the tools available in this turn are…".
28. **A spoken reply is made locally, and only the surface that asked hears it.**
    The voice model is a 92 MB opt-in download under `model/tts/`: the ONNX graph,
    the English voice pack, the vocabulary, the catalogue and the CMU fallback.
    One ORT session in the main process serves both windows, serialised and
    unloaded after five quiet minutes. A reply is split at sentence boundaries
    and streamed as `speech.audio` chunks, so the first sentence plays while the
    next is synthesised; a stop cancels the utterance at the host and the
    renderer stops every scheduled source, and a decode in flight cannot leak a
    chunk afterwards. `turn.completed` carries the origin (`window`, `pet` or `voice`) so
    exactly that surface speaks; a job or a Discord turn has no origin and stays
    silent. A `voice` turn is the one surface allowed a preamble: its instruction
    asks for one short clause naming the action before the first tool call, and
    the renderer speaks that clause when the call starts (`speech-plan.ts`) and
    drops it from the answer if the model wrote both in one message
    (`voice-sentences.ts`). Every other surface's block still forbids it. The renderer's `toSpeech` strips markdown, code, JSON, stack traces
    and tables and shortens paths; the front end expands camel/snake/kebab/path
    identifiers, spells short acronyms, and falls back to a rule-based English G2P
    rather than dropping an unknown word. `speech.answerLength` defaults to
    `brief`, `speech.speed` is the model's speed tensor (0.5–2.0), and a bot may
    override voice and speed. `speech.speak` is one utterance; a message's Speak
    button works with auto-read off, and **Remove voice model…** deletes the
    files only while speech is off. The text front end is the pure-TypeScript
    misaki port plus CMU and the rule fallback — **not espeak-ng**, which is
    GPLv3. This build speaks English (11 of the model's 118 voices); another
    language is a frontend, not a label. Settings is version 15: version 6 added
    `speed`, version 7 added the `listen` block for voice input, version 8 added
    hosted providers and one config per endpoint, version 9 added model
    routing and the price list, both off by default, version 10 added the
    routing rules and the long-context threshold, version 11 added the
    computer-use switch, off, version 12 added the plugin switches and the
    memory-provider choice, both off/empty, and version 13 added the
    always-listening session, off, with its wake phrase and follow-up window,
    version 14 added the spoken-approval choice, defaulted to the recoverable
    tools only, and version 15 added the capability rows — both absent — and the
    `voice` routing rule, set to Standard so it does not fire.

29. **Voice input is CPU-only, one surface owns the microphone, and the model is
    a verified download.** The five pinned graphs live under
    `model/listen/small/`; `listen-host.ts` is the only place ORT loads them and
    the runner never imports it. A renderer claims the microphone through
    `listen.beginCapture`; the main process grants one lease at a time, calls
    `SpeechHost.stopAll()` on the grant, and releases the lease on transcribe or
    cancel with a 70-second safety timer. The renderer resamples to 16 kHz mono,
    the runtime pads to the model's 80-sample frame and caps the clip at 60
    seconds, and every `MediaStreamTrack` is stopped when recording ends. A
    transcript whose clip id is stale is dropped before it reaches a composer.
    The model is English-only, MIT-licensed, and uses no GPU memory.
    **A session is the same lease with a different ending.** `beginSession` is
    granted only when `listen.alwaysListen` is on, and it is kept alive by a ping
    every third of its `idleMs` rather than released by a transcription:
    `transcribeSegment` decodes many utterances under one token and leaves the
    lease alone, and the host takes it back when a ping stops. A tokenless
    `listen.cancel` never ends a session — a window that lost its token must not
    stop the companion's microphone — only that token, or the switch turning off,
    does. The segmenter ends an utterance, not a timer; the 15-second cap is the
    guard, and a clip below the decoder's floor is dropped rather than raised.
    **A spoken turn is answered by the companion, and a stop word ends the
    conversation.** `speaksOnSurface` in `speech-plan.ts` is the rule: the pet
    speaks `pet` *and* `voice`, the window speaks only `window`, and an absent
    origin speaks nowhere. Comparing the origin to one surface's name is what
    left a spoken turn silent while the same turn typed with the microphone
    button was read aloud. `STOP_PHRASES` is exported so the Settings card prints
    exactly the words the matcher honours. **A stop word ends the conversation,
    not the feature:** it clears the follow-up window and nothing else, so the
    microphone and the switch stay on and the next sentence has to name the app.
    Cancelling the session or writing `listen.alwaysListen: false` both make the
    person do by hand what "say the phrase again" already means.
    **Half-duplex against the reply, and a floor on what counts as speech.**
    There is no echo cancellation, so the session is muted — blocks dropped and
    the utterance in hand abandoned — while a *reply is read aloud*, which is the
    only moment the app is making noise. Muting the whole turn as well lost the
    second half of a long answer: a thinking pause ends the utterance, the turn
    starts, and the rest arrives during it. A transcript that lands mid-turn is
    therefore held (at most three) and sent when the turn ends, one per turn,
    because a send starts the turn that the next held sentence waits on.
    `minVoicedMs` (250 ms of genuinely voiced audio, not clip length) is what
    stops one block of room noise plus the pre-roll becoming a decoder input: a model asked to transcribe silence
    answers with what a transcript usually ends with, and `SILENCE_ARTIFACTS`
    drops the phrase-less remainder — "Thank you." is the commonest — before it
    can arm the follow-up window that produced it.

30. **A routed turn's frozen pair is the pair that answered, and failover
    happens before the turn starts.** The router resolves a candidate with a
    pre-turn check — a local probe, or a hosted `/models` list — and only then
    does the engine write `turn.started`; a candidate that refused is skipped
    and named in the sentence when every one did. There is no mid-turn swap: the
    pair is in the harness hash, a reasoning model's replayed content is not
    portable to another provider, and a resume resolves the pair the pending
    turn froze rather than choosing again. A chat's pin lives on the session
    index, not in the profile, and Auto is a deterministic rule rather than a
    second model's judgement. The rules choose a *tier* — picture, planning,
    long context, short question, background — and the tiers are still the only
    place a model is named. A rule set to Standard does not fire; a long-context
    decision uses the four-characters-per-token estimate of the replayed
    conversation, not the provider's token count, and the reason says so. The
    background rule is what lets a Deep turn hand work to a Quick helper. **A
    capability is the same kind of rule**, in `settings.capabilities`: `vision`
    absent means the model answering the turn and `image` absent means no tool at
    all, `resolveCapability` proves a row before the turn with the same probe, and
    a row that refuses resolves to nothing rather than to a broken endpoint. A
    capability borrows its address and key from the provider config, so there is
    one place an address lives and one place **Test connection** proves it.

31. **A turn's price is frozen with it, and its cost is the sum of its
    requests.** `turn.started` records the price and `turn.completed` the cost in
    integer micro-dollars; usage is added across every model request in the turn
    rather than replaced by the last one, and a failed or stopped turn keeps the
    tokens it managed to report. A resumed turn uses the price its opening froze,
    so editing the price list changes the next turn and never rewrites history.
    The Usage card scans the logs and counts "no tokens reported" and "no price"
    as two different unknowns; neither is zero.

32. **A checkpoint is a copy taken before the tool, and undo refuses a file that
    changed since.** The four file tools ask the store for a copy before they
    mutate; `run_shell` only records that a command ran. Each entry keeps the
    hash the tool left — or "absent" for a delete — so undo restores in reverse
    order and leaves a file that has changed since alone, by name. Copies live
    under `userData/checkpoints/<session>/<turn>/`, are kept for the last 20
    turns and a session byte cap, and go with the conversation and with Reset. A
    store failure never fails a tool: no Undo row is a smaller loss than
    refusing a write the person approved. A helper's writes belong to the parent
    turn.

33. **Computer use is a switch, a grant and a card, and the picture is the
    coordinate system.** `settings.computer.enabled` makes the two tools exist;
    the profile's grant makes them offerable; `look_at_screen` and
    `control_computer` both carry `gate: 'always'`, so the card is the
    permission. A Read Only chat may look but not act, Full Access removes the
    card but not the switch or the grant, and the headless runner never has the
    driver. A screenshot is stored under `userData/computer/<session>/<turn>/`,
    only the newest one is replayed, and `control_computer` takes pixels from
    that picture — never screen pixels the model cannot see. Input is
    a probed backend: `xdotool` on X11, `ydotool` or `dotool` on either
    session, because the last two write to `/dev/uinput` and an XTEST click
    reaches no native Wayland window. A backend is offered only after a
    harmless probe answered (`which`, `ydotool debug`, or `dotool` with empty
    stdin), never assumed from the session type; `ydotool` 1.0 cannot send a
    wheel, so a scroll becomes Page Up or Page Down through `key` and the
    result says the window with keyboard focus scrolled. An unavailable driver
    is a sentence in the card and in
    the tool result, not a silent no-op, and the sentence names the package
    for the person's own distribution and platform. Deleting the conversation
    deletes its pictures. **The accessibility tree is the same three layers',
    differently spelled:** `desktop_tree` is a core definition,
    `requiresA11y`, present wherever there is a window and absent in the runner;
    `gate: 'always'` on both its actions, because the tree is the person's
    screen. `DesktopA11y` shells out to `python3` + `pyatspi` rather than raw
    D-Bus — a recursive `gdbus` walk is one spawn per property and times out —
    with the scripts passed as argv and no shell. `normaliseTree` is pure and
    fixture-tested in `apps/desktop/tests/a11y.test.ts`, because the shape
    `pyatspi` reports cannot be checked without a live session: a node with no
    role, no name and no children is dropped as a layout box, the depth is
    capped, and what was cut is printed as cut. A machine without `pyatspi` is a
    sentence telling the person what to install, not a vanished tool. **The
    ports have to reach the turn, not just the facade:** `browser`, `a11y` and
    `image` travel from `AgentRuntime` through `HarnessRuntimeOptions` into
    `turnToolPorts`, and a service the constructor does not declare is silently
    dropped by object spread. That is how this build shipped with the switch
    visible and the tool absent; the catalogue/turn parity test in
    `packages/agent/src/tools/index.test.ts` is the guard.

34. **The browser is the app's own window, and every action is a card.** `browser`
    is a core definition beside the computer tools, `requiresBrowser`, and it is
    offered only where a `BrowserPort` exists — the window, never the runner,
    which has no page to drive and nobody watching it. Its partition is
    `persist:marimo-browser` under the app's data folder, so a login survives a
    restart and nothing is shared with the person's own browser. `open` is http
    and https only: a `file://` URL would let a turn read the disk
    the app can read, which is not what the tool is for. Every action carries
    `gate: 'always'`, including a read, because reading a page is reaching the
    internet on the person's behalf. One action at a time through a queue: two
    turns driving one page interleave clicks nobody asked for. **`close` is an
    action, not shutdown:** it destroys the window and leaves the service able
    to open another, because a person who closed it once still expects the next
    request to work. `type` finds a field by its label, placeholder or name and
    only then by selector, because `read` shows page text rather than markup.

35. **A plugin is a folder the app reads, never code it imports.** The manifest
    lives at `userData/plugins/<name>/plugin.json`, and the folder name and the
    manifest name have to agree. `PluginStore` lists malformed and future
    manifests with their problem instead of skipping them; `PluginHost` answers
    only for the names in `settings.plugins.enabled`. Its four contributions
    reuse existing paths: a connector preset is added through the Connectors
    card (trust and secret stay the connector's), a skill is read-only from the
    plugin's `skills/` and merged after the person's own, hooks are commands,
    and one memory provider is a command. Every command runs with no shell, the
    plugin folder as its working directory, a bounded timeout, and the person's
    permissions. A plugin cannot grant a tool, write a profile, answer an
    approval or remove a gate.

36. **A hook may make a turn more careful, never less.** `UserPromptSubmit` may
    allow or block; `PreToolUse` may allow, deny or ask; `PostToolUse` only
    observes. A tool hook is skipped on a resume because the person already
    answered the card this call waited on, and its `ask` is suppressed in a
    Full Access chat while its `deny` still applies. A prompt hook that cannot
    answer is logged and the turn continues; a tool hook that cannot answer
    denies the call; a post hook that cannot answer is ignored. A hook never
    changes a tool's arguments or adds context to a prompt.

37. **A memory provider is a deliberate replacement, and the files stay.**
    `settings.memoryProvider` names one enabled plugin with a memory command;
    `MemoryLike` is the narrow surface the turn, its tools and the review use.
    The provider answers `read`, `update`, `prune`, `forget` and optionally
    `provenance` over JSON, and the app does not parse its document. While it is
    selected the built-in `memory.md` files are not read or written; switching
    back, or switching the plugin off, restores them exactly. A provider that
    cannot answer is a sentence in the tool or the card, not a reason to rewrite
    memory.

38. **A personal workflow is an extension, not a capability.** The app is
    universal, so a dashboard, a task board or a tracker somebody runs on their
    own machine is a tool server they connect through MCP — optionally prefilled
    by a plugin's connector preset and taught by a skill — and never a store, a
    schema or a card in this repository. The core grows switches, not
    integrations; the desk this build once carried was dead code advertised in
    the settings schema and in the guide, and that is the failure this rule
    exists to prevent.

39. **A spoken yes answers only for a tool whose effect the turn kept a copy of.**
    `speech.approval` is the switch (`safe` by default, `never` for somebody who
    wants a word to approve nothing), and `VOICE_APPROVAL_TOOLS` — `write_file`
    over an existing file and `move_file` onto a taken name — is the list. It is
    a list rather than a rule about harm because a new tool is unsafe by voice
    until somebody names it and can say why the copy makes it recoverable: every
    connector's `mcp_*` tool is therefore out, and so are `delete_file`,
    `run_shell` and `control_computer`. `voice-decision.ts` is deliberately
    narrow — a short unqualified yes or no, anything longer is `unclear` and does
    nothing — the window checks the list so the answer can say "that one needs the
    button", and `AgentService.approve` checks it again and fails closed, because
    a sentence is not a permission. A scheduled job has no voice origin, and Full
    Access asks nothing anywhere.

40. **A hardware recommendation never spends the last gigabyte.** The Model
    server card cannot choose the weights a person runs, so it reads the machine
    instead: `nvidia-smi` on Linux and Windows, `rocm-smi` or the sysfs VRAM file
    after it, and `sysctl` plus `system_profiler` on macOS, where 70% of unified
    memory is the GPU budget. Every probe runs without a shell, with a short
    timeout, and is allowed to be missing — a machine whose tools do not answer
    is a CPU-only machine, never an error, and a card smaller than the headroom
    alone counts as no card. `safeVramBudgetMb` is `max(0, effectiveVramMb −
    1024)`, the tier is chosen from that budget and never from the raw total, and
    the recommendation detection chose always estimates at or below it: that is
    the same statement as the compositor and Electron keeping their gigabyte.
    The app still starts no server and writes no setting — the report is text and
    a copy button, and the second port is the existing `openai_completions` entry
    rather than a new config field. Detection stores and sends nothing.

## Documents

Every file the app owns carries a `version` and is read through
`readVersionedDocument` in `@marimo/runtime`:

- **Older** → upgraded step by step by a declared migration.
- **Current** → used.
- **Newer** → refused, and the file is left untouched.
- **Unreadable** → the _reader_ decides. `load()` is lenient so the window still
  opens; `loadChecked()` reports the reason so the runner can exit non-zero; and
  `mutate()` moves an unreadable file aside (`.unreadable`) before writing.

The rule behind all of it: **a lenient read plus a write is how a user's data
disappears.** If you add a store that reads leniently, its write path must call
`assertWritable` or quarantine first.

`migrations.ts` lives in `packages/agent` rather than `packages/runtime`, because
the conversation index needs it and the dependency runs one way. `runtime`
re-exports it.

**Every document is covered**, and an audit is the only way to know that: the
session index was the last one missing the guard, and its lenient read plus an
unguarded write meant a corrupt index became an empty one on the very next
message — every conversation gone from the sidebar. When you add a store, add it
to that list.

**A Space's documents are the other kind of file, and the guard points the other
way.** A document in a Space is the user's own file that the app only visits, so
it carries no version and is never migrated — what the write path carries instead
is the revision it read, and a mismatch is a refusal rather than a repair
(invariant 20). `documents.ts` owns no second path checker: every path arrives
through `resolveInsideWorkspace`, the guard the agent's own file tools use.

**Memory is the one document that is not versioned, and there are two of them.**
`memory.md` is plain markdown a user edits by hand, so a version field would be a
lie about a file the app does not own; the split between the person's half (under
user data) and the folder's half is by _layer_, and which layer goes where is
`scopeForSection` in `sections.ts`. A store built without `personMemoryRoot` is
exactly the old one-file store.

**A bot's uploaded icon is an app-owned file that is not a document.** It is one
PNG under `userData/avatars/`, served to the sandboxed renderer through the
`marimo-asset` scheme. A malformed icon costs the picture, not the bot.

**There is one settings screen, and it is not a mode.** Do not add a setting that
decides which settings exist; if a control is worth having, put it on the one
screen. The screen is grouped into four areas — Model server; Capabilities &
computer use; Companion, voice & recall; Bots & memory — with the harness cards
(Harness, Usage, Learning, Custom routing, Connectors, Plugins, Memory provider,
Commands) under one **Advanced / Harness** fold. That fold is layout, not the
removed simple/power switch: every control is still on the one screen, the fold's
open state is stored in `expandedSections` like a card's, and a new card belongs
in one of the four areas unless it is genuinely power-user plumbing, in which
case it goes under the fold.

**Jobs are set in a conversation and read in Settings.** The **Jobs** card lists
every bot's jobs, cross-bot on purpose: a job belongs to the bot that was asked
to make it, and the person should not have to remember which chat that was. The
main process joins the stored job to the bot's name and the conversation's
title, because the window has no honest answer for an id that no longer
resolves. Pause, resume and delete go through the same `JobStore` patch rules as
`update_job` and `delete_job`, and every write calls `scheduler.sync()` and emits
`job.changed`. A draft — the placeholder a "New job" leaves before a
conversation names it — is not listed: there is no instruction and no chosen
schedule to show.

**The two control choices are not that switch back.** Standard and Power user are
pre-built `enabledTools` grants: the first run asks the question as **Regular** or
**Power setup**, Settings repeats it as Standard and Power user, choosing one
writes the same grant the switches show, and every switch stays on the one
screen. Power is the one preset that grants `run_shell` and `delete_file`,
because the person is explicitly choosing full control there; the gates that ask
before a command and before a delete are unchanged, and `request_tool` still
refuses both.

**The approval mode is a ceiling for one chat, and it is not a third grant.** The
chooser beside the composer writes `permission` on the session index — `read-only`,
`workspace-write` (stored as absence, the default) or `full-access`. `read-only`
keeps the profile's grant whole in the spec — a harness restore must not take a
bot's write tools away — and removes `write_file`, `move_file`, `rename_file`,
`delete_file` and `run_shell` from what the turn offers; the prompt's guidance is
built from that offered list, while memory, jobs, skills and connectors are
untouched. `full-access` removes every approval card, including a tool
definition's own gate, but only for tools the profile already grants. A
scheduled job passes `unattended`, and
`prepare` refuses `full-access` there while keeping a narrower mode: invariant 11
outranks the setting. The mode is in the frozen spec, so a turn's hash answers
what it ran under; it is optional in the stored schema so older harness records
keep their hashes. A mode change waits while a turn or a card is live, because
that turn already resolved its tools.

**Deleting is one file, and the turn's copy is the undo.** `delete_file` takes
no folder and no recursive flag, and `unlink` is the whole implementation — the
file system has no bin, so what makes a delete recoverable is the copy the turn
took before the call (invariant 32). `move_file` is the rename for the same
reason: without it a model asked to rename writes a copy and leaves the
original. A move asks only when a file is already at the target, since that is
the case it replaces.

**Renaming has its own switch, and it is the narrower one.** `rename_file` takes a
`path` and a `name`, keeps the file in the folder it was already in, and refuses a
name that is taken rather than replacing what is there. That refusal is why it
carries no gate: it has nothing to warn about, and a card on it would only train
the person to click through the one on `delete_file`. It is off by default, so it
sits in the Settings group that says so; `capable` grants it beside `move_file`,
and Standard grants neither, so a person who wants tidying without granting a
replacement has a switch that is exactly that. The prompt names whichever of the
two the turn has, never both on the assumption of the other — a rename rule
naming a tool the turn was not given is a call the model cannot make.

**The goals after the direction are a plan, not a grant.** They are held in the
renderer and never written; they choose which steps appear (a bot step, the
pictures row, the jobs step), the suggested starter role, and nothing about
tools. Writing and coding are available on Regular because the
Writer or Coder bot carries `write_file` on its own profile; only scheduling is
Power-only, and a disabled goal is drawn with a switch to Power rather than
silently changing the grant.

## Models

The contract is `packages/protocol/src/model-server.ts` — the settings block, the
two URL rules, the status the card draws and the leftover enum — the catalogue is
`packages/protocol/src/providers.ts`, the key-versus-billing reading of a refusal
is `packages/protocol/src/provider-failure.ts`, and the probe is
`packages/runtime/src/model-server.ts`.

The block is `{active, configs}`. `active` names the endpoint a turn uses;
`configs` holds one `{url, model, contextTokens, keyStorage}` per endpoint, so
trying a provider and coming back does not cost the local address somebody typed.
`local` is first and is what a fresh install and a version 7 file migrate to.
`model` blank means the first model the endpoint reports; `contextTokens` is the
fallback window.

There are two address rules. The local endpoint is loopback-only: `localhost`, a
`127.*` literal or `[::1]`, a blank path becoming `/v1` and a missing scheme
becoming `http://`. A hosted endpoint accepts `https` anywhere and plain `http`
only on loopback, so a bearer token is never sent over the network in the clear.
The generic `openai_completions` entry may be saved blank — the choice survives
until a person types where it points — and the probe refuses it with a sentence
rather than switching the block back to local.

The probe reads `GET /models` and, for the local endpoint only, `/props`
(`default_generation_settings.n_ctx`, `chat_template`, `chat_template_caps` and
`modalities`). The status says which endpoint it is about, which source supplied
the window, whether the local template can render tool calls, and whether the
server reports vision. A model listing's `max_model_len` is the second source for
the window. A hosted provider has no `/props`: its model list is the source for
the model and, when it reports one, the window. `workContextTokens` keeps a
quarter back for the reply and the tool schemas.

The catalogue carries the facts the transport must not invent: `requiresApiKey`,
and `streamUsage`, because Gemini's and Anthropic's compatibility layers may
reject `stream_options.include_usage` rather than ignore it. The local endpoint
takes no key. A server started with `--api-key` is refused with a sentence rather
than sent an empty credential; that is a local-only gap. A provider's key is one
file per provider under `secrets/`, written encrypted unless the person lets the
background runner read that key, and read by the main process with `safeStorage`
and by the runner without it. The payload carries the key's state, never its
value. The app polls a hosted provider only at launch, from **Test connection**,
or from a turn with no model named.

The configuration the guide recommends — and the one the Model server card prints
— is llama.cpp with OpenBMB's MiniCPM5-15B-A2.5B MoE (`Q4_K_M`, about 8.8 GB of
weights) at a 16K window with flash attention and a q8 KV cache, and the Compact
Trio (MiniCPM5-2B plus MiniCPM-V 4.7 1B) for a 6–8 GB card. It is a
recommendation, not a catalogue: the app still ships, downloads and selects no
chat model, and the tier a machine gets is computed from what it reports rather
than hardcoded for one developer's card. The catalogue, the size estimates and
the commands live in `packages/runtime/src/hardware-advisor.ts`; the README's
Model setup section, its memory answers and Requirements all say what that file
says, so changing the recommendation is one commit across all of them.

Settings → Model server owns the source, the address, the model, the fallback
window, the key and its storage consent, **Test connection**, the hardware
advisor and the cleanup list for the old Qwen, engine and LFM3 directories. The
composer's badge reports the state and opens that card. The first run owns the
required connection: Continue waits for a test that answers, and its server step
draws the compact advisor. Do not bring back a downloaded chat-model catalogue, a
task picker, a download, a sleep button or an engine switch. The endpoint
catalogue is a list of addresses and keys, not weights.

Recall, the spoken-replies voice model and the voice-input model are the models
the app downloads. Recall's pins are in
`packages/runtime/src/local-model/pins.ts`; its engine and weights live under
`model/recall/`. The voice model's pins are in
`packages/runtime/src/speech/pins.ts`; its five files live under `model/tts/`.
The voice-input model's pins are in `packages/runtime/src/listen/pins.ts`; its
seven files live under `model/listen/small/`.
`MARIMO_MODEL_DIR` points a checkout or a live run at a directory laid out the
way all three expect:

```
model/
  recall/
    engine/llama-server
    embeddinggemma-2-Q8_0.gguf
    mmproj-Q8_0.gguf
  tts/
    kitten_tts_2_mini.onnx
    voices_en.npz
    vocab.json
    config.json
    cmu_misaki_us.json
    .installed.json
  listen/
    small/
      frontend.ort
      encoder.ort
      adapter.ort
      cross_kv.ort
      decoder_kv.ort
      tokenizer.bin
      streaming_config.json
      .installed.json
```

The two live tests under `packages/runtime/src/recall/` use the recall layout.
The chat model's live check is `scripts/e2e.mjs`, run against a real llama.cpp:
it is the thing that proves a turn returns `tool_calls` and an image reaches the
encoder. The voice model's live check is `scripts/tts-check.mjs`, run with
`MARIMO_MODEL_DIR` pointing at the layout above (or `--download`): it is the
thing that proves the ONNX graph, the English front end and the joined WAV still
work. The voice-input model's live check is `scripts/stt-check.mjs`, run the same
way: it proves the pinned int8 graphs load through the CPU provider, transcribes
the 16 kHz JFK fixture (and a mid-frame clip), and prints the first/warm latency
and peak RAM. It is not in CI either.

The voice and voice-input models are the two models this app runs in-process.
The voice model is a separate model from the chat server, it is downloaded only
when somebody presses the button, and it is read through `onnxruntime-node` in
the main process. The text front end is the pure-TypeScript misaki port, the model's CMU fallback and a
small rule-based English G2P for the words neither lexicon knows; identifiers
and acronyms are expanded before lookup, so an unknown word is approximated
rather than dropped. The other fifteen languages the model carries need their
own front end, and espeak-ng is GPLv3 and is deliberately not in the build. The
voice-input model is Moonshine Streaming Small: one merged int8 decoder, a
stateful 80-sample frontend, a binary tokenizer decoded in TypeScript, and a
`listen` host that loads the four encoding graphs, releases them after the
cross-attention cache, then keeps the decoder until five quiet minutes pass. It
is English-only and always on the CPU.

## Learning

A fact the bot decides to remember is written; a change to what it can do waits
for a person.

- **Memory** is written by the review after its quote is verified, and the person
  searches and edits it in the Memory card afterwards.
- **An explicit personal detail does not wait for the review.** A name, a
  preferred name, an age, a birthday, where they live or work, a named person or
  animal, a favourite thing — said in the first person — is read deterministically
  and written under `About the user` before the turn starts, so the answer that
  needed it already has it. A changed value replaces the old bullet. The review
  still handles everything that has to be inferred, and a profile without
  `update_memory` captures nothing.
- **Everything else** is `learning/proposals.json`: a grant, a policy or
  maintenance. That is the queue that needs an answer.
- **A proposal carries evidence.** A memory fact carries a quote verified against
  the transcript; a grant or policy carries the turn it came from.
- **`resolveLearningProposal` is the only write for a change.** The tool that
  asks cannot grant, and `run_shell` and `delete_file` are refused by the tool,
  the catalogue and the write.
- **A refusal is a lesson.** It is keyed by subject, current for six months, and
  listed in the inbox with a way to clear it.
- **A review never runs beside a turn.** The look is a second request to the same
  model server, and that server commonly has one generation slot, so a review
  that keeps generating while somebody types turns their answer into a wait
  behind a transcript read. The look is armed from the turn's _end_ and one
  already in flight is cancelled when a message arrives; `reviewMemory` refuses a
  session that is mid-turn and writes nothing when it is cancelled, because a
  watermark that moved without a look loses the exchange for good.
- **A turn records its outcome** on `turn.completed`/`failed`/`aborted`; the
  report adds the user's corrections.

## The README

`README.md` is the guide for the person using the app, and it is read as the
current state of the app. A paragraph that describes last month's behaviour is a
bug in the product description, not a stale document. **A change the person can
see is not finished until the README says so, in the same commit as the code** —
TECHNICAL.md is the design and this file is the working notes, so moving a
paragraph between them is not an update.

What counts, and where it goes:

- **The model endpoint** — the local server and the hosted providers, their
  addresses and keys, the model they report, the window, what the first run
  requires and what the app does not download — lives in _Model server_,
  _Getting started_, _Questions_ and _Requirements_. Recall's download,
  its size and its licence stay in the same four places.
- **A capability, tool, permission or shortcut** gets a line in the short list
  and a place under _What it can do_, plus a bullet under _Privacy and control_
  when it reaches the network. Removing one removes it from all of them, and from
  _What is not finished_ if it was listed there.
- **A first-run step, a Settings card or a button** is quoted by name in the
  README (`Regular`, `Power setup`, `Standard`, `Power user`, `Keep jobs running when the app is closed`), so renaming one is a README change.
- **Where data lives, or what leaves the machine** goes in _Privacy and control_
  and in the _Does it send my work anywhere?_ answer. A new destination is a new
  bullet even when the tool is off by default.
- **Packaging, platforms or a gap** is claimed by _Getting started_,
  _Requirements_ and _What is not finished_ at once, so those move together.

**A rename is not done until the old name has been searched for**, in the README
as well as in the code. A quote is how a label change leaves a false sentence
behind, and a claim the build cannot back is deleted rather than softened.

`pnpm check:readme` is the guard behind that rule. It reads the Learning card's
title, the Harness card's title, the drawer's **Keep this chat** and the Learn
command's label from the code that draws them, and compares the Harness card's
restore sentence with the guide as two sets of fields. A rename that leaves
README.md behind fails CI before the build runs.

**Credits are named in the guide.** _Where the ideas came from_ lists the
projects whose designs shaped this one — once each, with a link and what it
showed, not everything that was read. It is a design note, not a licence
statement: anything this repository ships or the app downloads belongs in
`NOTICE`. A copyleft project is read, never pasted — PilotDeck is AGPL-3.0, and
no file from it enters the tree. An idea taken from one is written against the
invariants above, and the entry is corrected or removed if the claim stops being
true.

**A screenshot is a claim about the window.** When the window changes visibly,
replace the image in `docs/screenshots/` and its alt text in the same commit.
Never leave a picture of a capability the build no longer has: a screenshot of a
model picker that was removed says more than any paragraph, and it says something
false. One that cannot be refreshed is taken out of the README until it can be,
never kept "for now".

**Voice.** One writer throughout: British spellings (`licence`, `recogniser`,
`synthesiser`), plain declarative sentences, the reader as _you_ and the app as
_it_, first person only in the opening "I built". The short list is what the app
does today, not what it is becoming. Sizes and times are concrete, because the
reader is deciding whether their machine can run it. A section may open with the
question it answers. No adjective doing a number's work, and no promise the build
does not keep.

**An update is woven in, not pasted over.** Change the sentence the change makes
false, add the line the new thing earns, and leave the rest of the section
standing. Replacing a passage wholesale drops detail nobody meant to lose and
turns a two-line diff into a rewrite, so the reader cannot see what moved; the
voice above belongs to the file, not to a rewrite. Leave content alone unless the
build has actually moved past it.

**`AGENTS.md` is held to the same rule.** This file is read as the current state
of the working notes, the same way the README is read as the current state of the
app: a paragraph that no longer matches the repository is corrected in place, in
the same commit as the change that made it false, and it is corrected by weaving
rather than by clearing the section. Neither file is a draft to be regenerated.

## The loop

**A task is done when it is committed; the branch moves when a human says so.**
That is the whole rule, and the rest of this section is what makes it cheap to
follow.

**CI exists, and it is `.github/workflows/ci.yml`.** It re-runs `pnpm -r build`,
`typecheck`, `test`, then the smoke check under `xvfb-run` and a real
`electron-builder` package whose unpacked runner is started to prove asar is
still off. Read it before changing a build script, a dependency's version, or
anything the package step assumes about `apps/desktop/release/`.

Every `package*` script passes `--publish never`, because electron-builder
publishes implicitly when it detects CI. `${{ runner.temp }}` is the expression to
watch in the workflow. The smoke check's model server is a local stand-in, so CI
does not start a real model to prove a window opens.

`concurrency` cancels a superseded run, the job has a twenty-minute timeout, a
prose-only change is skipped through one `paths-ignore` list both triggers share,
and the packaging step stays behind a `package` input on the manual trigger.
Nothing in the workflow uploads an artifact.

A green local run is not a green CI run — the steps above are the difference, so
when packaging, the preload or the IPC schemas have moved, run the workflow on
purpose rather than trusting the local pass. A version belongs in exactly one
place: `package.json`'s `packageManager` is the pnpm version, and the workflow
deliberately does not repeat it.

```bash
# 1. While working: the narrow loop, a few seconds each.
pnpm --filter @marimo/runtime exec vitest --watch   # one package, watching
pnpm --filter @marimo/desktop typecheck             # desktop only

# 2. Before committing: prove the change, not the workspace.
pnpm typecheck        # every project including the test ones
pnpm test             # vitest everywhere

# 3. Before pushing, or when the change touches the window:
pnpm build            # tsc -b for every project
pnpm build:web        # the renderer bundle — step 3 is two commands
MARIMO_NO_SANDBOX=1 pnpm --filter @marimo/desktop smoke
```

**`--watch` has to be spelled out, and the _script_ cannot do it.** Each
package's `test` script is `vitest run`, and `run` ignores a `--watch` after it.
Bare `exec vitest` also falls back to running once without a TTY. `exec vitest
--watch` is explicit and behaves the same either way.

**Commit when the task is verified, not when the files are saved.** One commit
per task. A commit is not a push. **Never push on your own initiative.** `origin`
is `github.com/DevTarlow/marimo-bot`; the Gitea remote is kept only to fetch from.

Messages follow the history: subject is a sentence, capitalised, no
`feat:`/`fix:` noise; milestone work carries its tag. The body says what was
wrong, what it now does, and why that shape. No `Generated with` footer and no
co-author trailer.

**Verification scales with the change.** A renderer-only change needs
`typecheck`, the desktop tests and `build:web`. A change to `packages/agent` or
`packages/runtime` needs the lot. Anything that touches the preload, the IPC
schemas or the built bundles needs `build:web` and the smoke check.

## Commands

```bash
pnpm install          # the store lives in .pnpm-store
pnpm build            # tsc -b for every project — but NOT the renderer bundle
pnpm build:web        # the renderer bundle
pnpm typecheck        # including test projects
pnpm test             # vitest, everywhere
pnpm check:readme     # the guide's quoted labels and restore sentence
pnpm --filter @marimo/desktop dev     # tsc -b, then Vite + Electron
pnpm --filter @marimo/desktop smoke   # boot a real window and prove it works
pnpm --filter @marimo/desktop jobs-check   # prove a due job runs in the app
pnpm --filter @marimo/desktop e2e     # live journeys against your model server
```

**The last four open a real window, and this app is tray-resident.** The app is
started detached by `scripts/app-process.mjs`, so `stopApp` can signal the process
group; the pid a launcher hands back is a wrapper, not the app. Before calling the
work finished, check:

```bash
ps -eo pid,cmd | grep '[e]lectron/dist/electron'   # empty is the only good answer
pkill -f '^/.*electron/dist/electron'
```

**Only the renderer is hot.** A save under `src/main`, `src/preload` or
`src/runner` changes nothing until Electron is restarted; a window newer than the
process behind it calls an unknown IPC method. Quit the old instance from the tray
(or `pkill`) before starting `dev` again.

`pnpm build` and `pnpm build:web` are not alternatives. The root `build` is
`tsc -b` alone; the renderer bundle comes from the desktop package's build.

The job runner is the same binary started as plain Node:

```bash
ELECTRON_RUN_AS_NODE=1 ./apps/desktop/node_modules/.bin/electron \
  apps/desktop/dist/runner/run-due.js --json
```

It exits 0 when there was nothing to do, and non-zero only when it could not do
its job. Keep that distinction.

If Electron's binary download fails with `ENOENT ... ~/.cache/electron`, use
`./scripts/with-local-caches.sh pnpm install`. If Electron aborts with the SUID
sandbox helper error, `./scripts/fix-linux-sandbox.sh` installs the Ubuntu fix.
The smoke check still takes `MARIMO_NO_SANDBOX=1` for a container, and nothing
else does.

## Testing

- Unit and integration tests sit beside the code (`src/**/*.test.ts`) in packages,
  and in `apps/desktop/tests` for the app.
- `scripts/smoke.mjs` boots a real window, attaches over the DevTools protocol and
  asserts the bridge answers and React mounted — then screenshots it. It starts a
  stand-in OpenAI-compatible server on an ephemeral loopback port and writes the
  settings that point at it, so it never starts a real model. `--theme light`
  checks the other token block.
- Tests that touch the filesystem use `mkdtemp` under the working directory
  (`.marimo-*`, gitignored) rather than `/tmp`.
- **Two tests load the real embedding model, and both are skipped unless asked
  for.** `memory-retrieval.live.test.ts` and `same-fact.live.test.ts`. Run them
  when you touch `prefixes.ts`, the scoring floor, the pooling, the pins, or
  `SAME_FACT_SCORE`:

  ```bash
  MARIMO_MODEL_DIR=$PWD/apps/desktop/.model-cache/live-model \
    pnpm --filter @marimo/runtime test:live
  ```

  `$PWD`, not a relative path: the filter runs with the package as its working
  directory. The directory has to be laid out the way the app uses it — weights at
  the root or in a model's own subdirectory, engine in `engine/` — because that is
  where the supervisor takes the shared libraries from.

- The chat model's live check is `scripts/e2e.mjs`: it boots an isolated window
  against a server the person is running, drives the composer and the approval
  cards the way a user does, and asserts each turn's tool calls, files and answer
  from the harness log. It needs a real server (default
  `http://127.0.0.1:8080/v1`), is not in CI, and is what to run before claiming a
  capability works: `pnpm --filter @marimo/desktop e2e --only chat --shot <dir>`.
  A failing journey is an app bug or a model limit to record, not a check to
  weaken.
- The hosted-provider path has no live check, and it is not in CI. Its tests
  inject `fetch` and the key reader, so they prove the request's URL, header and
  stream-usage body, the absent/unreadable-key refusals, the key-versus-billing
  reading of a `401`, `402`, `403` and quota-carrying `429`, and that a provider
  is not polled, without an account or a network.
- The voice model's live check is `scripts/tts-check.mjs`. It needs the five
  pinned files under `model/tts/` (or `--download`) and asserts a WAV's header,
  its rate and that it is not silent, that an OOV/code-shaped sentence drops no
  words, that a four-sentence reply splits and synthesises, and that speed 1.5
  comes back shorter than 0.8. Run it when the pins, the front end, the
  tokenisation, the speed tensor or the trim/join code moves:

  ```bash
  MARIMO_MODEL_DIR=$PWD/apps/desktop/.model-cache/live-model \
    node scripts/tts-check.mjs
  ```

  It is not in CI: 92 MB and a real native runtime are not a thing to download on
  every push.
- The voice-input live check is `scripts/stt-check.mjs`. It needs the seven
  pinned files under `model/listen/small/` (or `--download`) and the 16 kHz JFK
  fixture at `scripts/fixtures/jfk.wav`, and asserts the exact JFK words, a clip
  that ends mid-frame, and (with `--long`) the 60-second cap. It prints first and
  warm latency, RTF and peak RSS. Run it when the pins, the engine, the audio
  padding or the ORT loader moves:

  ```bash
  MARIMO_MODEL_DIR=$PWD/apps/desktop/.model-cache/live-model \
    node scripts/stt-check.mjs --download --long
  ```

  It is not in CI: 158 MB and a real native runtime are not a thing to download
  on every push.

## Packaging

```bash
pnpm --filter @marimo/desktop package   # AppImage into apps/desktop/release/
```

**Packaging ships no model.** The chat model is a server the person runs, Recall
downloads its own, and the voice and voice-input models are downloads too. The
installer does carry the ONNX runtime, so it is larger than before and its native binaries are
per platform; the per-platform `files` lists keep the target platform's CPU
`.node`/library, and drop the other platforms' copies and the CUDA/TensorRT
providers. CI installs with `ONNXRUNTIME_NODE_INSTALL=skip`; the CPU binaries
are bundled in the npm tarball (a clean extraction of it was checked), while the
skipped postinstall only fetches the GPU providers this app never uses. The
macOS bundle carries `NSMicrophoneUsageDescription`, because the OS refuses a
microphone without it. `package`, `package:win` and `package:mac` are plain
builds and there is no variable to remember.

**`asar` stays off.** The runner is this binary started with
`ELECTRON_RUN_AS_NODE=1`, and Node mode has no asar support: reading a file inside
one fails with `Invalid package`. Turning it on produces a release whose
background runner cannot start — verified, not assumed — and it works perfectly in
development, so nothing catches it until somebody installs the app.

Packaging changes what `app.getAppPath()` returns, and the OS service plan writes
the runner's path into a systemd unit. Check that
`pnpm --filter @marimo/desktop package` still produces a runnable runner when that
path moves. Recall's download lands under the user-data directory, not inside the
installer, so a packaged app and a checkout find it the same way.

## House style

- **Comments explain why.** The code says what it does. A comment that restates
  the line below it is noise; one that records the failure the line prevents is
  the most valuable thing in the file.
- **No dead code, no speculative options.** A flag nothing sets is a branch
  nobody tests.
- Reach for the existing helper before writing a new one. `window-state.ts`,
  `migrations.ts` and the theme tokens all exist because a version of this app
  got them wrong once.
- A chat model is an address, a model name and a window; a downloaded model is
  recall's, the voice model's or the voice-input model's, and it is a file, a pin
  and a licence. Adding a download means updating the pins, the installer and the card together — a model
  the UI offers and the installer cannot fetch is a button that fails at 0
  percent.
