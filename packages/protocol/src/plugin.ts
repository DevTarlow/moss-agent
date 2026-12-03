/**
 * A plugin is a folder the app reads, never code it imports.
 *
 * The manifest is the whole boundary: it may offer MCP connector presets,
 * read-only skills, lifecycle commands and a memory command. Enabling it is the
 * person agreeing to run those commands. Nothing here is loaded into this
 * process, and no plugin can grant a tool, answer an approval or remove a gate.
 *
 * The schema is versioned separately from the settings document because a
 * plugin outlives one app release: a newer `manifestVersion` is listed as
 * needing a newer app rather than half-read.
 */
import {z} from 'zod';

import {mcpServerFieldsSchema, refineMcpServer} from './mcp.js';

/**
 * A folder name and the plugin's identity.
 *
 * Hyphens are allowed here because this is a folder; the MCP server name inside
 * it still uses the stricter `mcpServerSchema` rule because it prefixes tool
 * names.
 */
export const PLUGIN_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u;

export const pluginNameSchema = z
  .string()
  .trim()
  .regex(
    PLUGIN_NAME_PATTERN,
    'Lower-case letters, digits and hyphens, up to 32 characters.',
  );

export type PluginName = z.infer<typeof pluginNameSchema>;

/**
 * A command the app may run.
 *
 * No shell and no inline script: `command` and `args` are passed to `spawn`
 * separately, with the plugin's folder as the working directory. The timeout is
 * bounded because a hook is in the path of a turn.
 */
export const pluginCommandSchema = z.object({
  command: z.string().trim().min(1).max(1_024),
  args: z.array(z.string().max(2_048)).max(64).default([]),
  timeoutMs: z.number().int().min(100).max(10_000).default(3_000),
});

export type PluginCommand = z.infer<typeof pluginCommandSchema>;

export const PLUGIN_HOOK_EVENTS = [
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
] as const;

export const pluginHookEventSchema = z.enum(PLUGIN_HOOK_EVENTS);

export type PluginHookEvent = z.infer<typeof pluginHookEventSchema>;

export const pluginHookSchema = pluginCommandSchema.extend({
  event: pluginHookEventSchema,
});

export type PluginHook = z.infer<typeof pluginHookSchema>;

/**
 * A connector the plugin offers, not one it connects.
 *
 * The preset borrows every field of the MCP server schema except the four the
 * app decides: the id (from the name), whether it is enabled (the plugin's
 * switch), whether it is trusted (the person's, in the Connectors card) and
 * where its secret lives (the Connectors choice, keychain by default).
 */
export const pluginConnectorSchema = mcpServerFieldsSchema
  .omit({
    id: true,
    enabled: true,
    trusted: true,
    secretStorage: true,
  })
  .superRefine(refineMcpServer);

export type PluginConnector = z.infer<typeof pluginConnectorSchema>;

export const pluginManifestSchema = z.object({
  manifestVersion: z.literal(1),
  name: pluginNameSchema,
  version: z.string().trim().min(1).max(32),
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2_000).default(''),
  author: z.string().trim().max(120).optional(),
  homepage: z.string().trim().max(2_048).optional(),
  contributes: z
    .object({
      mcpServers: z.array(pluginConnectorSchema).max(20).default([]),
      skills: z.boolean().default(false),
      hooks: z.array(pluginHookSchema).max(20).default([]),
      memory: pluginCommandSchema.optional(),
    })
    .default({mcpServers: [], skills: false, hooks: []}),
});

export type PluginManifest = z.infer<typeof pluginManifestSchema>;

/** What one plugin contributes, as the card lists it. */
export interface PluginConnectorInfo {
  /** `mcp:<name>`, the id the connector will have when added. */
  id: string;
  name: string;
  transport: string;
}

export interface PluginInfo {
  id: string;
  title: string;
  version: string;
  author?: string;
  description: string;
  path: string;
  enabled: boolean;
  /** Why this plugin cannot be enabled, or why part of it was skipped. */
  problems: string[];
  contributions: {
    connectors: PluginConnectorInfo[];
    skills: string[];
    hooks: Array<{event: PluginHookEvent; command: string}>;
    /** The memory command as the card shows it, when one is contributed. */
    memory?: string;
  };
}

/** The install's plugin switches. A name not on this list is not enabled. */
export const pluginSettingsSchema = z.object({
  enabled: z.array(pluginNameSchema).default([]),
});

export type PluginSettings = z.infer<typeof pluginSettingsSchema>;

export const pluginSettingsPatchSchema = z.object({
  enabled: z.array(pluginNameSchema).optional(),
});

export type PluginSettingsPatch = z.infer<typeof pluginSettingsPatchSchema>;

export function defaultPluginSettings(): PluginSettings {
  return {enabled: []};
}
