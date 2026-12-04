# Connect your own tools

Marimo Bot is a universal app, so it does not carry anyone's dashboard, task
board or project tracker. It carries a way to reach one. This page is that way:
a small program you run on your own machine becomes a set of tools a bot can
call, without a line of this repository changing.

The rule behind it is invariant 37 in `AGENTS.md` — a personal workflow is an
extension, not a capability. A feature the core app grows is a switch; a feature
that belongs to you is a tool server.

## What you need

1. **A tool server.** Any program that speaks the Model Context Protocol (MCP)
   over stdio or HTTP. Your dashboard already has to exist; this is a front door
   onto it.
2. **A connector entry.** One entry in Settings → **Connectors**, either typed in
   by hand or offered as a preset by a plugin folder.
3. **A skill.** Optional, and the part people skip. It is how the model learns
   your house rules — which tool does what, what a good task line looks like, and
   what to say when the server is not there.

The worked example beside this page, `docs/connectors/example/`, is all three:
`dashboard.mjs` (a dependency-free server), `plugin.json` (the preset), and
`skills/dashboard/SKILL.md`.

## The wire

For a `stdio` connector the app spawns your command with the arguments you gave
it and talks newline-delimited JSON-RPC 2.0. You need to answer four things:

- `initialize` → `{protocolVersion, capabilities: {tools: {}}, serverInfo}`. Echo
  the version the client asked for. Claim only the capabilities you implement:
  one you claim and do not answer is a call the client makes and waits on.
- `tools/list` → `{tools: [{name, description, inputSchema}]}`. `description` is
  the whole of the model's knowledge of the tool, so write it for the model.
  `inputSchema` is JSON Schema; close it with `additionalProperties: false`.
- `tools/call` → `{content: [{type: 'text', text}], isError?}`. A refused call is
  a result with `isError`, not a JSON-RPC error — an error looks the same as your
  server being down.
- Never answer a notification. It has no `id` and no result is being awaited.

For an `http` connector you give a URL instead of a command, and the app speaks
the Streamable HTTP transport to it. Plain `http` is accepted only on loopback,
so a token is never sent over the network in the clear.

## What the app does with the names

A server named `dashboard` offering `add_task` becomes one tool called
`mcp_dashboard_add_task`. The prefix is not decoration: the model sees one flat
list, and without it your `read_file` and this app's own `read_file` would be two
tools with one name.

- The server's name is lower-case letters, digits and underscores, up to 32
  characters, because it has to leave room for the tool's own name inside the
  64-character limit the model's API enforces.
- Two servers with one name are refused, and so are two tools that fold to one
  name after the prefix. A collision fails the connection loudly rather than
  letting the later tool shadow the earlier one.
- A server's tool can never take a built-in tool's name. The reserved set is
  every built-in name, including ones this bot has switched off.

## Adding it

Settings → **Connectors** → add. Give it a name, choose **A command on this
computer** or **An HTTP endpoint**, and fill in what that choice needs. Then:

- **Trusted** decides whether its calls ask first. An untrusted server takes the
  same approval path as `write_file`: one card per call, naming what it will do.
  That is the default, and it should stay the default for anything that can
  write.
- **Your bots → Tools** decides which bots may use it at all. A connector a bot
  was not granted is not in its tool list — not refused when the model tries it,
  simply absent, so the prompt never advertises it.
- A secret is an environment variable or request header whose value lives in the
  secret store. It is written encrypted unless you tick the box that lets the
  background runner read it, and its value never crosses to the window.

A bot that needs a connector it does not have can ask for one: the request waits
in **Learning** until you answer it.

## Shipping it as a plugin

If you want other people to connect your dashboard with one click, put a
`plugin.json` in a folder with your server and declare a connector preset — see
`example/plugin.json`. Enabling the plugin offers the preset in the Connectors
card; trust, the secret and the per-bot grant stay the person's decisions,
because a plugin cannot grant a tool, answer a card, or write a profile.

Two caveats worth knowing before you try it:

- A `stdio` preset's `command` and `args` are spawned by the app, not by the
  plugin, so a relative path resolves against the app rather than your folder.
  Put an absolute path in the preset, or document the one edit the person has to
  make.
- A plugin can also contribute a read-only skill, which is the natural home for
  the house rules. Keep the skill beside the server so they cannot drift: a tool
  description and a skill that disagree teach the model two different things.

## When it goes wrong

- **The server is not running.** You get a sentence in the turn, and the model
  can tell the person or try something else. A dead server is a routine condition,
  not a failed turn.
- **A call throws.** Answer it with `isError` text. Every tool call must have a
  result, or the engine refuses that request and every later turn of the
  conversation.
- **The manifest is malformed.** The plugin card lists the problem instead of
  skipping the folder, so the reason is visible where you can fix it.

## Try it

From this repository, with the example writing to a scratch file:

```bash
MARIMO_DASHBOARD_FILE=$PWD/.marimo-dashboard.json \
  node docs/connectors/example/dashboard.mjs
```

It waits on stdin. To use it in the app, open Settings → **Connectors**, add a
server named `dashboard` with the command `node` and the absolute path to that
file as its argument, grant it to a bot, then ask: *"add a task to feed the
chickens"*. One line back is enough — "Added "feed the chickens". 1 still to
do." — and the list in `.marimo-dashboard.json` is the proof.
