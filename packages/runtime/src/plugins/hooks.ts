/**
 * The plugin hooks, as the three answers the engine understands.
 *
 * A hook is a command that reads one JSON object on stdin and writes one on
 * stdout. The policy is the interesting part: a prompt hook that cannot answer
 * is logged and the turn continues, because a broken plugin must not brick
 * every conversation; a tool hook that cannot answer denies, because the call
 * it might have stopped is the one nobody saw; a post hook has nothing to
 * protect and is ignored when it fails.
 */
import type {
  PostToolHookInput,
  PromptDecision,
  PromptHookInput,
  ToolHookInput,
  ToolUseDecision,
  TurnHooks,
} from '@marimo/agent';
import type {PluginHookEvent} from '@marimo/protocol';

import {runPluginCommand} from './command.js';
import type {PluginHookCommand, PluginHost} from './host.js';

const MAX_RESULT_PREVIEW = 8_000;
const MAX_REASON = 500;

export class PluginHooks implements TurnHooks {
  constructor(
    private readonly options: {
      host: PluginHost;
      log?: (line: string) => void;
    },
  ) {}

  async userPrompt(input: PromptHookInput): Promise<PromptDecision> {
    for (const entry of await this.hooks('UserPromptSubmit')) {
      const answer = await this.run(entry, {
        event: 'UserPromptSubmit',
        plugin: entry.plugin,
        sessionId: input.sessionId,
        profileId: input.profileId,
        text: input.text,
      }, input.signal);
      if (!answer.ok) {
        this.log(`Plugin "${entry.plugin}" could not answer UserPromptSubmit: ${answer.problem}`);
        continue;
      }
      if (answer.decision === 'block') {
        return {decision: 'block', reason: reasonOf(answer.reason, 'A plugin stopped this turn.')};
      }
    }
    return {decision: 'allow'};
  }

  async beforeToolUse(input: ToolHookInput): Promise<ToolUseDecision> {
    let ask: string | undefined;
    for (const entry of await this.hooks('PreToolUse')) {
      const answer = await this.run(entry, {
        event: 'PreToolUse',
        plugin: entry.plugin,
        sessionId: input.sessionId,
        profileId: input.profileId,
        turnId: input.turnId,
        tool: input.tool,
        args: input.args,
      }, input.signal);
      if (!answer.ok) {
        /*
         * Fail closed: a hook that might have refused this call could not be
         * asked. A refusal the person can see and retry is the safe direction.
         */
        return {
          decision: 'deny',
          reason: `Plugin "${entry.plugin}" could not answer: ${answer.problem}`,
        };
      }
      if (answer.decision === 'deny') {
        return {
          decision: 'deny',
          reason: reasonOf(answer.reason, `Plugin "${entry.plugin}" stopped this call.`),
        };
      }
      if (answer.decision === 'ask' && ask === undefined) {
        ask = reasonOf(
          answer.reason,
          `Plugin "${entry.plugin}" wants your approval.`,
        );
      }
    }
    return ask === undefined ? {decision: 'allow'} : {decision: 'ask', reason: ask};
  }

  async afterToolUse(input: PostToolHookInput): Promise<void> {
    for (const entry of await this.hooks('PostToolUse')) {
      const answer = await this.run(entry, {
        event: 'PostToolUse',
        plugin: entry.plugin,
        sessionId: input.sessionId,
        profileId: input.profileId,
        turnId: input.turnId,
        tool: input.tool,
        args: input.args,
        ok: input.ok,
        result: preview(input.result),
      });
      if (!answer.ok) {
        this.log(`Plugin "${entry.plugin}" could not answer PostToolUse: ${answer.problem}`);
      }
    }
  }

  private async hooks(event: PluginHookEvent): Promise<PluginHookCommand[]> {
    return (await this.options.host.hookCommands()).filter(
      (entry) => entry.hook.event === event,
    );
  }

  private async run(
    entry: PluginHookCommand,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<
    | {ok: true; decision: string; reason?: string}
    | {ok: false; problem: string}
  > {
    const result = await runPluginCommand({
      cwd: entry.path,
      command: entry.hook,
      input: JSON.stringify(payload),
      ...(signal === undefined ? {} : {signal}),
    });
    if (!result.ok) {
      return result;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      return {ok: false, problem: 'the answer was not JSON'};
    }
    if (typeof parsed !== 'object' || parsed === null) {
      return {ok: false, problem: 'the answer was not an object'};
    }
    const record = parsed as {decision?: unknown; reason?: unknown};
    const decision =
      record.decision === undefined ? 'allow' : record.decision;
    if (typeof decision !== 'string') {
      return {ok: false, problem: 'the decision was not a string'};
    }
    const allowed =
      payload.event === 'UserPromptSubmit'
        ? ['allow', 'block']
        : payload.event === 'PreToolUse'
          ? ['allow', 'deny', 'ask']
          : ['allow'];
    if (!allowed.includes(decision)) {
      return {ok: false, problem: `"${decision}" is not a decision this event accepts`};
    }
    return {
      ok: true,
      decision,
      ...(typeof record.reason === 'string'
        ? {reason: record.reason.slice(0, MAX_REASON)}
        : {}),
    };
  }

  private log(line: string): void {
    (this.options.log ?? ((text) => console.warn(text)))(line);
  }
}

function reasonOf(value: string | undefined, fallback: string): string {
  const text = value?.trim() ?? '';
  return text.length === 0 ? fallback : text.slice(0, MAX_REASON);
}

function preview(value: unknown): string {
  if (typeof value === 'string') {
    return value.slice(0, MAX_RESULT_PREVIEW);
  }
  try {
    return (JSON.stringify(value) ?? String(value)).slice(0, MAX_RESULT_PREVIEW);
  } catch {
    return String(value).slice(0, MAX_RESULT_PREVIEW);
  }
}
