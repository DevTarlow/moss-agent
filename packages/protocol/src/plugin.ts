/**
 * What a plugin is, as the app reads it and the window draws it.
 *
 * A plugin is a folder under `userData/plugins/<name>/` with a manifest at its
 * root. The app never imports it: it starts one child process per enabled
 * plugin, talks JSON-RPC over that process's stdin and stdout, and kills the
 * process when the plugin is switched off or the app quits. That is the whole
 * design, and it is deliberately smaller than the plugin system this app used
 * to carry — no hooks, no prompt injection, no plugin-owned settings screen.
 *
 * A plugin offers tools. Each tool is one method on the plugin's side, invoked
 * with the model's arguments and answered with text. A tool is gated like any
 * other unless the person has trusted the plugin, because a plugin is code
 * somebody else wrote.
 */
import {z} from 'zod';

/** The manifest version this build understands. */
export const PLUGIN_API_VERSION = 1;

/**
 * A plugin name, and the folder that holds it.
 *
 * Lower-case, digits, `-` and `_`. It becomes part of a tool name and a secret
 * key, so a name with a slash or a space would make both ambiguous.
 */
export const pluginNameSchema = z
  .string()
  .min(1)
  .max(24)
  .regex(/^[a-z0-9][a-z0-9_-]*$/u, 'A plugin name is lower-case letters, digits, - and _.');

/** One tool a plugin offers. */
export const pluginToolSchema = z.object({
  /** The name the model calls; the plugin's own method name. */
  name: z
    .string()
    .min(1)
    .max(24)
    .regex(/^[a-z0-9][a-z0-9_-]*$/u, 'A tool name is lower-case letters, digits, - and _.'),
  /** What it does, said to the model. One or two sentences. */
  description: z.string().min(1).max(1_000),
  /**
   * The arguments, as a JSON Schema object, or nothing for a tool that takes
   * none. The plugin is responsible for its own validation; this is what the
   * model is shown.
   */
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  /**
   * Whether calling it changes something outside the plugin.
   *
   * Informational today: every plugin tool is gated until the plugin is
   * trusted, so this does not decide the card. It is recorded so the window can
   * say what the tool is for, and so a future voice path can tell a read from a
   * write.
   */
  readOnly: z.boolean().optional(),
});

/**
 * A connector preset a plugin offers.
 *
 * Adding one writes an ordinary MCP server into settings — the existing
 * connector path, with the existing secret handling — rather than inventing a
 * second kind of connection. The plugin is a catalogue entry here, not a
 * transport.
 */
export const pluginConnectorSchema = z.object({
  id: z.string().min(1).max(48),
  name: z.string().min(1).max(80),
  blurb: z.string().min(1).max(500),
  transport: z.enum(['stdio', 'http']).default('stdio'),
  /** For `stdio`: the command and its arguments, run with no shell. */
  command: z.array(z.string().min(1)).min(1).optional(),
  /** For `http`: the server's address. */
  url: z.string().url().optional(),
});

/** One field the plugin needs before it can start. */
export const pluginConfigFieldSchema = z.object({
  key: z.string().min(1).max(64),
  label: z.string().min(1).max(80),
  description: z.string().max(500).optional(),
  /**
   * A secret is stored in the app's secret store and never sent to the window;
   * a plain value is a setting the window draws and edits directly.
   */
  secret: z.boolean().default(false),
  required: z.boolean().default(false),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
});

