# Discord plugin

This is the worked example of a Marimo Bot plugin. It offers two tools:
`send_message` posts to a Discord channel, and `read_messages` returns a short
transcript of the most recent messages. It is a plugin, not a connector: the
app starts it as its own process, so it can use the network and nothing else of
the app.

The plugin talks to Discord's REST API at `https://discord.com/api/v10` with
`Authorization: Bot <token>`. The token is the bot token from your Discord
application. The plugin never sees your Discord password, and the token stays in
the plugin process and the app's encrypted secret store.

## What you need

1. A Discord application with a bot, from
   [discord.com/developers/applications](https://discord.com/developers/applications).
2. The bot invited to your server, with **View Channel**, **Send Messages** and
   **Read Message History** in the channel you want to use.
3. A channel id. Turn on **Developer Mode** in Discord's advanced settings, then
   right-click the channel and choose **Copy Channel ID**.

## Build it

`plugins/discord` is not part of the repository's pnpm workspace, so it has its
own `package.json`, its own `pnpm-workspace.yaml` and its own install. The SDK is
linked from the repository, and the bundle copies it into `dist/index.mjs`, so
build before you copy the folder anywhere.

From the repository root, build the SDK once:

```bash
pnpm --filter @marimo/plugin-sdk build
```

Then install and build the plugin inside its folder:

```bash
cd plugins/discord
pnpm install
pnpm build
```

`pnpm build` runs esbuild: it bundles `index.mjs` and everything it imports into
`dist/index.mjs`, which is the file the manifest names. If you would rather not
install esbuild in this folder, the same command works with `npx`:

```bash
npx esbuild index.mjs --bundle --platform=node --format=esm --external:none --outfile=dist/index.mjs
```

The bundle is self-contained, so the installed copy needs only
`marimo-plugin.json` and `dist/index.mjs`.

## Install it

1. Build the plugin as above.
2. Open Settings → **Plugins** and press **Open the plugins folder**.
3. Copy the whole `plugins/discord` folder into that folder. The folder has to
   keep the name `discord`, because the manifest's `name` and the folder name
   have to agree.
4. Return to Settings and reopen the **Plugins** card. The plugin is listed with
   two tools and two settings.
5. Tick **Switch on**, paste the bot token under **Secrets**, and press **Save**.
   The app restarts the plugin with the token.
6. Optionally paste a **Default channel id** under **Settings**. Without it,
   every tool call has to name a channel.

Your bot token is stored encrypted and is never returned to the window. If the
app says this machine has no keychain, it cannot store the token; start the app
from a desktop session with one.

## Decide what it may do

- **Trust it, so its tools do not ask** is off by default. Leave it off if you
  want an approval card for every send and every read. Turn it on only when you
  are willing for the model to call these tools without asking.
- **Let it ask the assistant** is irrelevant to this example: neither tool calls
  `askAssistant`. Leave it off. A plugin that does use it is asking for its own
  conversation, titled `Plugin: discord`.

## Try it

Ask the assistant:

> Send "the build is green" to Discord channel 123456789012345678.

or, with a default channel set:

> Read the last five messages from Discord.

The tool result says what happened. A refused call is a readable sentence, not a
crash: a wrong channel id, a missing permission, a revoked token and a failed
network request all come back as the reason the model can tell you.

## Run it by hand

The app runs `dist/index.mjs` with `ELECTRON_RUN_AS_NODE=1`, so you can do the
same from the repository root. This sends one `initialize`, one tool call and a
shutdown, and prints each line of JSON the plugin writes back:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"apiVersion":1,"config":{"default_channel":"123456789012345678"},"secrets":{"bot_token":"YOUR_TOKEN"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tool.call","params":{"tool":"read_messages","args":{"limit":3}}}' \
  '{"jsonrpc":"2.0","id":3,"method":"shutdown"}' |
  MARIMO_PLUGIN=discord ELECTRON_RUN_AS_NODE=1 \
  ./apps/desktop/node_modules/.bin/electron plugins/discord/dist/index.mjs
```

In a plain Node checkout, `node plugins/discord/dist/index.mjs` works the same
way. Keep the token out of your shell history when you do this.

## How the pieces line up

The manifest's `tools` list is what the app shows and what the model is offered,
and the tool names in `index.mjs` have to match it. The app exposes them as
`plugin_discord_send_message` and `plugin_discord_read_messages`. The manifest's
`inputSchema` is documentation for the model and the person; the plugin checks
its own arguments, because the app does not validate them a second time.

For the full contract, including the JSON-RPC methods and the rules a plugin
cannot break, read `docs/plugins.md`.
