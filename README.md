# Moss Agent

A desktop agent for a model you run on your own computer.

You type; it answers, and it can read and write files in one folder you choose.
It ships no model, downloads none, and starts no server of its own — it talks to
a model server you are already running, at `http://127.0.0.1:8080/v1` by
default. The reference setup is llama.cpp with **MiniCPM5 15B A2.5B `Q4_K_M`** at
a 32K context window.

## Where this is

**This is a rewrite in progress. The window works and it answers, but the words
are canned.** A turn runs against a scripted driver, so the log, the streaming,
the tool lines and the approval cards are real while the model is not — which is
how they were finished and tested before anything was pointed at a server.

What works today: a conversation that is appended to a file and survives a
reload; a reply that streams; tool calls drawn with their results; an approval
card that asks before something is deleted, and is still there after you quit and
come back. Say something containing “delete” to see a card, or “fail” to see a
turn fail.

What does not: the model, the real tools, memory, and picking a folder.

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
