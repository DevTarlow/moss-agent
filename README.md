# Moss Agent

A desktop agent for a model you run on your own computer.

You type; it answers, and it can read and write files in one folder you choose.
It ships no model, downloads none, and starts no server of its own — it talks to
a model server you are already running, at `http://127.0.0.1:8080/v1` by
default. The reference setup is llama.cpp with **MiniCPM5 15B A2.5B `Q4_K_M`** at
a 32K context window.

## Where this is

**A rewrite, finished for this scope.** Point it at your server and it answers,
streams, and shows its thinking when the model thinks. The header badge tells you what
the server reports: the model, its context window, and whether its template can render
tool calls at all.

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

**Settings** is one screen, opened from the model badge in the header. It has the
server, the folder the file tools are confined to, how the model is asked to sample,
what a turn may spend, and memory — the last of which you can read and correct, because
an agent that remembers things about you should show you what it wrote. A turn that
runs out of one of those allowances says which one stopped it, how far it got, and
which control in that screen raises it.

**Test connection** in that screen is a diagnosis, not a green dot. It says what
the server reported — the model, the window, whether its template can render tool
calls, and the sampling default it would use — and then splits what is left by who can
fix it: the flags only a restart can change come with the command to paste, and
everything the app has already worked around says so, so you are not sent looking for
a setting that is covered.

What it does: a conversation appended to a file that survives a reload; answers
streamed from your server with its reasoning kept and replayed; nine tools —
read, list, search, write, edit, move, delete, the time and memory — the file
ones confined to a folder you choose in the Space panel, and a read cut short,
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
file editor. A window, one conversation, nine tools and a folder.

## Licence

Apache-2.0. See `LICENCE`.
