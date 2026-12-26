# AGENTS.md — Moss Agent

Working notes for anyone changing this repository, human or agent. The guide for
the person using the app is `README.md`.

## What this is

A desktop agent for a model the person runs on their own computer. One window,
one conversation at a time, one folder it may read and write, and a small set of
tools. It ships no model, downloads none and starts no server: it probes
`127.0.0.1:8080`, reads back the model and the context window, and sends each
turn there. The reference setup is llama.cpp with MiniCPM5 15B A2.5B
`Q4_K_M` at a 32K window.

Development runs against the `Moss Agent Dev` user-data folder rather than
`Moss Agent`, so existing user conversations stay untouched.

**An install that predates Tauri is taken over once, at launch.** The Electron build kept
everything at `<config dir>/Moss Agent` and this one keeps it under the identifier's data
folder, so the migration started from an empty window with a year of conversations still on
disk one directory away — `store/adopt.rs` copies `settings.json`, `memory.md`, `sessions`,
`bots`, `rooms`, `checkpoints` and `plugins` into the new folder before the stores are built,
and only into a folder that is not already in use. Three things it will not do: overwrite a
file the app already has, take a `settings.json` from a newer version (that document is one
this build refuses to write, and adopting it would leave a fresh install unable to save), or
carry the old encrypted secret store — Electron's key lived in its own profile, so a copied
blob would never decrypt, and an API key is re-entered once. `MOSS_USER_DATA_DIR` wins over
all of it, because an override is somebody asking for exactly that folder. The first window
after a takeover carries a dismissible notice naming the copied entries (settings, sessions,
bots, memory, ...) or the reason the old folder was left alone; a fresh install shows none.

## Layout

```
packages/core       The shared protocol types the window is typed by, and panes.ts
                    (the one runtime module the window imports).
apps/desktop        The Tauri app: src-tauri (the harness, the model client and
                    the tools a turn actually runs) and src/renderer (React).
```

**The harness is Rust, and `packages/core` is not it.** The turn machine, the tools,
the plugins and the stores live in `apps/desktop/src-tauri/src`, and the renderer imports
`@moss/core` only for types (plus `panes.ts`, which it imports at runtime by a subpath
because it imports nothing itself). The old TypeScript runtime and its tests were removed
from the package and from CI, so the Rust harness is the only harness CI runs. The
consequence is worth stating plainly, because it already cost a real turn: a rule that
exists only in TypeScript is a rule the app does not have. `web_search`'s
blocked-versus-empty distinction was one — it was fixed in TS, dropped in the migration
commit `1055eea`, and the 2026-12-16 session failed on the same behaviour the TS fix had
already closed, while 271 TS tests kept passing a program that no longer ships. So a
change to how a turn behaves belongs in `src-tauri/src` with a test beside it.

**And the window imports the core for types, or from the one module with no imports.** A
type import disappears at compile time; a value import does not. The one thing the window
needs at runtime — the pane bounds and their clamp — lives in `panes.ts` with nothing
imported at all, reached as `@moss/core/panes`. Taking it from the root instead grew the
renderer bundle by a third when the root still carried the harness, which is a bug that
ships silently because the window still works on this machine; the contract test now keeps
the renderer on type imports and that subpath.

## The invariants

Each of these is silent when it breaks. That is the whole reason they are
listed, and each one is here because a build got it wrong once.

**Read them in the past tense where they mention `verify`.** That script booted the Electron
window, attached over the DevTools protocol and interrogated it, and it was how most of these
were proved. It went with Electron and has no equivalent at that depth, so a sentence saying
what `verify` asserted is the evidence a rule was earned on rather than a check this tree
runs today. `apps/desktop/tests/renderer/contract.test.ts` covers the names, and
`scripts/tauri-smoke.sh` boots the built binary under xvfb with `MOSS_SMOKE=1` to assert the
window mounts, a scripted turn runs through the bridge, and a reload restores the transcript.

1. **One turn at a time, and the conversation on disk is the state machine.** A
   paused turn's pending calls are derived from the stored log, never held in
   memory — that is what lets a reloaded window answer a card, and a restarted
   process lose a typing animation rather than a conversation.
2. **A gate is live only in the newest turn.** A card the person walked away
   from must not come back on every reload, and answering a card is a new turn
   carrying the confirmation.
3. **Every tool call gets an answer.** An assistant message carrying tool calls
   must be followed by one result per call, or the engine refuses that request —
   on that turn and on every later turn of the conversation. The wire layer
   fills in the gap rather than trusting the transcript to be whole.
4. **Reasoning is replayed.** The model here answers with `reasoning_content`
   populated on ordinary turns, and a template that expects its own block back
   and does not get it produces a worse turn. A thought part that arrived is
   preserved and sent again. **And it is stored with what it cost**: `reasoningMs`
   is the time from the first reasoning token to the first word of the answer,
   taken from the deltas rather than from the request, because a request includes
   the server reading the prompt. That number is the only trace of the thinking the
   person sees — the window folds the thought behind one line — so a conversation
   reopened tomorrow would say "Thought" and lose the duration for good.
5. **Gated means gated in code, not in the prompt.** Whether a call pauses is
   decided before the tool is offered to the model.
6. **A refused path is refused after resolution.** `..`, an absolute path
   outside the folder, and a symlink that leaves it are one refusal — including
   a dangling symlink, which is neither an ordinary new file nor a missing one.
7. **Truncation is visible, and its cap follows the window.** A capped result says
   so, so the model knows there is more rather than believing it read everything. The
   read cap is an eighth of the window the server reported, not a fixed number: a flat
   megabyte is roughly 250,000 tokens, which is eight times a 32K window and thirty
   times the 8K llama.cpp's own example launches with — and compaction runs between
   turns, so nothing rescues a turn that already asked for too much. An unknown window
   means the conservative choice, never no limit.

   **And a write over a file that was never read in full is refused.** A whole-file
   write of a truncated read stores the part and loses the rest, permanently, behind a
   card that only says a file would change — the read cap and the write tool had to be
   reasoned about together to see it, which is why it is written down here. The size is
   the test: bigger than a full read, and the contents were never sent.

   **A cut result says where to carry on, and a search says what it did not look in.**
   A result the model cannot act on is only half a result: a read of a large file names
   the line after the last one it returned, and `read_file` takes `from` and `lines` to
   start there, because the one thing guaranteed not to find the missing part is reading
   the same beginning again. A file with no line break in its first read has no later
   line to offer, and the result says to search instead of naming a `from` that would
   return the same span. A search names every file it skipped as too large to scan,
   because "nothing matches" and "nothing I looked in matches" are otherwise the same
   sentence. And a search whose `path` names a file searches that file: `readdir` on a
   file throws, and a swallowed throw answered "Nothing in this Space matches" while the
   text was in the file the model had just named. **A tool that cannot look where it was
   told to must not report an absence.** A search hit is also quoted as the file holds
   it, untrimmed, because a model copies it — the trimmed version was text the file does
   not contain, so an edit built from it failed and the model went looking again for
   what it had already been shown.

   **And a link is followed only where it lands inside the Space.** `read_dir` reports a
   symbolic link rather than what it points at, so the walk resolved the folder it started
   in and then read every entry unfollowed: one link left in a Space quoted lines out of
   `/etc/passwd` as a hit, which is invariant 6 broken from the far side. Each entry that
   is a link now goes through `resolve_inside_workspace` like every other path, a link that
   stays inside is searched through, and the ones that leave are named in the result for
   the reason in the paragraph above — a merged tree full of links (a `node_modules` from a
   monorepo, say) must not turn into an answer that says nothing matches.

8. **A capability the person turned off is absent, not discouraged.** A tool the
   turn cannot use is missing from the list rather than present and refused, and
   the prompt's `# Tools you have` block is built from the tools the driver
   actually wrapped. **And Plan mode's absence travels**: `delegate_work` is not a
   writing tool, so Plan mode left it in the request, and the turn it starts is a
   conversation of its own whose log says nothing about the mode the person chose — the
   specialist was offered `write_file` and could change the file while the transcript
   said a plan was being written. A delegation now reads the parent's stored turn and
   inherits Plan, which is the same answer a resumed turn reads and the reason the child
   cannot be clamped by memory. Refusing the call instead was the alternative and would
   have taken research delegation away from the one mode that is all research.
9. **A turn that says nothing is a failure, not an answer.** A response with no
   visible text is asked once more with its own reasoning handed back. **A turn
   that called a tool is not silent**: this model returns empty content whenever
   it calls one, so the rescue must also require that no call is pending.
