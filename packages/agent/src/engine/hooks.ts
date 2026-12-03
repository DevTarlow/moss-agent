/**
 * The lifecycle hooks a plugin can answer.
 *
 * Three events, and each can only make the app *more* careful: a prompt hook
 * may allow or block, a tool hook may allow, deny or ask for a card, and the
 * post hook only observes. None of them can grant a tool, answer an approval or
 * remove a gate — that is the boundary that makes an executable plugin safe to
 * describe as a check rather than a second author of policy.
 */

export type PromptDecision =
  | {decision: 'allow'}
  | {decision: 'block'; reason: string};

export type ToolUseDecision =
  | {decision: 'allow'}
  | {decision: 'deny'; reason: string}
  | {decision: 'ask'; reason: string};

export interface PromptHookInput {
  sessionId: string;
  profileId: string;
  text: string;
  signal?: AbortSignal;
}

export interface ToolHookInput {
  sessionId: string;
  profileId: string;
  turnId: string;
  tool: string;
  args: Record<string, unknown>;
  signal: AbortSignal;
}

export interface PostToolHookInput extends Omit<ToolHookInput, 'signal'> {
  ok: boolean;
  result: unknown;
}

export interface TurnHooks {
  /** A new turn is about to start: allow it or stop it before a model request. */
  userPrompt(input: PromptHookInput): Promise<PromptDecision>;
  /** A tool is about to run: allow, deny, or add an approval card. */
  beforeToolUse(input: ToolHookInput): Promise<ToolUseDecision>;
  /** A tool has run. Observational; a failure here is logged, not fatal. */
  afterToolUse(input: PostToolHookInput): Promise<void>;
}
