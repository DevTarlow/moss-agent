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
streamed from your server with its reasoning kept and replayed; the model card at
the top right, which is the whole of Settings; and underneath it, a turn machine
with tool calls and approval cards that is exercised by a scripted driver rather
than by tools.

What does not yet: the real tools, memory, and choosing a folder. A tool call in a
real conversation is not possible until phase 3, so ask it questions rather than
favours.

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

## What it will be

In the order it is being built:

1. One conversation at a time, with a rail of past ones, and every message
   appended to a file so a reload shows what the conversation contains.
2. Streaming answers from your model server, with its thinking shown when it
   thinks, and the context window it reports in the header.
3. Eight tools — read, list, write, move, delete, search, the time, and memory —
   each confined to the folder you choose, and an approval card before anything
   is replaced or deleted.
4. A prompt and a memory written for this class of model, so it stops confusing
   your name for its own and stops copying instead of renaming.
5. Real token counts and compaction, so a long conversation keeps answering
   inside 32K rather than failing at the model server.
6. A packaged app that sets itself up on a clean machine.

Not in this build: hosted providers and API keys, connectors, scheduled jobs, a
tray, several bots, or a file editor. A window, one conversation, eight tools and
a folder.

## Licence

Apache-2.0. See `LICENCE`.