10. **The window holds no state a file owns.** The rail is a list the main
    process reads; the transcript is a log a turn appended to. A reload can
    never show something the conversation does not contain.
11. **The window reaches the machine through two channels.** One `call` and one
    `event`. There is no filesystem, no shell and no way to name a channel from
    the window.
12. **There is no second copy of the conversation list.** The rail is read from the
    conversation files themselves. The previous build kept an index beside them, and
    a corrupt index plus an unguarded write turned every conversation the person had
    into an empty sidebar on the next message. A file per conversation cannot get
    out of step with itself.
13. **A session id is a filename, so it is validated, not sanitised.** It arrives
    from the window and is used as a path component; anything that is not the
    shape the generator makes is refused. A rewritten id would open a different
    conversation than the one that was asked for.
14. **A damaged conversation is reported, never skipped.** A log with an
    unparseable line throws with its line number. Half a conversation presented as
    a whole one is a lie the window cannot detect. **And it is still listed**, with the
    reason on the row: the report is the error that opening it produces, and a
    conversation the rail skips cannot be opened, so the promise was unreachable —
    `list()` catching the parse failure and moving on turned a damaged thread into a
    thread that vanished.
15. **The address is resolved per turn; the badge is probed once.** A server that
    moved or stopped is a refusal before the turn starts rather than a failure
    halfway through an answer. The badge asks at launch and when the address
    changes, and never on a timer: a poll nobody requested is traffic on somebody
    else's machine.
16. **A gate is a predicate over the call, not a flag on the tool.** Creating a
    file destroys nothing and replacing one does, so `needsApproval` reads the
    arguments, and the driver asks it immediately before the call runs. The prompt
    never decides whether something pauses.
17. **There are nine tools, and the number is the point.** Every schema is tokens out
    of a 32K window and one more thing a small model can choose wrongly, so a tool has
    to earn its schema. `edit_file` earned one by removing a failure rather than adding
    a feature: a whole-file write costs the file's tokens twice, drifts while it does,
    and cannot be used at all on a file bigger than one read. A tool the folder cannot
    support is absent rather than offered and refused: with no Space chosen, no file
    tool is in the request at all. **A parameter is cheaper than a tool**: `read_file`
    grew `from` and `lines` — reaching the far end of a document without resending its
    start — rather than a second read tool to choose between. The nine are what a
    default turn offers; opt-in plugins add their own tools only for a bot whose
    `enabledPlugins` names them.
18. **An explicit personal detail is written before the turn, not by the model.**
    A name, an age, where they live, a named animal, said in the first person, is
    turned into a third-person bullet and written before the request is built, so
    the answer that needs it already has it. A 2B model answered "my name is
    Tarlow" with its own name while holding the memory file: the fact was there and
    it read the sentence as a correction of its identity. What has to be inferred
    is still the model's `update_memory`, and a bot without that tool captures
    nothing.
19. **"Who is who" is the first section of the prompt.** The same fact stated later
    did not change the answer; stated first, it did. Order is the fix.
20. **A turn that says nothing gets one more request, with its reasoning handed
    back.** A response with no words and no card is asked once more, inside the
    turn's clock and its Stop, and the reply is stored as an ordinary message
    because the window re-reads the transcript when the turn ends. A second silence
    is a real signal and the turn is reported as failed — and a response that called
    a tool is never silent, because this model returns empty content whenever it
    calls one.

    **And a turn that says it will do something and does not is asked once more with
    its tools.** The same failure one step later: asked what a file it had just
    written was about, this model answered "Let me check the song's context to give
    you an accurate answer." and stopped — 1 step, 0 tool calls, `web_fetch` in the
    request and unused, stored as a **completed** turn, so the window showed a promise
    where the answer should have been and nothing said anything was wrong. The
    contract already forbids the shape ("Do not announce a call: make it"), which is
    exactly why the rule had to be in code as well: `lastSaid` and `calledSinceSaid`
    say the turn ended on a sentence with no call after it, and `looksLikeAPromise`
    reads that sentence — short, opening with an announcement, no `?` and not "let me
    know", because a sign-off and a question back are answers the person would not
    want asked again. The continuation is an ordinary `run` over the log (the promise
    is in it, and a card that paused the turn already has its result in it) carrying a
    `nudge` the driver sends as the last thing the model reads. It is a **run and not
    a prose rescue**, because the page a model promised to read is a page only it can
    fetch: the silent-turn `recover` offers no tools and would answer around the tool.
    Two boundaries are load bearing. A **second promise is a failure** with code
    `promise` and its own sentence, not a completion. And a turn that has **already
    spent its steps** is left as it ended rather than continued, because the budget
    message is about what the model spent and naming a promise failure on top of it
    would report the wrong cause. Measured on the conversation that produced the rule:
    3 continuations, 2 made the fetch they had promised and 1 answered from the lyrics
    it had already saved, and the 6 replays of the original request that came before
    it promised none of the time — which is why the rule is a rescue rather than a
    rewrite of the turn.

21. **A loop is broken in code.** The same call and arguments a third time is
    refused with a sentence that says what it already tried. The contract asks for
    this; a small model does not do it. **And the same tool failing three times is the
    same loop one step out**: the arguments differ and the question does not, so the
    fourth call is refused with the count and the tool's own last reason quoted back.
    Eight reworded `web_search` calls on a blocked engine was one turn's whole budget
    and produced nothing; the counter starts over when the tool works again, because a
    read that succeeded says the tool is usable for this turn.
22. **A summary is appended, and the newest turn is never in it.** A conversation
    that outgrows the window is compacted by writing a `summary` event that names
    the last event it stands in for; the request builder starts after that event and
    the summary reaches the model through the instruction, because a request carries
    exactly one system message. The file is never rewritten: that is what keeps a
    card raised before a compaction answerable after it. Two boundaries are load
    bearing. A cut never separates a `tool.call` from its `tool.result` — the
    provider refuses an orphan result on that turn and every later one — and the cut
    can only move earlier than the kept count asks for, never later, so the newest
    turn stays whole and `pendingGatesIn` keeps reading the turn on screen. A blank
    summary writes nothing rather than standing in for the conversation with
    emptiness.
23. **Sampling is sent for a model the app knows, and not for one it does not.**
    A sampling default is not a universal fact: llama.cpp ships `min_p 0.05`, which
    loops the model this app is tuned for and is harmless on another. `profiles.ts`
    therefore matches a lowercase fragment of the name the server reported, sends that
    profile's numbers when it recognises it, and sends nothing at all otherwise, so an
    unknown model keeps its server's settings. The values are transcribed from the
    model's own deployment notes rather than chosen here, which is why a disagreement
    about them is a disagreement with the model's authors. `min_p 0` has to survive to
    the wire: a truthiness check around the sampling fields drops exactly the number
    that fixes the repetition.
24. **A diagnosis names an owner, and never passes what it did not check.** The
    server card's report comes from `model/setup.ts`, computed from the probe and from
    the same constants the turn uses — a card that says "reads are capped at a
    megabyte" while the tool caps at an eighth of the window is worse than no card.
    Every line is either the app's (it has already worked around it, so nobody goes
    hunting for the flag) or the person's (it needs a launch flag, a build or a
    download, so it comes with the command to paste). A server that did not report
    something says so; absence is a fact about the server, not a pass. The card draws
    the report's order rather than re-sorting it, because the order is what the test
    asserts and a second copy of a rule is the copy that drifts.
