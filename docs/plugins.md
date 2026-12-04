# Write a plugin

A plugin is a folder of code that offers the assistant a few tools. The app
never loads that code into itself. When you switch a plugin on, the app starts
one child process for it, talks newline-delimited JSON-RPC 2.0 over that
process's stdin and stdout, and stops the process when you switch it off or quit
the app.

That boundary is the whole design. A plugin can use the network and the files
your user account can already reach, and it cannot draw a window, call the app's
IPC bridge, or import the app's modules. It offers tools; you decide whether it
runs, whether its calls ask first, and whether it may ask the assistant a
question.

This page is the author's guide. `docs/connectors.md` covers the other extension
point: an MCP server is a tool server the app connects to, rather than a process
the app starts.

## The folder

The app reads plugins from `userData/plugins/`. Use Settings → **Plugins** →
**Open the plugins folder** to find it. Each direct child folder is one plugin,
and its name has to match the manifest's `name`.

```
plugins/
  discord/
    marimo-plugin.json
    dist/
      index.mjs
```

A folder with no `marimo-plugin.json` is ignored. A folder whose manifest will
not parse is listed with the problem rather than skipped, so you can see the
reason where you can fix it.

## The manifest

`marimo-plugin.json` sits at the root of the plugin folder. It is the only file
the app reads before it starts the plugin.

```json
{
  "apiVersion": 1,
  "name": "weather",
  "version": "0.1.0",
  "description": "Read the forecast for a town.",
  "author": "You",
  "entry": "dist/index.mjs",
  "tools": [
    {
      "name": "forecast",
      "description": "Read the forecast for a town, in one or two sentences.",
      "readOnly": true,
      "inputSchema": {
        "type": "object",
        "properties": {
          "town": {"type": "string"}
        },
        "required": ["town"],
        "additionalProperties": false
      }
    }
  ],
  "connectors": [],
  "config": [
    {
      "key": "api_key",
      "label": "API key",
      "description": "The key from your weather service.",
      "secret": true,
      "required": true
    }
  ]
}
```

### Identity

- **`apiVersion`** is the contract version. It has to be `1`. A newer version is
  not guessed at; the manifest is listed with a problem instead.
- **`name`** is the plugin's name and its folder name. It is lower-case letters,
  digits, `-` and `_`, starting with a letter or digit, up to 24 characters. It
  becomes part of a tool name and a secret key, so a slash or a space would make
  both ambiguous.
- **`version`** is your own version string, up to 40 characters. The card shows
  it beside the name.
- **`description`** is one or two sentences for the card, up to 500 characters.
- **`author`** is optional, up to 120 characters.
- **`homepage`** is optional, and has to be a full URL.

### Entry or command

A manifest has exactly one entry point.

- **`entry`** is a JavaScript file, relative to the plugin folder, up to 200
  characters. The app runs it with its own binary as Node
  (`ELECTRON_RUN_AS_NODE=1`), so a plugin does not need Node installed on the
  machine. The working directory is the plugin folder. An ESM `.mjs` file is the
  reliable choice, because a `.js` file takes its module type from the nearest
  `package.json`.
- **`command`** is an executable and its arguments, as an array of 1 to 20
  non-empty strings. The app starts it directly, never through a shell, so
  there is no quoting, no glob and no `~` expansion. Use it when the plugin is a
  native program or another runtime. The working directory is still the plugin
  folder.

Either way the app sets `MARIMO_PLUGIN` to the plugin name, and adds the app's
own environment.

### Tools

**`tools`** is a list of up to 50 entries. Each one becomes one tool the model
can call.

- **`name`** is the tool's method name, with the same lower-case rule (starting
  with a letter or digit) and 24-character limit as the plugin name. The model
  sees the whole name as `plugin_<plugin>_<tool>`; the two limits keep that name
  inside what provider APIs accept.
- **`description`** is what the model is told, up to 1,000 characters. Write it
  for the model: what the tool does, what its arguments mean, and when not to
  use it. This is the whole of the model's knowledge of the tool.
- **`inputSchema`** is an optional JSON Schema object. It is documentation for
  the model and for a person reading the manifest. The app does not validate
  arguments against it, and it does not generate a second validator, so your
  tool has to check its own arguments and answer a refusal in plain words.
- **`readOnly`** is optional and informational. The card marks such a tool as
  reading only, and a future voice path can tell a read from a write. It does
  not decide the approval card: every plugin tool asks until the plugin is
  trusted.

