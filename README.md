# Moss Agent

A desktop agent for a model you run on your own computer.

You type; it answers, and it can read and write files in the folders you give
it.
It ships no model, downloads none, and starts no server of its own — it talks to
a model server you are already running, at `http://127.0.0.1:8080/v1` by
default. The reference setup is llama.cpp with **MiniCPM5 15B A2.5B `Q4_K_M`** at
a 32K context window.

## Where this is

**A rewrite, finished for this scope.** Point it at your server and it answers,
streams, and keeps its working out of your way: the thinking folds behind one line —
**Thought for 6s** — that you can open if you want to read it. The box keeps the cursor
between turns, so answering back is type and Enter rather than a click to get back in,
and it grows with what you write, up to nine lines, so a long question is one you can
re-read before sending. While an answer is arriving Enter starts a line rather than sending,
so a follow-up can be written during it and sent when it finishes.
The header badge tells you what the server reports: the model, its context window, and
whether its template can render tool calls at all.

**An answer is drawn as it was written.** Fenced code arrives as a block — monospace,
scrolling sideways rather than wrapping, with the language it named above it and a copy
button beside that — and inline `code` in a sentence stays inline. Everything else is
shown as the plain text it is. For an agent whose answers are mostly patches, a
transcript that printed the backticks was a transcript you had to read past.

**Every message says when it was sent.** The clock time sits under the bubble, and the
whole instant — seconds and year included — is its tooltip. The conversation is filed by
day rather than dated on every line: **Today**, **Yesterday**, and then the date, with the
year only when it is not this one. So a conversation reopened a week later says when it
happened instead of leaving you to work it out from the order things are in. Nothing is
stored for it: the time has been on every line of every conversation file since they
existed, and this is the window reading it.

On a tool row the time sits beside whether the call worked, and both wait until you hover
over that row — `ok` forty times down a transcript is one word and a clock, while a refusal,
a call still running and a card waiting all stay visible in their own colour. A failure is
then found in one pass rather than by checking every row.

For the model it is built around, MiniCPM5 15B A2.5B, it also sends that model's own
sampling numbers on every request — the ones its authors recommend — so a turn does
not inherit a server default that makes it repeat itself. For a model it does not
recognise it sends none at all, and your server's settings stand.

**The first window says what is missing.** Nothing answers on a fresh install, because
the app starts no server and downloads no model, so instead of an empty chat it shows
one panel: the address it tried, the command that starts the server this app is built
around with **Copy the command** beneath it, and **Test again**, which asks that
address once more. Start a server, press it, and the panel is gone — no restart of the
app. Settings holds the same command, and points the app at a server you already run.

Changing part of a file is its own tool. `write_file` sends a whole file back — fine
for something short, wrong for anything long: it costs the file's tokens a second time,
and a file bigger than one read cannot be sent back at all, which the app refuses rather
than truncating. So `edit_file` takes the exact text to change and what it becomes,
refuses a snippet it finds twice rather than guessing which one you meant, and asks
before it writes.

Finding the text to change is the other half, and it was the expensive one. A search
answers as `path:line: text`, with the line exactly as the file holds it —
indentation included — so what you are shown is what you can hand to `edit_file`,
instead of a tidied version it has to read the file again to recover. A search takes
one file or a whole folder as its place to look. Reading a large file is a window
rather than a beginning: the result says which line to carry on from, and takes the
line to start at, so reaching the end of a long document is a few reads rather than
the same one repeated. `edit_file` quotes the line back as it now reads, so nothing
has to be checked twice.

**Settings** is one screen, opened from the cog in the top right — or by clicking the
model badge, because a status you want to change should answer to being clicked. It
closes on `Escape`, on the Close button, or on a click outside it, and while it is open
it keeps the keyboard: `Tab` stays inside the screen and comes back out to the cog
afterwards, because a panel that covers the window should not let you type into what is
behind it. It
has the server, the folders the file tools may work in, how the model is asked to
sample, what a turn may spend, and memory — the last of which you can read and
correct, because an agent that remembers things about you should show you what it
wrote. A turn that
runs out of one of those allowances says which one stopped it, how far it got, and
which control in that screen raises it.