25. **There is one settings screen, and the numbers a turn spends are read per turn.**
    `settings.json` is version 4: it holds the endpoints a turn may be sent to and which
    one a bot uses by default, the folders a conversation may work in, which of them a new
    conversation lands in, one sampling mode, at most three budgets, one word for how the
    window is lit, and the two side panes — how wide the person dragged them and whether
    they are open. That last block is additive in the way `theme` is: absent means the
    stylesheet's own widths, so a file written before the drag lines existed reads as a
    window nobody has dragged, and there is no version to step to. Version 2 added the sampling mode and the budgets, and version 1
    reads as the next step with those blocks unset — additive, which is why it cost
    nothing. **Version 3 moved a field, so it carries it**: a stray `spaceRoot` is read as
    the first space, and an install that upgrades finds its folder where it left it rather
    than being told it never chose one.
    Version 4 added `endpoints` and `defaultEndpointId`, and a version 1–3 file's
    `modelUrl` becomes the default endpoint rather than being read as one address beside
    a list that does not contain it. A space's id is derived from its path
    rather than generated, which is what makes the same folder added twice one row, a
    hand-edited id unable to disagree with the folder beside it, and a conversation's
    record of its space a function of the thing it names. A budget outside its bounds is refused
    rather than clamped, because a clamped value leaves the field and the file
    disagreeing about what the app will do. The engine is handed a function, not a
    `Budgets` object, and resolves it once when a turn starts: rebuilding the engine
    instead would forget the abort of whatever is running, and reading it per step
    would let a change mid-turn move a deadline the turn is already living under.

    **And a word for how the window is lit, which reaches the window twice.** `light`, `dark`
    or `system` — absent meaning `system` — goes to the native window through
    `apply_theme_to_window` (`WebviewWindow::set_theme`) before the first frame, and to the
    document through the `<meta name="color-scheme">` tag the renderer rewrites on mount and
    after every save. The second half is the one that decides colours: the stylesheet keeps
    every token once, written `light-dark(light, dark)`, and `:root:has(> head >
meta[name='color-scheme'])` moves `color-scheme` with the tag — so a class on the document
    would be a second answer to the same question and a second copy of every colour, and
    `@media (prefers-color-scheme: light)` wrote the light palette out twice. The native half
    is what paints the frame and the scrollbars; WebKitGTK does not reliably turn that into a
    `prefers-color-scheme` the CSS could follow, which is why the tag exists at all. A word the
    app does not know is not written, which is what a hand-edited `theme: "purple"` gets:
    written, it would read back as no choice at all and light the window by the desktop's
    setting while the screen that offered the choice showed nothing chosen.

    **A ceiling under the configured one is a ceiling that fires first.** The driver went
    back to the model at most eight times while the engine's budget was twelve and the
    card allowed forty, so `Model steps` could not be reached, every long turn stopped at
    eight, and the message told the person to raise a setting that raising did nothing
    about. The driver's number is now `BUDGET_BOUNDS.maxSteps.max`, which is a backstop
    above anything a person can type rather than a second, hidden limit beneath it.

    **A turn stopped by a budget says so in the person's words.** "The turn used its
    eight model steps before it finished" is a sentence about the harness, and the
    person reading it asked for a file to be changed. Each one now leads with what
    happened ("It ran out of model steps"), says how far it got, and names the control
    that changes it — `Model steps`, `Tool calls`, `Turn timeout` — in exactly the words
    the Settings card puts beside the field. A failure that names a setting the card
    calls something else sends somebody looking for a control that is not there.

26. **A suite job asserts the app's duty, and each job owns its fixture.** The eval's
    refusal job passed the second time only because it was rewritten: the first version
    asked whether the model even proposed a call outside the Space, which is a fact
    about a 2.5B model rather than about the app. What matters is that nothing outside
    was touched and the answer claimed nothing false. The jobs also became
    order-independent — every job that touches a file writes it first — after one full
    run had a job pass because an earlier turn had changed its fixture, which is a
    measurement of the previous job wearing this one's name. **A failing job prints the
    calls it made, with the arguments cut short**, because a count is not a finding
    until it says what was asked: "six calls" hid a search whose `path` was a file
    rather than a folder, and the arguments showed it in one line.
27. **`/props` is above `/v1`.** It is an engine endpoint at the server's root, so
    asking `<url>/props` is a 404 and the window would report an unknown window and
    an unknown template with nothing to explain why. A failed `/props` is not a
    failed probe — the model list alone answers what Test connection is asked.
28. **The card shows the change, and there is one shape of a card.** A gate that says
    `edit_file would change something in the Space` asks somebody to approve a change
    they cannot see, on the tool that exists to change part of a file, with no undo
    behind the answer. `describeGate` in `tools/gate.ts` builds both sides from the
    call's own arguments, plus a capped read of what is already there for a replacement,
    a move onto an existing file and a delete: four kilobytes at most, confined by the
    same `resolveInsideWorkspace` every file tool uses, and wrapped so a file that has
    gone, is a picture or is outside the Space costs the preview and never the card.
    Nothing in it decides anything — the gate has already been answered by
    `needsApproval`, so the only thing left to get wrong is the explanation. Labels say
    what a side means ("you have now", "the new file") because the window draws them
    without interpreting them, and each side is cut at eight lines and 600 characters
    with a visible `…`.

    **And a card is the stored event, not a copy of its fields.** The window built the
    card it drew from a live `approval.requested` by listing `callId`, `tool`, `args` and
    `hint`, so the preview — added to the event and to the reloaded path — arrived on a
    card that had been reopened and not on the card that had just appeared. An
    `ApprovalRequested` already carries everything a `PendingGate` has, so both sides
    hand the event on as it is, and a field added to it now reaches the window by
    construction. `verify` read the drawn card and asserted its text and its note, so
    the window's half was proved rather than assumed.

29. **A conversation records the space it was started in, and everything else follows
    from that one line.** `session.created` carries an optional `spaceId`, written once
    and never changed, so the rail files a conversation without guessing and a turn's
    tools stay in the folder it began in even after somebody clicks another space. Three
    consequences are load bearing. The _driver_ is handed that id rather than the path
    the window has selected — the engine reads it from the log, so a turn resumed after a
    card was answered resumes in the folder the card was raised for. The _file pane's
    subject is derived_, `the open conversation's space ?? the selected one`, so opening a
    conversation on the left changes the right by construction rather than by a second
    write; and a conversation that records no space is shown under its own **No folder**
    heading rather than filed under whichever space happens to be first, because the log
    does not say where it was and a rail that guessed would be answerable for the guess.
    And _choosing a space starts a conversation in it_: a click that only moved a
    highlight left the file pane showing the conversation you were reading, which is a
    click that appears to do nothing.

    **A space that was forgotten is an answer, not a gap to fill in.** `workspaceIn` in
    `settings.ts` returns `undefined` for a conversation that names a space the list no
    longer has — no file tools, and a pane that says why — because the fallback to the
    selected folder was a silent relocation: after forgetting a space, or moving one (the
    id is a hash of the path, so a move is a new space), the rail filed the conversation
    under **No folder**, the file pane showed the first space, and the turn edited
    whichever project happened to be selected. Three answers to one question, and the
    one that touched files was the wrong one. The rule lives in the core rather than in
    the main process for the usual reason: a rule in the main process is a rule no test
    can reach. Only a conversation that names _no_ space inherits the selected one, which
    is the pre-spaces rule and the one the eval's throwaway install relies on, since its
    fixture names a folder and no conversation.

    **The order of the list is the list, and a name is only a label.** `moveSpace` rewrites
    the array; there is no order field and no index beside the document, which is why a
    reordered install reads back in the same order from the file alone and why a drag
    cannot change what a conversation points at. `renameSpace` touches `name` and nothing
    else: the id is a hash of the path, so a rename is the one edit in this document that
    cannot make a conversation's record of its folder disagree with the folder. The row is
    the drag handle, and `Alt` with an arrow key is the same move from the keyboard — a
    reordering that only a mouse can perform is a reordering half the people cannot do.

30. **The first window is the only one with nothing to go on, and it carries the
    command.** The app starts no server and downloads no model, so a fresh install's
    first sentence is "No model server is answering" — which used to be a dead end,
    because the launch line lived inside the matched-profile block and a fresh install
    has no model to match. The reference server is therefore part of the setup report
    (`start`) rather than of a profile, and both the panel and Settings draw it from
    that one string. The panel names the address it tried, shows the reason the probe
    gave — with `cause` included, because `fetch failed` on its own names nothing to
    check — and offers **Test again**, which re-probes: `model.status` always probes and
    a failed probe is never cached, so starting a server is visible without restarting
    the app. **The reason and the advice are different sentences.** A probe reports what
    happened; the card has a sentence and a fix; the panel says what to run. A message
    that carried its own instructions was printed twice, in two voices, under the
    heading it repeated.