The names in `tools` have to match the names your plugin answers. A name in the
manifest that the process does not handle is a tool the model can call and the
plugin refuses.

### Connectors

**`connectors`** is a list of up to 20 presets. A preset is a catalogue entry,
not a transport: pressing **Add connector** writes an ordinary MCP connector
into Settings, switched off, with the usual secret, trust and per-assistant
grant. The plugin is not involved in that connection afterwards.

- **`id`** is the preset's id inside this plugin, up to 48 characters. The app
  prefixes it with the plugin name, so it does not collide with another plugin's
  preset.
- **`name`** is the preset's display name, up to 80 characters.
- **`blurb`** is one sentence explaining what it connects to, up to 500
  characters.
- **`transport`** is `"stdio"` or `"http"`, and defaults to `"stdio"`.
- **`command`** is the executable and arguments for a `stdio` server. The app
  runs it, not the plugin, so a relative path is resolved against the app rather
  than your folder. Use an absolute path, or tell the person the one edit to
  make.
- **`url`** is the address for an `http` server. Plain `http` is accepted only
  on loopback.

### Config

**`config`** is a list of up to 30 fields the card asks for before the plugin
starts.

- **`key`** is the field's name in `config` or `secrets`, up to 64 characters.
- **`label`** is what the card shows, up to 80 characters.
- **`description`** is optional, up to 500 characters. Say where to find the
  value.
- **`secret`** decides where the value lives. A secret is written to the app's
  secret store under `plugin:<name>:<key>`, delivered in `initialize.secrets`,
  and never returned to the window. A plain field is an ordinary setting,
  delivered in `initialize.config`, and the card draws it directly.
- **`required`** makes the plugin refuse to start until the value is there. For
  a secret that means it has been stored. For a plain field it means the value
  is set or a `default` exists.
- **`default`** is an optional string, number or boolean used when a plain field
  has no saved value. A secret's default is not used: a secret has to be stored,
  because a value the card can show is not a secret.

## The wire

The app writes one JSON object per line to the plugin's stdin. The plugin writes
one JSON object per line to stdout. Every message is JSON-RPC 2.0.

The examples below are wrapped for reading. On the wire each message is one
line with no newline inside it.

stdout is the wire. A `console.log` in a plugin is a line the host cannot parse,
and the host logs it as a protocol error. Write debug output to stderr, which the
app logs with the plugin's name, or use `host/log` once the plugin is running.

The app sends requests with an `id`. The plugin answers with the same `id` and
either a `result` or an `error`. The app never sends a notification.

### From the app to the plugin

**`initialize`** runs once, before the first tool call.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "apiVersion": 1,
    "config": {"default_channel": "123456789012345678"},
    "secrets": {"bot_token": "..."}
  }
}
```

The result can be anything, and is not used by the app beyond marking the plugin
as started:

```json
{"jsonrpc": "2.0", "id": 1, "result": null}
```

The app waits 15 seconds. A throw, an error response or a process that exits
refuses the startup, and the next tool call says why in a sentence.

**`tool.call`** asks one tool to run.

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tool.call",
  "params": {"tool": "read_messages", "args": {"limit": 5}}
}
```