**Spaces are folders, and the conversations live inside them.** The rail on the left is
the list of folders you have added, and each one opens into the conversations that
happened in it, with a **New conversation** row under them. A conversation is started
inside a space and stays there: it records which folder it works in the first time it
is written, so the rail can file it without asking you, and its tools stay confined to
that folder even if you go on to click somewhere else. Choosing a space both selects it
and starts a conversation in it, which is what makes the click do something you can
see.

The right-hand pane is then a file manager for whichever space you are looking at: the
folder's name, what is in it, and its path at the bottom. One directory is read at a
time, on the click that opens it, because a project folder holds more files than a pane
can show, and the arrow beside **Files** reads everything that is open again — for the
file another program wrote while the window was open. A folder that has been moved or
unmounted says so where it sits rather than disappearing, and a symlink pointing outside
a space is marked as a link and not opened, because that is exactly the path the file
tools would refuse.

Forgetting a folder takes it out of the rail and touches nothing on disk, and it asks
first — naming the folder, its path, and how many conversations will be left behind.
Those conversations do not vanish with it: they move under **No folder**, keep their
history, and lose their file tools, because the folder a turn works in is the folder the
conversation recorded and not whichever one you happen to be looking at. Add that path
again and they find it, since a space is its folder and the same path is the same space.
The foot of the rail says which folder a new conversation will land in, which is not
always the one the mark is on: the mark follows what you are reading. A conversation
whose file cannot be read is listed as damaged with the line it is damaged at, rather
than disappearing from the list it belongs to.

**The rail is a keyboard list.** The whole rail is one tab stop: Tab lands on the
conversation you were last in, the arrows walk up and down the list, `Home` and `End` go to
its ends, and Enter opens the one you are on. `ArrowRight` steps onto that row's ⋯ and
`ArrowLeft` comes back, so the actions on a conversation are reachable without a mouse and
without a stop per row — forty conversations used to cost forty presses of Tab before the
transcript, the composer or the file pane could be reached at all. Every row and folder has
a visible focus ring, so where you are is never a guess, and the ⋯ menu is a keyboard menu
too: it opens onto its first item, the arrows walk it, `Enter` picks and `Escape` closes it
and puts you back on the row you opened it from. The list is read from the conversation files
and remembered between reads — a stat per conversation rather than a re-read — which is what
keeps a hundred conversations from costing anything each time you send a message.

**Two shortcuts live in the menu**, under **Conversations**: `Ctrl`/`Cmd`+`N` starts a
conversation in the folder you are looking at, which is what that folder's own row does,
and `Ctrl`/`Cmd`+`K` opens the search box. They are in the menu because that is where a
shortcut can be found without reading the source. There is deliberately no reload on
`Ctrl`/`Cmd`+`R`: it would throw away what you were typing and the answer arriving.

**A row says what it is doing.** Under each name is how many messages it holds and how
long ago it moved; a small dot means a turn is running in it, and **needs you** means a
card is waiting for an answer — including in a conversation you are not looking at, which
is otherwise a question you would never hear. A reply that failed or was stopped says so
there too, and the transcript says what happened in words rather than quoting the server
back at you: a connection that was refused reads as the address it tried and what to do
about it, not `fetch failed`. A conversation with a card waiting moves to the top of its
folder while it
waits. The magnifier beside the plus finds a conversation by name, which is the difference
between a rail of twelve and a rail of two hundred.

**A folder has a name, a position and a menu.** The ⋯ on a folder's row renames it, shows
it in your desktop's file manager, or forgets it. Renaming changes the label and nothing
else: the row is a name over a path, and a conversation records the folder, so a rename
cannot lose it one. Rows drag to reorder and `Alt` with `↑`/`↓` does the same from the
keyboard; the order is the settings file's own, so it is still there tomorrow, and
dragging a folder never changes what a conversation points at.

**A conversation has a name and a menu.** The ⋯ on its row opens **Rename**, **Archive**
and **Delete**. Renaming edits the row in place and writes a new line to the
conversation rather than rewriting the first one, so the message it was started with is
still the first line of the file and the name is the newest thing it says about itself.
Archiving moves it under **Archived** at the foot of the rail and keeps the file —
putting it back is the same menu item again. Deleting is the only thing in this app that
destroys something: it asks first, names the file, refuses while a turn is running in
that conversation, and has no bin behind it.