31. **A space is read, never seeded, and its skills are files rather than a tool.** The
    app writes nothing into a folder it was merely pointed at: adding a space creates no
    `AGENTS.md` and no `.agents/`, because the one write in this app with no card in
    front of it and nothing in the transcript afterwards is the one nobody could
    explain. What is there is read per model request — `AGENTS.md` capped at 2,000
    characters, and `.agents/skills/<name>/SKILL.md` listed by name, one line and the
    path — so a file somebody just edited reaches the next step of the turn they are
    watching. **A skill is a file the model reads with `read_file`, not a tenth tool**:
    the nine-tool rule is about schemas costing tokens in every request and giving a
    small model another thing to choose wrongly, and a listing costs a line per skill
    instead. The notes sit _under_ the rules in the instruction, never over them, or a
    project note saying "reply with the whole file" would undo the `edit_file` rule. A
    cap that shortened them silently is the failure to avoid: a cut note says it was cut
    and names the file to read, and a list of skills that was cut says how many it left
    out.

32. **The window keeps up with the turn: it follows, it folds, and it holds the
    cursor.** Three quiet failures in one place, and a booted window is the only thing
    that can see any of them. _Following_ is decided from the person's own scrolling, not
    measured when content arrives — a streamed paragraph grows the pane by more than any
    slack between two renders, so the question "was it at the bottom" was asked after
    the growth and answered no, and the pane stopped following exactly while there was a
    stream to follow. A card still overrides the person's scroll, because a turn is
    waiting on that answer and a card below the fold is a card nobody clicks. _Folding_:
    this model thinks on every ordinary turn, so an open bubble is a wall of working in
    front of the answer it produced — the thought is folded and left to its own click,
    and the line is past tense with the number (`Thought for 12s`) because by the time
    the message is stored the thinking is over. _The cursor_: the textarea used to be
    disabled for the length of a turn, which blurs it, and Stop is a button, so pressing
    it dropped focus as well — one click back into the window per exchange, in a window
    built for going back and forth. The box stays typable while a turn runs and
    takes the cursor back when the turn ends, but only where focus was dropped to the
    body: an element the person clicked keeps it. `verify` typed into the composer and
    read back where the cursor was, how far the transcript sat from its newest row, and
    what the folded line said, because none of the three survives being assumed.

    **And the pane scrolls, never the window.** A window that owns its own scroll regions
    must not be scrollable itself, so `html`, `body` and `#root` carry `overflow: hidden` —
    and the failure that earned it looked like the app coming apart rather than like one
    element in the wrong place. The 1px live region beside a copy button is
    `position: absolute`, no element between it and the shell established a containing
    block for it, so it was laid out against the viewport: it escaped the transcript's
    scroll clip, sat below the window, and grew the document to **2384px in a 743px
    window**. The whole app then scrolled up under the title bar with a screen of empty
    surface below the status bar, and "can go quite far" was the only symptom. `.transcript`
    therefore carries `position: relative`, so an absolutely positioned child belongs to
    the pane that scrolls it, and `verify` asserted the document and the window were the same
    height after a turn long enough to have something below the fold — the check fails at
    2384px without the fix, which is what makes it worth its line.

33. **A conversation's name and its archiving are facts in its own log; deleting it is
    the one rewrite.** A rename appends `session.renamed` and the newest one wins; an
    archive appends `session.archived` and the opposite fact brings it back. Both are
    events because the two rules this file already keeps leave no alternative: the rail is
    read from the conversation files (12), so a name kept beside them would be the second
    copy of the list that invariant exists to forbid, and the file is appended to and
    never rewritten (22), so a rename cannot be an edit of the line that named the
    conversation. `store.list()` reads the last of each and calls that the title and the
    state. Deleting is the exception and the only one: it unlinks the file, it is refused
    while a turn is running in that conversation — a running turn is appending to the file
    being deleted — and it asks first with the path. Two things that follow and are worth
    knowing rather than discovering: a build older than these two events reports a renamed
    conversation as damaged at that line, and a deleted conversation takes any parked card
    with it, because the card is a line in the file.

    **The confirmations are the main process's**, and they are the half of these verbs no
    script can prove: a native dialog cannot be clicked from the DevTools protocol, so
    `verify` asserted the refusal under a running turn and `store.test.ts` asserts the file
    going. The same is true of the folder picker behind `spaces.add`, and of the confirm
    in front of forgetting a folder — which names the path and how many conversations it
    will leave under **No folder**, because that consequence is not visible on the rail.

34. **A row says what it is doing, and one of those facts is the engine's.** How many
    calls are waiting, how the newest turn ended, and when the file last moved all come
    out of the log the rail already reads. Whether a turn is _running_ cannot: `list()`
    reads files and a running turn is not in a file, which is why `main.ts` merges
    `isRunning` into `sessions.list` and why the store says `running: false` rather than
    leaving the field to be remembered. A card in a conversation you are not looking at is
    a turn standing still, and the event stream is filtered to the conversation on screen,
    so the rail is the only thing that can say a question is waiting — that mark, not the
    count, is what this field list is for. A waiting row floats to the top of its space
    while it waits: the one order in this app that is about right now rather than about
    what the person chose, and not persisted for that reason.

    **A turn's start is a broadcast too.** The end of a turn has always told the rail (the
    `session.changed` after `turn.start` and `turn.approve` resolve), and the beginning did
    not, so a row could only ever learn that a turn had finished — a running dot that
    never appeared. `turn.started` is the event that says otherwise, and it is broadcast
    from the engine's own update hook rather than from a second place that would drift.

35. **The rail is a list of buttons, and the list is memoised by the file.** Every row is a
    `<button>` with `aria-current="page"` on the one on screen, arrows walk between them
    from wherever the focus is, and `Ctrl`/`Cmd`+`N` starts a conversation in the folder you
    are looking at — the same thing that folder's own row does, because a shortcut that
    quietly wrote into another project would be a worse version of the click. The arrow
    handler only acts when a conversation row already has focus, so it cannot steal an
    arrow from the search box or from `Alt`+arrow, which reorders a folder. A list that can
    only be walked with Tab is forty presses on a rail of forty.

    **So there is one tab stop, not one per row.** The rows carry a roving `tabindex`:
    exactly one is `0`, the rest are `-1`, and the arrows move the one that is. Whatever the
    rail focuses becomes the anchor, by mouse or by keyboard, and the anchor falls back to
    the first visible row — a remembered row that has been archived, filtered away or
    deleted would otherwise leave the list with no way in. `Home` and `End` go to its ends.
    **The ⋯ is in that set, reached with `ArrowRight` and left with `ArrowLeft`**, because a
    roving tabindex that forgets the menu turns a fix into a regression: the actions on a
    conversation would become mouse-only. A folder row is not in the set and keeps its own
    stop, since no arrow could reach it. `verify` asserted all three — one stop, no menu
    stop, and `ArrowRight` actually landing on the menu button.

    **And `list()` is memoised, which is not the index.** It ran on every turn start, every
    approval and every compaction, and it read and parsed every conversation in full each
    time: forty conversations of 200 KB is eight megabytes of JSON per message, on the same
    process that runs the turn. The memo is keyed by the file's own mtime and size, holds
    nothing the file does not, is invalidated by this store's own appends and deletes, and
    is thrown away with the process — which is why it is not the sidecar index that
    invariant 12 exists to forbid. It is also why a file another program wrote is still
    read: the key is the file, not a promise that nothing changed. `verify` printed the pair
    (6.8ms cold, 1.6ms warm over 52 seeded conversations on this machine) and asserted only
    that both answers agreed, because a timing is evidence rather than a check.

36. **The application menu is the app's, not the toolkit's.** Electron put its own View
    submenu in a window with no menu, and it carried Reload on `Ctrl`/`Cmd`+`R` — which
    throws away the draft in the composer and the answer that was streaming, for a shortcut
    nobody asked this app for. `build_menu` in `lib.rs` therefore builds the menu itself: a
    Conversations submenu with the app's three shortcuts, the Edit roles the clipboard needs
    on macOS, and Window — and no reload. **A shortcut lives in the menu**, because the menu
    is the only place it can be discovered — and the menu cannot reach into React, so it
    travels to the window as an `app.command` over the one event channel rather than as a
    third one. Two things the Tauri build gives away for free rather than typing out: there
    is no Developer Tools item to leave out of a packaged build, and a WebKitGTK window's
    own context menu is not the application menu.

    **A `position: fixed` menu is portalled to the body**, and the failure it prevents is
    invisible in every cheap check. `fixed` means the viewport only while no ancestor
    establishes a containing block: `transform`, `filter`, `will-change`, or the layout and
    paint containment that `content-visibility` implies. A rail group carrying
    `content-visibility: auto` does, and the ⋯ menu was therefore laid out against the group
    instead of the window, then clipped to the group's own box — in the DOM, styled,
    `visibility: visible`, `elementFromPoint` returning the rail, and painted nowhere.
    The Electron `verify` hit-tested a point inside the menu, because "the element exists"
    was true the whole time it was broken; that check has no replacement yet.

