# Moss Agent

A desktop agent for a model you run on your own computer.

You type; it answers, and it can read and write files in one folder you choose.
It ships no model, downloads none, and starts no server of its own — it talks to
a model server you are already running, at `http://127.0.0.1:8080/v1` by
default. The reference setup is llama.cpp with **MiniCPM5 15B A2.5B `Q4_K_M`** at
a 32K context window.

## Where this is

**This is a rewrite in progress, and it now talks to a real model.** Point it at
your server and it answers, streams, and shows its thinking when the model thinks.
The header badge tells you what the server reports: the model, its context window,
and whether its template can render tool calls at all.

What works today: a conversation appended to a file that survives a reload; answers
streamed from your server with its reasoning kept and replayed; seven tools —
read, list, search, write, move, delete and the time — confined to a folder you
choose in the Space panel; an approval card before anything is replaced or deleted,
which survives quitting and reopening; memory that crosses conversations — tell it
your name in one and ask in another, and it is written down before the answer that
needs it, not by the model remembering to write it; and compaction, so a conversation
that outgrows its window is summarised rather than refused. The summary is a new line
in the conversation, folded in the transcript where the messages it replaced used to
be, so you can open it and see what the app decided you had said.

What does not yet: a packaged app. Today running it means `pnpm dev`.

The previous build is not gone. It is tagged `pre-rewrite` in git, and its
conversations live in `Moss Agent` in your application-data folder, which this
build deliberately does not open.

## Running it

```bash
pnpm install
pnpm dev                    # the window, in development
pnpm --filter @moss/desktop verify   # boot it and prove it works
```

You need Node 20.19 or newer and pnpm 11. There is nothing else to install: no
account, no key, no download.

## What is left

One phase: a packaged app that sets itself up on a clean machine, with the journeys
that prove it.

Not in this build: hosted providers and API keys, connectors, scheduled jobs, a
tray, several bots, or a file editor. A window, one conversation, eight tools and
a folder.

## Licence

Apache-2.0. See `LICENCE`.