**A space can carry its own instructions, and the app only ever reads them.** Put an
`AGENTS.md` at the root of a folder and its conventions go into every prompt for that
space — capped at 2,000 characters, with a note saying where to read the rest, and
always beneath the app's own rules rather than above them. Put a procedure in
`.agents/skills/<name>/SKILL.md` and the turn is told it exists, what it is for, and the
path to read it with the file tool it already has; that is why there is no tenth tool
and no schema spent on one. Frontmatter's `description`, or the first heading, becomes
the one line the model sees.

Nothing is created for you. Adding a folder writes no files into it, so a space stays
exactly the folder you pointed at — and if you want those files, you write them, which
is also how you know what is in them.

**Test connection** in that screen is a diagnosis, not a green dot. It says what
the server reported — the model, the window, whether its template can render tool
calls, and the sampling default it would use — and then splits what is left by who can
fix it: the flags only a restart can change come with the command to paste, and
everything the app has already worked around says so, so you are not sent looking for
a setting that is covered.

What it does: a conversation appended to a file that survives a reload, filed under
the folder it was started in; answers
streamed from your server with its reasoning kept and replayed and the transcript
following the newest word, until you scroll up to read something, at which point it
leaves you there; nine tools —
read, list, search, write, edit, move, delete, the time and memory — the file
ones confined to the folder of the conversation you are in, and a read cut short,
with a note saying so and naming the line to carry on from, when a file is
bigger than one turn can hold; an approval card before anything is replaced,
edited or deleted, which shows the change itself — the text going and the text
arriving, or what a delete would take away and how big it is — and survives
quitting and reopening; memory that crosses conversations — tell it your name in
one and ask in another, and it is written down before the answer that needs it,
not by the model remembering to write it; and compaction, so a conversation that
outgrows its window is summarised rather than refused. The summary is a new line
in the conversation, folded in the transcript where the messages it replaced
used to be, so you can open it and see what the app decided you had said.

If the window ever runs into something it cannot draw, it says so and offers a reload
rather than going blank — nothing is lost when you take it, because the conversation is
a file and reloading reads it back.

It also builds into an AppImage, so the last phase is done: `pnpm
--filter @moss/desktop package` writes `apps/desktop/release/Moss Agent-0.2.0.AppImage`,
which runs as one file on a Linux machine with nothing installed. The build is
unsigned and Linux only, so your desktop will ask whether you meant to run it.

The previous build is not gone. It is tagged `pre-rewrite` in git, and its
conversations live in `Moss Agent` in your application-data folder, which this
build deliberately does not open.

## Running it

```bash
pnpm install
pnpm dev                              # the window, in development
pnpm --filter @moss/desktop verify    # boot it and prove it works
pnpm --filter @moss/desktop eval      # eleven jobs, scored, against your server
pnpm --filter @moss/desktop package   # build the AppImage
pnpm --filter @moss/desktop packaged  # boot what that built
```

You need Node 20.19 or newer and pnpm 11. There is nothing else to install: no
account, no key, no download.

`verify` and `packaged` both boot a real window and drive it through its own bridge:
one from the source tree, one from the AppImage's unpacked directory. Neither needs a
model server — they run a scripted turn — so a green run means the window, the bridge
and the log are working, and `live` is what proves the model half against your
server.

`eval` is the one that tells you how good the agent is rather than whether it is
sound. Eleven jobs — rename a file, fix a typo in one line, find a word, list a folder,
add a line, refuse a path outside the folder, remember a name across conversations,
cope with a file too big to read, read two files, change one line of a 117 KB document
without resending the whole file, and survive a conversation longer than the window —
each scored against what ended up on disk. It reports the tools each turn
called and the steps it took, so a change to the prompt or the budgets has a number
next to it. It needs your server and a loaded model, and it is not run in CI; a failure
is a finding about that model, not a check to loosen.

## What is not in this build

Hosted providers and API keys, connectors, scheduled jobs, a tray, several bots, or a
file editor. A window, one conversation at a time, nine tools and a list of folders.

## Licence

Apache-2.0. See `LICENCE`.
