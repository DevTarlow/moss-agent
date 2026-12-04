/**
 * Plugin tools, as the agent sees them.
 *
 * A plugin's manifest names its tools; this turns each one into the same kind of
 * definition the app's own tools use, so the driver treats them alike: the
 * model is offered them in the prompt, the gate is decided before the call, and
 * the result goes into the transcript.
 *
 * Three rules are worth naming:
 *
 * - **The name carries the plugin.** `plugin_<plugin>_<tool>` is what stops two
 *   plugins from colliding, and it is why both halves are capped at 24
 *   characters — the whole name has to fit what provider APIs accept.
 * - **A plugin's tools ask until it is trusted.** A plugin is code somebody else
 *   wrote; the card is the permission. Full Access still removes it, because the
 *   approval mode is a ceiling over everything.
 * - **The arguments are not re-validated here.** The plugin owns its input
 *   schema and its own refusals, and a second copy in this file would be a copy
 *   that drifts. The manifest's `inputSchema` is documentation for the person
 *   reading the folder, not a promise the app enforces.
 */
import {z} from 'zod';

import type {AnyToolDefinition} from '@marimo/agent';

import type {PluginHost} from './plugins.js';

/** One definition per tool on every enabled plugin. */
export async function pluginToolDefinitions(
  host: PluginHost,
): Promise<AnyToolDefinition[]> {
  const tools = await host.definitions();
  return tools.map(({plugin, trusted, tool}) => ({
    name: `plugin_${plugin}_${tool.name}`,
    description: `[${plugin}] ${tool.description}`,
    /*
     * An open object rather than one built from `inputSchema`: the model is
     * told the arguments in the description, and the plugin validates them. A
     * generated schema from a hand-written JSON Schema would be a second,
     * subtly different validation nobody tested.
     */
    parameters: z.object({}).passthrough(),
    gate: trusted ? 'never' : 'always',
    execute: async (
      args: Record<string, unknown>,
      context: {signal: AbortSignal},
    ) => {
      const answer = await host.callTool(
        plugin,
        tool.name,
        args,
        context.signal,
      );
      return {ok: answer.ok, result: answer.result};
    },
  }));
}