/** The manifest, at `userData/plugins/<name>/marimo-plugin.json`. */
export const pluginManifestSchema = z
  .object({
    apiVersion: z.literal(PLUGIN_API_VERSION),
    /** Has to agree with the folder name, or the plugin is listed with a problem. */
    name: pluginNameSchema,
    version: z.string().min(1).max(40),
    description: z.string().max(500).optional(),
    author: z.string().max(120).optional(),
    homepage: z.string().url().optional(),
    /**
     * The JavaScript file to run, relative to the plugin folder.
     *
     * The app runs it with its own binary in Node mode (`ELECTRON_RUN_AS_NODE=1`),
     * so a plugin needs no Node install of its own. `command` is the other
     * option, for a plugin that is a native executable or another runtime.
     */
    entry: z.string().min(1).max(200).optional(),
    /** An executable and its arguments. Never run through a shell. */
    command: z.array(z.string().min(1)).min(1).max(20).optional(),
    tools: z.array(pluginToolSchema).max(50).default([]),
    connectors: z.array(pluginConnectorSchema).max(20).default([]),
    config: z.array(pluginConfigFieldSchema).max(30).default([]),
  })
  .refine((manifest) => manifest.entry !== undefined || manifest.command !== undefined, {
    message: 'A plugin needs an entry file or a command.',
  })
  .refine((manifest) => manifest.entry === undefined || manifest.command === undefined, {
    message: 'A plugin has one entry point: entry or command, not both.',
  });

export type PluginManifest = z.infer<typeof pluginManifestSchema>;
export type PluginTool = z.infer<typeof pluginToolSchema>;
export type PluginConnector = z.infer<typeof pluginConnectorSchema>;
export type PluginConfigField = z.infer<typeof pluginConfigFieldSchema>;

/**
 * The install's plugin switches.
 *
 * Three lists rather than one because the three questions are separate: whether
 * a plugin runs at all, whether its tools skip the approval card, and whether it
 * may ask the assistant a question. A plugin can be useful without being
 * trusted; trusting one does not grant it a turn.
 */
export const pluginsSettingsSchema = z.object({
  enabled: z.array(pluginNameSchema).default([]),
  trusted: z.array(pluginNameSchema).default([]),
  allowTurns: z.array(pluginNameSchema).default([]),
  /**
   * The plain (non-secret) config values, by plugin and field. Secrets live in
   * the secret store under `plugin:<name>:<key>` and never appear here.
   */
  config: z
    .record(
      z.string(),
      z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    )
    .default({}),
});

export type PluginsSettings = z.infer<typeof pluginsSettingsSchema>;

/**
 * A change to the plugin block.
 *
 * No defaults here: a patch names only what changes, and a default would make
 * every call that flips one switch reset the other three lists. The settings
 * store merges the block field by field for the same reason.
 */
export const pluginsSettingsPatchSchema = z.object({
  enabled: z.array(pluginNameSchema).optional(),
  trusted: z.array(pluginNameSchema).optional(),
  allowTurns: z.array(pluginNameSchema).optional(),
  config: z
    .record(
      z.string(),
      z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    )
    .optional(),
});

export type PluginsSettingsPatch = z.infer<typeof pluginsSettingsPatchSchema>;

export function defaultPluginsSettings(): PluginsSettings {
  return {enabled: [], trusted: [], allowTurns: [], config: {}};
}

/** One plugin as the window lists it. */
export interface PluginView {
  name: string;
  version: string;
  description?: string;
  author?: string;
  homepage?: string;
  /** The tool names it offers, for the card's one-line summary. */
  tools: Array<{name: string; description: string; readOnly?: boolean}>;
  connectors: PluginConnector[];
  config: Array<{
    key: string;
    label: string;
    description?: string;
    secret: boolean;
    required: boolean;
    /** The saved plain value, or nothing for a secret. */
    value?: string | number | boolean;
    /** Whether a secret is stored, never what it is. */
    set?: boolean;
  }>;
  enabled: boolean;
  trusted: boolean;
  allowTurns: boolean;
  /** What is wrong with the manifest, when it cannot be used. */
  problem?: string;
  /** Whether the child process is running right now. */
  running: boolean;
}

/** What `plugins.list` answers with. */
export interface PluginsState {
  plugins: PluginView[];
  /** Where the folder is, for the card's "Open folder" button. */
  folder: string;
  /** A sentence about the folder itself when it cannot be read. */
  problem?: string;
}