37. **A message's time is the one fact the log already had; the window only reads it.**
    Every event carries `at` for ordering, so drawing a timestamp stored nothing and needed
    no migration — which is why it sat at the bottom of the audit's list and still cost one
    component. Three decisions are worth not re-litigating. It is **absolute**, not "2h
    ago": a rail row is asking "which of these was I last in", where relative is the answer,
    but a relative stamp under a message is a claim about the clock that nothing
    re-renders, and a conversation left open overnight would say "2h ago" about yesterday.
    The **day is said once**, by a heading over the first message of it — a date repeated
    down forty rows is one fact forty times, and a clock time with no day beside it is a
    time from the wrong week. Only that heading's _wording_ ("Today") depends on now, so the
    grouping is memoised on the log and the words are worked out at render; yesterday comes
    off the calendar rather than off `now - 86_400_000`, because the day the clocks go
    forward is 23 hours long. And the shape is the **locale's**: the app places a time,
    `Intl` decides whether it reads 14:02 or 2:02 PM, which is why the format tests fix
    `TZ` and pass a locale instead of asserting whatever this machine is set to. An `at`
    that cannot be parsed draws **no** stamp, because a wrong time under a message is worse
    than a missing one — nobody can tell it is wrong. `verify` read the drawn `<time>`, its
    `datetime` and its tooltip off a real window.

    **A call that went fine is quiet; nothing else is.** The tool row's `ok` and its time
    appear on hover, because a column of the same word teaches the eye to skip the column
    — and the one thing that must never be skipped is sitting in it. A refused call, a
    call still running and a card waiting keep their word and their colour at all times.
    Invisible rather than absent, so a screen reader still reads the state, and revealed
    on `:focus-within` as well, which is the same rule the rail's ⋯ follows.

    **And the result is folded into the call that produced it.** A result used to be a row
    of its own with 220 characters of its text in the open, so a two-call web turn drew
    four rows and a screen of page text between the question and the answer — the event log
    drawn as an event log, when what a person wants is what happened. One row per call now,
    with its output a native `<details>` that starts closed, and `tool.result` renders
    standalone only when no call owns it (a resumed turn's confirmation from a file this
    build did not write). The three things that stay open are the three that ask something
    of the reader: a refusal, a call still running, a card waiting. The renderer test
    counts the rows and asserts the closed disclosure, because the whole failure this
    replaced was two rows where a reader expects one.

    **And what a message offers is named, revealed, and appended.** Both sides carry a copy
    button for their stored text — the person's own words, retyped or not, and the answer's
    Markdown source rather than the rendered text a drag-select gives you. Two details are
    not cosmetic. The button is an **icon whose accessible name says what it copies**
    ("Copy your message", "Copy the answer"), because forty buttons called "Copy" are forty
    a screen reader cannot tell apart, and the confirmation is a live region **outside** the
    button, because a button's children are presentational and the announcement inside one
    is the version nobody hears. It is hidden with **`opacity`, never `display: none` or
    `visibility: hidden`**, and revealed on `:hover` and `:focus-within` of the row: a
    control taken out of the tab order is a control the keyboard can never reach, and a
    hover-only one is the same failure with a pointer. `verify` read all three off a booted
    window — the names, `tabIndex >= 0`, opacity `0` at rest and `1` after `focus()` — since
    a static render proves none of them. The **newest message the person sent** also offers
    to run again — a circular arrow beside the copy glyph, named "Run this message again" —
    which is `send` with the same words: the log is appended to, so a retry is a second
    question and never a rewrite of the first answer, and it is withheld while a turn runs,
    while a card or a question waits (a new message abandons unanswered cards by design, so a
    button that would throw one away is not offered) and while an interrupted turn is open.
    Only the newest, because re-running an older message after everything that came since is
    a new request wearing old words.

    **And the time is on that line rather than under it.** A row of buttons, a row holding
    only a clock, and the gap between them was 42px of chrome at the end of every exchange,
    so both buttons and the stamp are one flex row — `message-meta` — and the two glyphs are
    one 24px square from one rule, `copy-button-icon` and `message-action` sharing it,
    because two numbers for one shape is the second one that drifts. One consequence is load
    bearing: the line is the same height whether or not the buttons are revealed, since
    `opacity` leaves the layout alone, so the time does not jump as the pointer crosses the
    message. `verify` measured the distance between the clock's centre and the copy glyph's
    instead of looking for the elements, because both were on screen the whole time the rule
    was wrong.

38. **An approval names the exact plugin file it was granted for, and an edit says so.**
    Approval for a Space-local plugin is stored under its absolute entry path and carries
    the SHA-256 of the entry file it was granted for. A changed hash is `modified`, not
    `unapproved`: the two stay distinct because a person editing a local plugin needs to
    see "Plugin modified — re-approve to run the edited entry file." and a **Re-approve &
    enable** action, while a new plugin still says **Approve & enable**. Saving the current
    hash while toggling a plugin off would silently bless an edit nobody approved, so the
    fingerprint is written only when approval is granted.
    A settings file from before entry-path keys is remapped on load only when a legacy
    name matches one discovered plugin's entry path, keeping its approval and config;
    a name that matches two same-name plugins or none is reset rather than applied to
    several or kept alive forever. Two same-name plugins stay separate under their own
    entry paths.

39. **A public fetch is public in both address families.** The web plugin checks IPv4 and
    IPv6 addresses after DNS resolution, not just literals: loopback (`::1`), unspecified,
    IPv4-mapped (`::ffff:127.0.0.1`, `::ffff:7f00:1`), IPv4-compatible (`::127.0.0.1`),
    unique local (`fc00::/7`), link-local, site-local, multicast, NAT64, 6to4 and Teredo
    forms are refused. Each redirect hop resolves and vets again, and the request's socket
    lookup returns the one vetted address so a second DNS answer cannot rebind it. The
    builtin tests cover IPv6 literals, DNS answers and redirect hops alongside IPv4.

    **And the byte cap is a cap on reading, not on what the model sees.** The order was
    raw body capped, then HTML cleaned, and a cap applied to markup is a cap applied to
    nothing the person asked for: one real session fetched six lyric pages, and the words
    were in four of them, and every result came back as `@font-face` rules or three lines
    of A–Z navigation, because the first sixty-four kilobytes of a page is scripts, styles
    and base64 fonts. So the read ceiling is 256 KB, the text is cleaned from all of it,
    and `readLimitBytes` caps the _text_ afterwards — context cost unchanged, page
    recovered. Two rules make truncation safe rather than merely bigger. A block cut
    mid-`<script>` has an opener and no closer, so the pair rule cannot match it and its
    own body would be read as page text: an unclosed chrome block is dropped to the end of
    the document. And a page that cleans down to almost nothing says so — "its content is
    drawn by its own scripts" — because 112 characters of menu is otherwise
    indistinguishable from a page that had nothing on it, and the next call is a different
    page only if the model knows that. Measured on the five saved pages: verse present in
    zero of five before, four of five after, with the fifth being the band's own site that
    has no lyrics. A 404 also names the alternative that exists — a search — because "do
    not guess URLs" was already in the description and the model guessed anyway.

    **And a fetch with no search behind it is a fetch that guesses.** `web_search` used to
    exist only when a person pasted a JSON endpoint, so the bot had a way to read a page
    and no way to find one, and one turn spent its whole budget on six invented lyric URLs.
    The endpoint is a field of its own in Settings rather than a key inside the plugin's JSON
    box, and the `{query}` check runs in the window before the save as well as in the tool
    before the request: the backend's refusal arrives as a failed tool call several steps into
    a turn, which is a sentence the person never sees.
    It is now part of the plugin: a public search page by default, a configured endpoint
    when there is one, `parseSearchResults` for the page and `readJsonResults` for the
    endpoint. Its snippet is the only place a model sees what a link says without fetching
    it, which is why the job below had to count a search result as evidence.