The result is an object with an optional `ok` and an optional `content`:

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {"ok": true, "content": "The last 5 messages..."}
}
```

- `content` is what the model and the person read. If it is not a string, the
  app JSON-stringifies the whole result instead.
- `ok: false` is a refusal. Use it for a bad argument, a missing permission or a
  service that is down. The model reads the sentence and can tell the person or
  try something else.
- A JSON-RPC error is also turned into a failed tool result by the app, but the
  result shape is the better path. A thrown handler should become
  `{"ok":false,"content":"..."}` rather than an error.

The app allows a tool call 120 seconds by default. A turn that is stopped
aborts the call on the app's side; the plugin may not notice, so keep calls
short and answer a stopped call promptly if you can.

**`shutdown`** asks the plugin to stop.

```json
{"jsonrpc": "2.0", "id": 3, "method": "shutdown"}
```

Answer with any result. The app gives the plugin about two seconds, then sends
SIGTERM, then SIGKILL if the process is still there. Close connections and stop
timers before the answer if they need cleaning up; do not start new work.

### From the plugin to the app

A plugin may send three requests of its own. Each has an `id`, and the app
answers with that `id`.

**`host/notify`** shows a desktop notification.

```json
{
  "jsonrpc": "2.0",
  "id": 10,
  "method": "host/notify",
  "params": {"title": "Build finished", "body": "The tests passed."}
}
```

The result is `null`. Keep the notification short; it is a courtesy, not the
tool result.

**`host/log`** writes a line to the app's log.

```json
{
  "jsonrpc": "2.0",
  "id": 11,
  "method": "host/log",
  "params": {"message": "Connected to the bridge."}
}
```

The result is `null`. The app prefixes the line with the plugin's name.

**`host/turn`** asks the assistant a question.

```json
{
  "jsonrpc": "2.0",
  "id": 12,
  "method": "host/turn",
  "params": {"text": "Summarise the last day in #general."}
}
```

The result is `{"ok":true,"text":"..."}`. This is allowed only when the person
ticked **Let it ask the assistant** for the plugin. Without it the app answers
with an error, code `-32001`, and a sentence; the SDK turns that into
`{"ok":false,"text":"..."}` for your tool. The turn is its own conversation
titled `Plugin: <name>`, and only one runs at a time; a second request while one
is answering gets `{"ok":false,"text":"The assistant is still answering..."}`.

The answer's text is the assistant's visible reply. It is not streamed.

### When a message is wrong

- A line that is not JSON is logged and dropped. A plugin that exits because of
  one bad line is a plugin that takes the whole turn with it.
- An unknown method is answered with `-32601`.
- A known method with bad parameters is answered with `-32602`.
- An error response is turned into a failed tool result with its message. A
  plugin may answer an unexpected failure with `-32603` and a sentence.

## Writing one with the SDK

`packages/plugin-sdk/` is a small TypeScript package that implements the wire
for you. It is `@marimo/plugin-sdk` inside this repository, not a package on
npm. The Discord example links to it; a plugin outside the repository can copy
it or speak the wire directly, because the wire is the contract.

```ts
import {definePlugin, serve} from '@marimo/plugin-sdk';

const plugin = definePlugin({
  tools: {
    greet: {
      description: 'Greet a person by name.',
      inputSchema: {
        type: 'object',
        properties: {name: {type: 'string'}},
        required: ['name'],
        additionalProperties: false,
      },
      async run(args, context) {
        const name = typeof args.name === 'string' ? args.name : 'there';
        if (context.secrets.api_key === undefined) {
          return {ok: false, content: 'No API key is set.'};
        }
        await context.log(`greeting ${name}`);
        return {ok: true, content: `Hello, ${name}.`};
      },
    },
  },
  onInitialize(_params, context) {
    if (context.secrets.api_key === undefined) {
      throw new Error('Paste the API key in Settings first.');
    }
    return {ready: true};
  },
});

serve(plugin);
```

- `definePlugin` takes `tools`, keyed by the name the manifest lists, and an
  optional `onInitialize`. It checks the tool names and descriptions, so a name
  the manifest cannot hold fails where you can read the stack rather than at the
  first call.
- A handler's `args` are whatever the model sent, and the handler validates
  them. Return a string, or an object with `ok` and `content`.
- `context` carries `plugin` (from `MARIMO_PLUGIN`), `config`, `secrets`,
  `notify`, `log` and `askAssistant`. `askAssistant` returns
  `{ok: boolean, text: string}`, including the app's refusal when the person has
  not allowed turns.
- `serve` reads stdin until the app closes it. Call it once, as the last line.

Bundle the plugin into the file the manifest names. With esbuild, from the
plugin folder:

```bash
node_modules/.bin/esbuild index.mjs --bundle --platform=node --format=esm \
  --outfile=dist/index.mjs
