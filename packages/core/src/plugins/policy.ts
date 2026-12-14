/**
 * Declarative permission policy engine, evaluated in code before tool execution.
 *
 * Three plain presets keep safety legible without a custom policy language:
 * - `read-only`: mutating tools are omitted from the request and refused if called.
 * - `ask-writes` (default): Moss's standard per-call approval gates.
 * - `workspace-auto`: auto-approves file writes/edits/moves inside the Space, while
 *   keeping permanent deletes (`delete_file`) and shell commands (`run_command`) gated.
 *
 * Only the person can change a Bot's permission preset; bots cannot escalate it.
 */
import type {ToolContext, ToolDefinition} from '../tools/contract.js';

export type PermissionPreset = 'read-only' | 'ask-writes' | 'workspace-auto';

export const DEFAULT_PERMISSION_PRESET: PermissionPreset = 'ask-writes';

export interface PermissionDecision {
  decision: 'allow' | 'ask' | 'deny';
  reason?: string;
}

const MUTATING_NAMES = new Set([
  'write_file',
  'edit_file',
  'move_file',
  'delete_file',
  'run_command',
]);

const AUTO_EDIT_ALLOWED = new Set(['write_file', 'edit_file', 'move_file']);

/** Whether a tool can mutate workspace files or run side-effecting host commands. */
export function isMutatingTool(tool: ToolDefinition): boolean {
  return MUTATING_NAMES.has(tool.name) || tool.needsApproval !== undefined;
}

/**
 * Filters offered tools before the model request is built (Invariant 8: a capability
 * turned off is absent, not offered and refused).
 */
export function filterToolsForPolicy(
  tools: readonly ToolDefinition[],
  preset: PermissionPreset,
): ToolDefinition[] {
  if (preset === 'read-only') {
    return tools.filter((tool) => !isMutatingTool(tool));
  }
  return [...tools];
}

/**
 * Evaluates a concrete tool call against the active permission preset.
 */
export function evaluatePolicy(input: {
  preset: PermissionPreset;
  tool: ToolDefinition;
  args: Record<string, unknown>;
  context: ToolContext;
  defaultNeedsApproval: boolean;
}): PermissionDecision {
  if (input.preset === 'read-only' && isMutatingTool(input.tool)) {
    return {
      decision: 'deny',
      reason: `"${input.tool.name}" is disabled under the Read-only permission preset.`,
    };
  }

  if (input.preset === 'workspace-auto') {
    if (AUTO_EDIT_ALLOWED.has(input.tool.name)) {
      return {decision: 'allow'};
    }
    return input.defaultNeedsApproval
      ? {decision: 'ask'}
      : {decision: 'allow'};
  }

  // `ask-writes` (default)
  return input.defaultNeedsApproval ? {decision: 'ask'} : {decision: 'allow'};
}