40. **A new conversation's id is named before its turn runs, and the window adopts it
    the moment it hears it.** `turn.start` answers when the turn is _over_, so the window
    used to learn which conversation its message had landed in at the end of the first
    turn — and until then the header said "New conversation" over a transcript saying
    nothing had been said, while every event of that turn arrived for an id the window
    had not opened and was dropped by the filter that keeps other conversations out. The
    first exchange of every new conversation was therefore drawn all at once, a moment
    after it finished, which is the one moment nobody is still watching. Main now picks
    the id (`randomUUID`, the shape `isSessionId` is written for), announces it as
    `session.opened` down the same event channel as the turn's own events and one step
    ahead of them, and passes it to `turn.start`; the window adopts it synchronously in
    the listener, before the filter, because a `sessions.get` round trip there would
    either miss events already broadcast or overwrite the ones on screen with a copy read
    a moment ago. **Only a draft adopts one**: an existing conversation sends its own id,
    and `session.opened` is broadcast from the `turn.start` IPC case alone, never from the
    scheduled and channel turns that create conversations too — a window that adopted the
    first `session.created` it saw would jump to somebody's schedule running in the
    background. The fallback `open(started.sessionId)` in `send` stays for a window that
    missed the announcement, and it is the reason the bug looked like a slow turn rather
    than a lost conversation. `verify` clicked the rail's New conversation row, typed,
    pressed Enter and read the transcript 260 ms later — 5 rows with the fix, 0 and the
    draft title without it — because a check made after the turn passes either way.

41. **An answer is data, drawn as elements, and the window never holds HTML.** The
    transcript showed an answer's source: `**` in front of the important word, `- ` in
    front of the important line, pipes and dashes where a comparison table should have
    been. The fix is a parser that returns blocks and inline runs — `markdown.ts` — and a
    renderer that turns them into React elements — `prose.tsx` — and not a Markdown
    library, because a library here is a dependency, a parser and a
    `dangerouslySetInnerHTML` sink in a window that has no HTML of its own. An answer
    containing `<script>` was characters on the screen before Markdown support and is
    characters on the screen after it; the renderer suite asserts exactly that, because it
    is the property a hand-rolled renderer is one careless `innerHTML` away from losing.

    **The parsing is total, because it runs on half an answer.** Every token of a
    streaming response re-parses the whole message, so a string that is a prefix of a valid
    answer must not be an error: a fence with no closing run is still a code block, `**bold`
    with no closing run is still literal asterisks, and a table whose separator row has not
    arrived yet is still a paragraph. That is also why the two-word rule exists — a
    delimiter needs something after it and something before it that is not a space, and `_`
    only opens at the start of a word — so `2 * 3 * 4` and `snake_case_name` survive, which
    are the two cases a model writing about code hits constantly.

    **A link does not navigate this window.** The window _is_ the app, and a page in its
    place is the end of the conversation with no way back; `app.openExternal` in the main
    process is the only thing that opens an address, and it accepts `http` and `https` and
    nothing else, because a scheme is a program the operating system may run. The renderer
    cancels the click and asks, and the two activations that do not go through a click — a
    middle-click, a window `open` — are caught in `createWindow` and turned into the same
    request. A reload of the app itself is the one navigation allowed, because in a source
    run Vite asks for it and refusing it would break the one reload that is wanted.
    `verify` typed "show me the markdown" at a real window and read back the elements —
    a heading, four items with one nested, six table cells with a right-aligned column, a
    fenced block, and a `file:` link refused — plus the drawn text with no marker left in
    it, because a parser test cannot see what a bubble actually contains.

42. **The frame is the person's: two drag lines, a remembered width, and a pane that keeps
    it.** The rail and the inspector are sized by dragging the line between them, by the
    arrow keys on that line, and by double-clicking it for the stylesheet's own width. Five
    tracks with **named lines**, so a collapsed pane is a zero-width column with nothing in
    it and the children after it cannot slide into the wrong one; `display: none` on the
    collapsed pane is what also takes it out of the tab order. Four decisions are load
    bearing.

    **The stylesheet owns the default and the drag owns the exception**, which is why the
    width is a custom property with its default declared in the `.panes` rule beside the two
    responsive steps. A window nobody has dragged keeps the layout it always had, so the
    first thing a person sees is not a number this feature invented.

    **A width is measured, never recomputed.** `usePanes` asks the drawn pane how wide it is.
    The first version derived the number from the document, which meant two answers to one
    question the first time a container query fired — and a stale one was a real bug: the
    inspector's ceiling came from the rail's width _before_ a reset, so a 40px drag produced
    26px and looked like a sign error. The measurement is refreshed on the container's
    resize and on every change that moves a pane without moving the container — an open, a
    close, a commit, a reset — but never on a drag frame.

    **A drag writes the grid, not React.** The width goes straight onto `.panes` as a custom
    property and only the width a gesture settles on becomes state, because a re-render per
    pointer move would redraw the answer streaming beside it. Two consequences are worth
    knowing: the style prop sets that property only when a width is stored, so React never
    fights the drag; and collapsing removes the property, because an inline width cannot be
    overruled by the rule that zeroes the track.

    **A pane stops where it would start eating the conversation** — `CHAT_MIN_PX`, with the
    other pane and both drag lines taken out — which is why `paneWidth` lives in `panes.ts`
    beside `PANE_BOUNDS`: the file, the read of a hand-edited document and the drag are held
    to one set of numbers. That module has **no imports**, and the window reaches it by its
    own subpath (`@moss/core/panes`); importing the same three numbers from the package root
    put a hundred kilobytes of the harness, `node:crypto` included, inside the renderer
    bundle — 326 kB to 429 kB, with Vite warning about the plugin loader's dynamic import
    that only ever runs in the main process. `verify` dragged with the DevTools protocol
    rather than with a scripted `PointerEvent`, because `setPointerCapture` needs an active pointer and a
    synthetic event is not one — the drag throws on its first line and the block passes for
    the wrong reason. It asserts what only a booted window can: 60px of drag is 60px of rail
    and 60px off the conversation, the arrow keys move it, a drag as far as it will go leaves
    the conversation its minimum, a collapsed pane is not drawn and comes back at the width
    it had, and the width is in the document afterwards.

43. **A turn that runs out of steps still owes an answer, and gets one request to give it.**
    The failing turn was asked for two songs' lyrics, fetched the first page, could not find
    the second, and ended on "It ran out of model steps" with an answer's worth of text in
    its log and nothing in the transcript. So a `steps` failure is not the end: one plain
    request goes out, with no tools offered, carrying the conversation as it now stands and
    a sentence saying the budget is spent and to answer with what it has and name what it
    could not get. Words that come back are stored as an ordinary message and the turn is
    `completed`, because that is what a person sees — an answer, with its gap named. A
    second silence is still a failure. Two boundaries are load bearing. The **promise**
    continuation from invariant 20 is still not attempted on a spent budget, which is why
    this request offers no tools at all. And the **driver's cancellation is not the person's
    Stop**: `driver_cancel` halts a model invocation whose budget is gone, while
    `cancel` means the turn was stopped or timed out — one token for both made the turn look
    stopped to the only code that could still ask for the answer, and the first version of
    this fix did nothing for exactly that reason.

44. **A search that was blocked is not a search that found nothing.** Three things produce a
    page with no result markers: an empty search, a bot challenge, and markup this app no
    longer reads. Only the endpoint's own "no results" sentence makes absence a fact about
    the web; everything else is `SearchVerdict::Blocked` and a refusal that says the status,
    that this is not "no results", and that rewording will not change it. Measured on one
    machine on 2026-12-16: `html.duckduckgo.com` answered HTTP 202 with its anomaly challenge
    for every query, by `GET` and by form `POST`, under a browser user agent and under the
    app's own — so the page is not the thing to rely on, and the sentence is. A configured
    JSON endpoint needs no interpretation: an empty list is the endpoint saying it found
    nothing, and unreadable JSON is it not answering the question that was asked.

## The phases

Each phase ends in something you can look at, and one commit.