```

Node's own modules stay external; everything else is in the bundle. The app
runs the bundle with its own binary, so the plugin folder does not need its own
Node install.

## The rules the app enforces

**The plugin name and tool names are the model's names.** Lower-case letters,
digits, `-` and `_`, starting with a letter or digit, up to 24 characters each.
The model sees `plugin_<plugin>_<tool>`, so the prefix names the plugin a tool
came from.

**Three switches, three questions.** **Switch on** starts the process and offers
its tools; off is the default and nothing runs. **Trust it, so its tools do not
ask** removes the approval card from every call; untrusted, every call shows
one. **Let it ask the assistant** permits `host/turn`; it does not imply trust,
and trust does not imply it. Full Access still removes the approval card, as it
does for every tool.

**A secret belongs to one plugin.** The app delivers it only in that plugin's
`initialize` and never returns it to the window. One plugin cannot read
another's, and the card reports only whether a secret is set.

**The app does not validate your arguments.** The manifest's `inputSchema` is
documentation. A second validator generated from hand-written JSON Schema would
be a second, subtly different contract, so the plugin owns its refusals.

**A connector preset is a suggestion.** It writes an ordinary MCP connector,
off and untrusted, with its secret left for the person to fill in there. A
plugin cannot switch a connector on, grant it to an assistant, answer an
approval card or write a profile.

**A crash is not fatal.** The next tool call starts a fresh process. Five
crashes in ten minutes stop it starting again for the rest of that window, so a
broken plugin cannot spin.

**The background runner never starts a plugin.** A scheduled job has no plugin
tools and does not start a child process, because the headless runner does not
import the plugin service. Plugins run only while the app is open.

## The Discord example

`plugins/discord/` is a working plugin with two tools:

- `send_message` posts text to a channel.
- `read_messages` returns a short transcript of recent messages, and is marked
  `readOnly`.

Its `bot_token` is a secret and its `default_channel` is an ordinary field.
It has no connectors. The manifest is `marimo-plugin.json`, the source is
`index.mjs`, and `dist/index.mjs` is the bundle the app runs.

To build and install it:

```bash
pnpm --filter @marimo/plugin-sdk build
cd plugins/discord
pnpm install
pnpm build
```

Then copy the whole folder into the plugins folder under the name `discord`,
open Settings → **Plugins**, switch it on, and paste the bot token. Its
`README.md` covers the bot permissions, the channel id and the full sequence.

It shows both shapes of a failure: a bad argument is refused before the network
call, and a Discord error is turned into a sentence with the status and the
service's own message. Neither is a thrown crash.

## Test one by hand

You do not need the window to test the wire. Build the plugin, then run its
entry the way the app does. In a checkout, the app's binary is Electron:

```bash
MARIMO_PLUGIN=discord ELECTRON_RUN_AS_NODE=1 \
  ./apps/desktop/node_modules/.bin/electron plugins/discord/dist/index.mjs
```

In a checkout with Node 20 or newer, `node plugins/discord/dist/index.mjs` is
equivalent for an `entry` plugin. For a `command` plugin, run the command from
the plugin folder with `MARIMO_PLUGIN` set.

The process waits on stdin. Paste an `initialize` line first:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {"apiVersion": 1, "config": {}, "secrets": {"bot_token": "..."}}
}
```

It answers on the next line:

```json
{"jsonrpc": "2.0", "id": 1, "result": null}
```

Then paste a tool call:

```json
{"jsonrpc":"2.0","id":2,"method":"tool.call","params":{"tool":"read_messages","args":{"limit":3}}}
```

and finish with:

```json
{"jsonrpc": "2.0", "id": 3, "method": "shutdown"}
```

The plugin exits after its answer. If you see a line that is not JSON, the
plugin wrote something to stdout that was not a message; move it to stderr or
to `host/log`. Keep a real token out of your shell history, and use a throwaway
token when you can.

## What a plugin cannot do

- **It has no renderer.** There is no window, no DOM, no React and no way to
  draw a settings screen. The card is built from the manifest.
- **It has no IPC.** `window.marimo`, `ipcRenderer` and `ipcMain` are not there.
  The plugin's only way to reach the app is the three host methods above.
- **It cannot import the app.** It does not get `electron`, `@marimo/runtime`,
  `@marimo/agent` or the app's stores. The app never loads its code in process;
  the SDK is types and wire helpers, not the host.
- **It cannot run in the background.** The headless runner never starts one, so
  a scheduled job cannot call a plugin and a plugin stops when the app quits.
- **It cannot change its own permissions.** It cannot trust itself, switch
  itself on, allow itself a turn, grant itself a tool, answer its own approval
  card, add a connector switched on, or write a profile.
- **It is not sandboxed.** The process runs as your user, with your files and
  your network. The boundary is the absence of host imports and a separate
  process, not an operating-system sandbox. Install a plugin you trust, and read
  its code first if it came from somewhere else.
- **It cannot use a shell for `command`.** The app starts the executable
  directly. A pipeline has to be a real program, or a program you write.

## Further reading

- `docs/connectors.md` is the guide to MCP servers, connector secrets and the
  tool names a server gets.
- `packages/protocol/src/plugin.ts` is the manifest schema and the settings
  shape.
- `packages/runtime/src/plugins.ts` is the folder, the child process and the
  JSON-RPC host.
- `plugins/discord/README.md` is the example's own build and install notes.
