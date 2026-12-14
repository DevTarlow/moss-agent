/**
 * What a tool is, and what it answers.
 *
 * A tool is data: a name, a description addressed to the model, a schema, whether
 * a call must be approved first, and a function. It knows nothing about the wire
 * format, which is why the same definition produces the JSON the model is sent and
 * the function a test calls directly.
 *
 * The outcome is explicit rather than thrown because a tool failure is something
 * the model has to see and reason about, not something that ends the turn.
 * `ok: false` is a result it can act on.
 */
import {z} from 'zod';
import type {ZodObject, ZodRawShape} from 'zod';

import type {MemoryStore} from '../memory/memory.js';

export type ToolOutcome =
  {ok: true; result: unknown} | {ok: false; result: string};

export function ok(result: unknown): ToolOutcome {
  return {ok: true, result};
}

export function failed(result: string): ToolOutcome {
  return {ok: false, result};
}

/** What a tool may use to do its work. */
export interface ToolContext {
  /** The folder every path is confined to. Never absent: no Space, no tools. */
  workspaceRoot: string;
  signal: AbortSignal;
  /** Present only when this turn may write shared user memory. */
  memory?: MemoryStore;
  /** Optional specialist Bot's private memory store. */
  botMemory?: MemoryStore;
  /** Active Bot id, when running as a specialist Bot. */
  botId?: string;
  /** Active session id, for tools like delegation or checkpoints. */
  sessionId?: string;
  /** Active space id, for tools that coordinate across Spaces. */
  spaceId?: string;
  /**
   * The window this turn runs under, as the server reported it.
   *
   * Absent when nothing said, which is not the same as a big number: a tool that
   * emits bulk text bounds itself by this, and an unknown window has to mean the
   * conservative choice rather than no limit at all.
   */
  contextTokens?: number;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: ZodObject<ZodRawShape>;
  /**
   * Whether this call must be approved before it runs.
   *
   * A predicate rather than a flag, because the question is about the call: a
   * write that creates a file changes nothing anybody had, and one that replaces a
   * file destroys something. It is evaluated before the call and again before it
   * executes, because the file can change while the person is reading the card.
   */
  needsApproval?: (
    args: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<boolean> | boolean;
  /** A tool that cannot work without a Space is not offered without one. */
  requiresWorkspace?: boolean;
  execute(
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolOutcome>;
}

/** A sentence a model can read, never a stack trace. */
export function describeToolError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The JSON Schema a tool is advertised by.
 *
 * `z.toJSONSchema` is what keeps the schema the model is sent and the schema its
 * arguments are validated against the same document. `$schema` is dropped because
 * it describes the document to a validator rather than to a model, and llama.cpp's
 * template writes the object it is given straight into the prompt.
 */
export function jsonSchemaOf(
  definition: ToolDefinition,
): Record<string, unknown> {
  try {
    const schema = z.toJSONSchema(definition.parameters) as Record<
      string,
      unknown
    >;
    delete schema.$schema;
    return schema;
  } catch {
    return {type: 'object', properties: {}};
  }
}