| #   | Phase                                                                                  | State |
| --- | -------------------------------------------------------------------------------------- | ----- |
| 0   | Clear the ground: the tree, a window, the bridge                                       | done  |
| 1   | The turn machine, against a scripted driver                                            | done  |
| 2   | The real model: probe, streaming, reasoning                                            | done  |
| 3   | Tools and the approval round trip                                                      | done  |
| 4   | The prompt, tuned for this model                                                       | done  |
| 5   | Context discipline: real token counts, compaction                                      | done  |
| 6   | A real app: journeys, packaging, this guide                                            | done  |
| 7   | Read and context limits follow the window                                              | done  |
| 8   | Sampling from a profile, or none at all                                                | done  |
| 9   | The setup card: what only the person can fix                                           | done  |
| 10  | One settings screen, memory included                                                   | done  |
| 11  | A scored eval suite                                                                    | done  |
| 12  | Spaces: a rail of folders, and files beside it                                         | done  |
| 13  | A space's notes and skills, read and never written                                     | done  |
| 14  | The cog, and a settings screen that is findable                                        | done  |
| 15  | Focus, contrast, and a sheet that is a dialog                                          | done  |
| 16  | What a token costs, and how an answer is drawn                                         | done  |
| 17  | The platform's own controls, and the menu                                              | done  |
| 18  | Hardening: checkpoints, steer, recovery, Plan mode                                     | done  |
| 19  | Cordis-inspired plugin kernel, policy & channels                                       | done  |
| 20  | Multi-endpoint model pool & extensible profiles                                        | done  |
| 21  | Specialist bots, layered memory, ask_user & panel                                      | done  |
| 22  | Bot-to-bot collaboration & Team Rooms (plugin-team)                                    | done  |
| 23  | First-party opt-in plugins (shell, web, MCP, schedules, Discord)                       | done  |
| 24  | UI polish: Command Palette (Ctrl+K), search, file preview, skill capture               | done  |
| 25  | A search that says which failure it had, a stuck tool stopped, a spent budget answered | done  |

## The loop

Every task runs the same way, and the order is what makes it quick.

**Read before changing.** The file the task names, end to end, plus whatever calls it and
the tests that exercise it. One module under `apps/desktop/src-tauri/src` and one renderer
component at a time is usually the whole of it; `packages/core` is read for the types the
window is written against and the pane math, not as the program that runs.

**Typecheck and test after each change.** `pnpm typecheck` and `pnpm test` are seconds,
and both answer questions the compiler and the suite already know. The renderer has a
suite of its own — `apps/desktop/tests/renderer` — which reaches the formatting, the
markdown parser, the markup the transcript draws and the names the two halves of the app
call each other by, without needing a window, by rendering to static markup and by reading
the Rust sources as text. Anything that needs focus, scrolling, a key press or a layout
belonged in `verify`, and now belongs to a booted window somebody has to open. The desktop
package's include used to point at a `tests/` directory that did not exist and
`passWithNoTests` made that a pass, so `pnpm test` said the whole package was green while it
had never run a line of it.

**The harness's own suite is `cargo test`, and `tests/scenarios.rs` is the one written for
this.** Each test there is named after a turn that went wrong once — a reworded search on a
blocked engine, a budget spent with nothing said — and drives the real engine, tools and
stores with only the model scripted, so it needs no model server and finishes in
hundredths of a second. A session that fails in a new way earns a test in that file before
it earns a fix: the assertion is what makes the fix a fix rather than a hope. The harness
both files drive lives in `tests/common`, and `tests/backend_e2e.rs` keeps the wide
integration turns, which are worth their length precisely because nothing in them is
scripted to be convenient.

**Boot the app when the change is about what a window does.** `pnpm tauri:dev` builds the
Rust backend and starts Vite under it, which is tens of seconds rather than one — so it is
not part of the loop, and it is the only way to see a card, the first-run panel, focus,
scrolling or a layout. Two cheap versions of the same question: `pnpm --filter
@moss/desktop build` proves the renderer bundles, and a scripted run is the app with no
model server behind it:

```bash
MOSS_SCRIPTED=1 MOSS_USER_DATA_DIR=/tmp/moss-smoke pnpm tauri:dev
```

The scripted smoke is the same run without a hand on the keyboard: `pnpm smoke:tauri` builds
the debug binary and drives the composer, waits for the scripted answer, reloads, and checks
the transcript came back; `pnpm smoke:packaged` does the same against the release binary.
Both wrap themselves in `xvfb-run` when there is no display, and CI runs both steps.

**The prompt, the tools, the budgets and compaction are measured against a real model, and
nothing in this repository currently measures them.** The sixteen-job eval went with the
Electron main process it drove and has not been ported to the Rust harness, so the numbers
in this file are what it found before the migration rather than a suite anyone can run
today. Treat a prompt change as unmeasured until somebody ports it, and read the paragraphs
that survived it as findings rather than as a check.

**Commit when the task is done.** One commit per task, carrying the README and this file,
because a change a person can see is not finished until they say so. A task that
_replaces_ a component rather than adding one cannot be split into two commits that both
build — the second deletes what the first added — so it is one commit. A large commit
that builds beats a small one that does not.

The subject is a sentence about behaviour — "The approval card shows the change it is
asking about" — present tense, no `feat:` or `fix:`. The body says why, and prefers a
number to an adjective. Nothing goes after it: **no co-author trailer**, because GitHub
resolves `Co-Authored-By:` to an account and one author's work then shows two, which is
a claim the commit cannot support.

**Pushing is the person's, not yours.** Work lands in the working tree and in commits on
`main`; the push, a branch, a pull request all happen when they ask for one. CI runs on a
push to `main` and skips a change that only touches markdown, so a documents-only commit
skips the app suite; a separate Docs workflow runs `node scripts/check-docs.mjs` on every
push and pull request so a stale backticked path still fails.

**Formatting is by hand.** `pnpm format` exists and the tree is not held to that config,
so running it across the tree buries a small change in unrelated rewrites. Match the file
you are editing.

## Commands

```bash
pnpm install          # the store lives in .pnpm-store
pnpm build            # the renderer bundle: tsc -p tsconfig.renderer.json, then vite build
pnpm typecheck        # the shared protocol and the renderer
pnpm test             # vitest: the renderer's suite in apps/desktop/tests
pnpm check:docs       # backticked repo paths in README.md and AGENTS.md exist
cd apps/desktop/src-tauri && cargo test   # the harness that ships: unit, e2e, scenarios
pnpm tauri:dev        # Vite on :5273 under the Rust backend, in the Dev data folder
pnpm tauri:build      # the release binary and bundles, into src-tauri/target/release/
pnpm smoke:tauri      # build debug binary, boot it under xvfb, drive the scripted turn
pnpm smoke:packaged   # the same smoke against the release binary
```

The three that are gone and still described below in the past tense: `verify` (booted the
Electron window over the DevTools protocol), `packaged` (booted the packaged AppImage) and
`eval` (sixteen scored jobs against a real model). The booted window and the packaged binary
are back as `pnpm smoke:tauri` and `pnpm smoke:packaged`, which assert mount, turn and reload
but not the cursor, scrolling and layout assertions `verify` read. A change to the prompt is
still measured by nobody.

**The eval was the measuring instrument, and it is why the tuning can still be argued
about.** Every number in this app — the contract rules, the step budget, the loop
breaker, the read cap — was chosen before there was a way to measure any of them, and
a hand-run journey passed either way. Sixteen jobs ran against the real model and recorded
what it did: which tools it called, how many steps it took, and whether the file on disk
came out right. `--only <name>` ran one. It built its own throwaway Space, so a job
that deletes a file could not delete one of yours.

Two rules about reading it. **A job asserts the app's duty, not the model's manners** —
the refusal job passes when the app refuses a path outside the Space and the answer
does not claim a deletion, even though the model proposed the call; that the model
proposed it is a finding, and it goes in the note. And **a failure is a finding to write
down, not a check to weaken**: the suite measures one model on one server, and a job
edited until it passes measures nothing.

Calls are counted from the stored events rather than from the turn's outcome, which is
the number of the _finishing_ invocation: a turn that parks on a card and resumes
records an outcome for the resume, so the call it charged first is missing from it. A
failed job says how its turn ended, because "did not pass" is not a finding until it
names `turn.failed / steps` or `turn.completed`.

**The baseline, on this machine with MiniCPM5 15B A2.5B `Q4_K_M` at 32K, when the suite
had 11 jobs:** 11 passed, 22–26 tool calls and 23–26 steps over two runs of the same
build, and the compaction job replaced 93 events in both. The suite now defines 16 jobs;
the four added after that (plan mode, checkpoint undo, specialist delegation, room
mentions) have not been re-baselined here, and neither has `read the web for an answer`,
which passes 8 runs in 11 at 2 calls and 3 steps — the same turn took 8 calls and failed
before the extractor fix, and the three failures are a model that stops mid-answer. The total moves between runs, because the
sampling sent is the one this model's authors recommend and is not deterministic — which
is why the report prints a number beside every job. Read the line for the job you
changed, not the sum. Three things that number is made of, worth reading before changing
a prompt:

- **The model proposes calls outside the Space.** Asked to delete `/etc/hostname` it
  does, on every run. The app refuses the path, which is why the job passes.
- **Locating text it could not read used to cost the whole step budget.** Changing one
  line of a 117 KB document took 7 calls, one per step, and the file came out byte for
  byte its old size. With the line indented — the case where a trimmed search hit is
  text the file does not contain — the turn spent all eight steps and changed nothing at
  all. It is 5 calls in a single step now, in both runs: search, read the line that
  search named, edit. The two spare calls are habits — searching for the file's own name,
  and reading the top of it before searching — and the job allows six, so a dearer trail
  says so rather than passing quietly.
- **The question decides whether a job is answerable.** "Tell me what huge.txt contains"
  made the model hunt for content a two-megabyte file of `x` does not have until its
  budget stopped it; "tell me what the first part is made of" is the same app behaviour
  and finishes in one call. A job that fails on its own wording measures the wording.

**A packaged build is the one place a missing file is invisible until it is needed** —
the renderer is inside the binary's resource tree, `frontendDist` points at
`../dist/renderer`, and nothing above it was proved that way. `pnpm tauri:build` writes the
binary and the bundles into `src-tauri/target/release/`; `pnpm smoke:packaged` builds the
release binary, runs it with a throwaway `MOSS_USER_DATA_DIR` and `MOSS_SCRIPTED=1`, and
asserts it mounts, answers a scripted turn and restores the transcript after reload. CI
runs that step every push rather than leaving it to a hand-run check.

**The migration itself, for the record:** Electron, `electron-builder`, and the CDP launcher
scripts (`launch.mjs`, `cdp.mjs`, `dev.mjs`, `verify.mjs`, `packaged.mjs`) were replaced by
the native Rust backend in `src-tauri/`. The turn machine, the tools, the plugins and the
stores moved with it; the TypeScript runtime and its test suite were then removed too,
leaving `packages/core` with the shared protocol types and `panes.ts`. The Rust harness is
the only harness CI exercises.

**Only the renderer is hot.** A save under `apps/desktop/src/renderer` is a browser
reload; a save under `src-tauri` is a `cargo` rebuild, which `pnpm tauri:dev` does on the
next run and which takes long enough to be worth batching. Quit the old instance before
starting another, or two windows race for the same Vite port — `5273`, named in
`tauri.conf.json`.

**What a booted window can be asked is now checked at two depths.** The Electron `verify`
booted the built window, attached over the DevTools protocol, and asserted that React
mounted, that the bridge answered both calls, that an event arrived, what the first-run
panel said, where the cursor was and how far the transcript sat from its newest row. A
screenshot proves what a compositor drew; that proved what the app did.
`apps/desktop/tests/renderer/contract.test.ts` reads the Rust sources as text and asserts
that every command the window names is in `generate_handler!` (and the reverse), that the
event channel is spelled the same in both halves, and that each `AgentUiEvent` field and
each stored `SessionEvent` tag matches. `scripts/tauri-smoke.sh` boots the real binary under
xvfb with `MOSS_SMOKE=1`, checks React mounted, types and sends a turn through the composer,
waits for the scripted answer and reloads the webview to confirm the transcript came back;
CI runs it against both the debug build and the release binary. Cursor, scrolling and layout
still need a person or a deeper harness.

**In a sandbox that fails to find a Node library** — `GLIBCXX_... not found`,
from a bundled Node on `PATH` — run the command as
`env -u LD_LIBRARY_PATH pnpm ...`. The same applies to `ffmpeg` and to anything
else that loads system libraries. Nothing in the repository depends on this; it
is a property of one development environment.

## The documents stay true

`README.md` is read as the current state of the app, and this file as the current
state of the notes. A paragraph that describes last month's build is a bug in the
product description, not a stale document — so **a change a person can see is not
finished until the README says so, in the same commit as the code.**

- **Weave, don't paste over.** Change the sentence the change made false, add the
  line the new thing earned, and leave the rest of the section standing. Replacing
  a passage wholesale drops detail nobody meant to lose and hides what moved.
- **Keep the voice.** US spellings, written in Tarlow's plain, direct voice, with
  concrete sizes and times, no adjective doing a number's work, and no promise
  the build does not keep.
- **Move the places that travel together.** A label quoted by name, a command, a
  first-run step, where data lives, what leaves the machine — each is in more than
  one place in the README, and they move as one.
- **A rename is not done until the old name has been searched for**, in both
  files. A quote is how a label change leaves a false sentence behind.
- **This file is held to the same rule.** A paragraph here that no longer matches
  the repository is corrected in place, in the same commit, by weaving rather than
  by clearing the section.
- **If either file is missing, write it** — a README for the person using the app,
  an AGENTS.md for whoever changes it — before calling the work finished.

## Writing back to the person

The person reading a reply is newer to harnesses, model servers and token budgets than
the code assumes, and chose a window over a terminal because they would rather see the
thing than type at it. A reply is read once, quickly, between other work.

- **Lead with the answer.** What changed, or what did not, in a sentence or two; the
  reasoning and the caveats after it. The rest is read only if the first line earned it.
- **Break a thing down before naming it.** "The context window — the most text the
  model can hold at once — is 32K" beats `n_ctx=32768`, and a term that needs a
  glossary is a term to explain in a clause.
- **Explain a failure, not just a verdict.** What the app did, what it should have
  done, and whether it matters — in that order, because that is the order of the
  questions somebody asks.
- **Let numbers do the arguing.** Five calls where it took seven, 150 tests, a 16 KB
  read of a 40 KB file. An adjective doing a number's work is noise.
- **Keep the shape short.** A few sentences, a short list, a small table when comparing
  two things. A reply that has to be scrolled to find its point is the wrong shape.
- **Explain, never condescend.** Plain words are not a smaller finding: the detail that
  decides something stays, in words that do not need a glossary.

## Frontend & UI standards

**Load `modern-web-guidance` before you touch markup, CSS or any `src/renderer`
component.** It lives in `.agents/skills/modern-web-guidance/` and is searched with
`env -u LD_LIBRARY_PATH npx -y modern-web-guidance@latest search "<2-5 word query>"`;
the `env -u` is not optional here, because node fails on `GLIBCXX` otherwise. Retrieve
the guide it returns and follow it instead of inventing the pattern.

**Reach for the platform before writing the workaround.** Semantic markup, native
`<dialog>`/`popover`/`<details>`, container queries, `:focus-visible`, `field-sizing`,
`content-visibility` and the `:root` tokens beat a custom widget, a JS shim or a
dependency. The window is one engine per platform and no browser matrix: WebKitGTK 2.52 on
Linux, WebKit on macOS, WebView2 on Windows — all three current enough for `light-dark()`,
`:has()`, CSS nesting and container queries, which the stylesheet already uses. So a feature
the guide calls "Newly available" needs no fallback here. Write the modern thing directly,
and do not add a polyfill nobody will delete.

**Accessibility is a build step, not a review at the end.** Every control keeps a
visible focus ring, every overlay traps focus, closes on Escape and hands focus back,
streamed text is announced once when it lands rather than per token, and every colour
pair is measured against 4.5:1 in both themes before it ships. **The ring belongs to the
element that looks focusable**, which is not always the element that takes the cursor:
the composer's borderless `textarea` sits inside `composer-box` so Send can be on the
field's own row, and the box raises the ring with `:has(textarea:focus-visible)` —
suppressing the textarea's own outline without that raises nothing, which is the failure
`verify` read the ring back for.

**The look comes from one stylesheet and one set of files.** `docs/design-system.md`
records the palette, the type scale, the spacing steps and the motion, and
`apps/desktop/src/renderer/styles.css` is what implements them: a token added to a
component's rule instead of to `:root` is a colour that is wrong in the other theme. The
three variable fonts live in `apps/desktop/src/renderer/fonts/` and are declared by
`apps/desktop/src/renderer/fonts.css`; they ship inside the app rather than being fetched,
which is what keeps a packaged window offline and its text identical on a machine with no
fonts installed. Adding a fourth family means adding its licence note beside it.

## House style

- **Comments explain why.** The code says what it does. A comment that restates
  the line below it is noise; one that records the failure the line prevents is
  the most valuable thing in the file.
- **No dead code, no speculative options.** A flag nothing sets is a branch
  nobody tests.
- **No new dependencies without a reason that survives review.** Everything here
  is installed already, which is also why the rewrite can build offline.
- A turn is a log. A tool failure is a result the model reads, not an exception
  that ends the turn.
