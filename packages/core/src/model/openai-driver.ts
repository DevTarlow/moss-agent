/**
 * The real driver: a conversation, a model server, and the tools in between.
 *
 * It owns one invocation and writes nothing durable. Everything the log holds — the
 * question, the answer, the calls, the results, the outcome — is the engine's. What
 * this file does is run the loop the model needs: ask, run what it asked for, ask
 * again with the results, and stop at either an answer or a decision the person has
 * to make.
 *
 * The events it keeps for its own next request are the same shapes the engine
 * stores, which is deliberate: a driver that built a different view of the
 * conversation for itself would eventually send the model something the transcript
 * does not contain.
 */
import type {
  DriverEvent,
  DriverRecover,
  DriverResume,
  DriverRun,
  TurnDriver,
} from '../driver.js';
import type {SessionEvent} from '../events.js';
import type {MemoryStore} from '../memory/memory.js';
import {ALL_TOOLS, toolNamed} from '../tools/core-tools.js';
import {jsonSchemaOf} from '../tools/contract.js';
import type {
  ToolContext,
  ToolDefinition,
  ToolOutcome,
} from '../tools/contract.js';
import {chatStream} from './client.js';
import type {OpenAiTool, OpenAiToolCall, Sampling} from './client.js';
import {messagesFrom} from './messages.js';

export interface ModelConfig {
  url: string;
  /** Blank means the server's first loaded model. */
  model?: string;
  /**
   * The window this turn runs under, as the server reported it.
   *
   * Carried on the config because every tool that emits bulk text has to bound
   * itself by it: a read capped at a megabyte on an 8K server is a turn the server
   * refuses, and the tool is the only place that can see the file before it is sent.
   */
  contextTokens?: number;
  /**
   * What to sample with, when the app has a profile for the model it found.
   *
   * Absent for a model it does not recognise, and then the request carries no
   * sampling at all rather than a guess.
   */
  sampling?: Sampling;
}

export interface OpenAiDriverOptions {
  /** Resolved for each invocation; a problem is reported as a failed turn. */
  config: () => Promise<ModelConfig | {problem: string}>;
  /** The instruction this turn runs under. Phase 4 composes the real one. */
  /**
   * The instruction for this turn, built from the tools it actually offers.
   *
   * A callback rather than a string because the prompt has to name the tools the
   * driver wrapped: a prompt that lists a capability the request does not carry is
   * how a model comes to narrate an edit it cannot make.
   */
  system?: (input: {
    tools: ReadonlyArray<{name: string; description: string}>;
    workspaceRoot?: string;
    /**
     * The conversation so far, so the instruction can carry the compaction that
     * stands in for its older half.
     */
    history: readonly SessionEvent[];
  }) => string | Promise<string>;
  /** The folder this turn may touch, when the person has chosen one. */
  workspaceRoot?: () => Promise<string | undefined>;
  /** Injected by tests; the app offers the core set. */
  tools?: () => readonly ToolDefinition[];
  /** Present only when this turn may write memory. */
  memory?: () => MemoryStore;
  fetchImpl?: typeof fetch;
}

/**
 * How many times one invocation may go back to the model with results.
 *
 * The engine caps model steps as well; this is a second, closer ceiling so a
 * driver that keeps proposing calls stops with a sentence rather than by exhausting
 * a budget the person cannot see.
 */
const MAX_ROUNDS = 8;

const FALLBACK_SYSTEM =
  'You are Moss, a desktop assistant. Answer in the language the person wrote to ' +
  'you in, and keep to it. Be brief and concrete.';

/**
 * What the model reads when the person declines.
 *
 * The refusal itself is not enough. A small model told only that a call was
 * rejected reads it as an obstacle and looks for another route — a live run in a
 * previous build answered a denied overwrite by asking to run a shell command that
 * made the same change. So the refusal carries the instruction.
 */
const DECLINED =
  'The person declined this call. Do not achieve the same change with another ' +
  'tool. Stop and say what you had done so far.';

export function createOpenAiDriver(options: OpenAiDriverOptions): TurnDriver {
  const tools = options.tools ?? (() => ALL_TOOLS);

  /** The tools this turn may offer: no Space, no file tools. */
  function offeredFor(root: string | undefined): readonly ToolDefinition[] {
    return root === undefined
      ? tools().filter((tool) => tool.requiresWorkspace !== true)
      : tools();
  }

  function schemaOf(definition: ToolDefinition): OpenAiTool {
    return {
      type: 'function',
      function: {
        name: definition.name,
        description: definition.description,
        parameters: jsonSchemaOf(definition),
      },
    };
  }

  async function execute(
    definition: ToolDefinition,
    rawArgs: unknown,
    context: ToolContext,
  ): Promise<ToolOutcome & {args: Record<string, unknown>}> {
    const args =
      typeof rawArgs === 'object' && rawArgs !== null
        ? (rawArgs as Record<string, unknown>)
        : {};
    let parsed: Record<string, unknown>;
    try {
      parsed = definition.parameters.parse(args) as Record<string, unknown>;
    } catch (error) {
      const issue = (
        error as {issues?: Array<{message?: string; path?: unknown[]}>}
      ).issues?.[0];
      return {
        ok: false,
        result:
          `The arguments do not match what ${definition.name} accepts` +
          `${issue?.message === undefined ? '.' : `: ${issue.message}`}`,
        args,
      };
    }
    try {
      return {...(await definition.execute(parsed, context)), args};
    } catch (error) {
      return {
        ok: false,
        result: `The tool failed: ${String((error as Error).message)}`,
        args,
      };
    }
  }

  async function* turn(input: {
    history: readonly SessionEvent[];
    signal: AbortSignal;
    decisions?: readonly {callId: string; confirmed: boolean}[];
  }): AsyncGenerator<DriverEvent> {
    const resolved = await options.config();
    if ('problem' in resolved) {
      yield {type: 'error', message: resolved.problem, code: 'model'};
      return;
    }

    const root = await options.workspaceRoot?.();
    const context: ToolContext | undefined =
      root === undefined
        ? undefined
        : {
            workspaceRoot: root,
            signal: input.signal,
            ...(options.memory === undefined ? {} : {memory: options.memory()}),
            ...(resolved.contextTokens === undefined
              ? {}
              : {contextTokens: resolved.contextTokens}),
          };
    const offered = offeredFor(root);
    const schemas = offered.map(schemaOf);

    const system =
      (await options.system?.({
        tools: offered.map((tool) => ({
          name: tool.name,
          description: tool.description,
        })),
        ...(root === undefined ? {} : {workspaceRoot: root}),
        history: input.history,
      })) ?? FALLBACK_SYSTEM;
    let working: SessionEvent[] = [...input.history];
    const seen = new Map<string, number>();
    let decisions = input.decisions;

    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      /*
       * A resume starts by settling the calls the person has answered. Their
       * decision is expressed as the call running or not, and both of those are
       * results the model reads on its next request.
       */
      if (decisions !== undefined && decisions.length > 0) {
        for (const decision of decisions) {
          const gate = working.find(
            (event) =>
              event.type === 'approval.requested' &&
              event.callId === decision.callId,
          );
          if (gate?.type !== 'approval.requested') {
            continue;
          }

          const definition = toolNamed(gate.tool);
          if (definition === undefined || context === undefined) {
            yield {
              type: 'tool.result',
              callId: gate.callId,
              tool: gate.tool,
              ok: false,
              result: `"${gate.tool}" cannot run here.`,
            };
            continue;
          }

          if (!decision.confirmed) {
            yield {
              type: 'tool.result',
              callId: gate.callId,
              tool: gate.tool,
              ok: false,
              result: DECLINED,
            };
            continue;
          }

          const outcome = await execute(definition, gate.args, context);
          yield {
            type: 'tool.result',
            callId: gate.callId,
            tool: gate.tool,
            ok: outcome.ok,
            result: outcome.result,
          };
        }
        decisions = undefined;
      }

      yield {type: 'step'};

      let text = '';
      let reasoning = '';
      let calls: OpenAiToolCall[] = [];

      for await (const chunk of chatStream({
        url: resolved.url,
        ...(resolved.model === undefined ? {} : {model: resolved.model}),
        messages: messagesFrom(working, system),
        ...(schemas.length === 0 ? {} : {tools: schemas}),
        ...(resolved.sampling === undefined
          ? {}
          : {sampling: resolved.sampling}),
        signal: input.signal,
        ...(options.fetchImpl === undefined
          ? {}
          : {fetchImpl: options.fetchImpl}),
      })) {
        if (chunk.type === 'reasoning') {
          reasoning += chunk.text;
          yield {type: 'reasoning', text: chunk.text, partial: true};
          continue;
        }
        if (chunk.type === 'text') {
          text += chunk.text;
          yield {type: 'text', text: chunk.text, partial: true};
          continue;
        }
        if (chunk.type === 'tool_calls') {
          calls = chunk.calls;
        }
      }

      if (text.trim().length > 0) {
        yield {
          type: 'message',
          text,
          ...(reasoning.trim().length === 0 ? {} : {reasoning}),
        };
        working = [
          ...working,
          {
            ...stamp(input.history),
            type: 'assistant.message',
            author: 'Moss',
            text,
            ...(reasoning.trim().length === 0 ? {} : {reasoning}),
          } as SessionEvent,
        ];
      }

      if (calls.length === 0) {
        yield {type: 'done'};
        return;
      }

      for (const call of calls) {
        const args = parseArguments(call.function.arguments);
        const callId = call.id.length > 0 ? call.id : `call_${round}`;
        const definition = toolNamed(call.function.name);

        yield {
          type: 'tool.call',
          callId,
          tool: call.function.name,
          args,
        };
        working = [
          ...working,
          {
            ...stamp(input.history),
            type: 'tool.call',
            callId,
            tool: call.function.name,
            args,
          } as SessionEvent,
        ];

        if (definition === undefined) {
          yield {
            type: 'tool.result',
            callId,
            tool: call.function.name,
            ok: false,
            result: `There is no tool called "${call.function.name}" in this build.`,
          };
          continue;
        }
        if (context === undefined) {
          yield {
            type: 'tool.result',
            callId,
            tool: call.function.name,
            ok: false,
            result:
              'No folder is chosen, so the file tools cannot run. Ask the person ' +
              'to pick one in the Space panel.',
          };
          continue;
        }

        /*
         * The gate is decided here, before the tool is offered the call — which is
         * what "gated in code, not in the prompt" means. A call that needs the
         * person parks the turn, and the engine leaves it without a terminal event
         * so a reload redraws the same card.
         */
        const needsApproval =
          (await definition.needsApproval?.(args, context)) === true;
        if (needsApproval) {
          yield {
            type: 'approval.request',
            callId,
            tool: call.function.name,
            args,
            hint: hintFor(definition, args),
          };
          return;
        }

        /*
         * The same call, a third time, is a loop rather than an attempt. The
         * contract tells the model to change its approach after two failures; a
         * small model does not, so the refusal happens here, where it is a fact.
         */
        const key = `${call.function.name}:${JSON.stringify(args)}`;
        const attempts = (seen.get(key) ?? 0) + 1;
        seen.set(key, attempts);
        if (attempts >= 3) {
          yield {
            type: 'tool.result',
            callId,
            tool: call.function.name,
            ok: false,
            result:
              'You have already made this exact call twice. It will not answer ' +
              'differently a third time. Change the approach, or tell the person ' +
              'what you found so far.',
          };
          continue;
        }

        const outcome = await execute(definition, args, context);
        yield {
          type: 'tool.result',
          callId,
          tool: call.function.name,
          ok: outcome.ok,
          result: outcome.result,
        };
        working = [
          ...working,
          {
            ...stamp(input.history),
            type: 'tool.result',
            callId,
            tool: call.function.name,
            ok: outcome.ok,
            result: outcome.result,
          } as SessionEvent,
        ];
      }
    }

    yield {
      type: 'error',
      message:
        'The turn kept asking for tools without finishing. Ask it to do one ' +
        'smaller thing at a time.',
      code: 'steps',
    };
  }

  return {
    run(input: DriverRun): AsyncGenerator<DriverEvent> {
      return turn({history: input.history, signal: input.signal});
    },
    resume(input: DriverResume): AsyncGenerator<DriverEvent> {
      return turn({
        history: input.history,
        signal: input.signal,
        decisions: input.decisions,
      });
    },

    /**
     * One more request for the answer a silent turn thought and did not say.
     *
     * No tools are offered: this is not the persona continuing a task, it is "write
     * down what you worked out". The reasoning goes back because in the observed
     * failure it ended by deciding what to answer, so the answer existed and was
     * only ever put in the private channel.
     */
    async recover(input: DriverRecover): Promise<string> {
      const resolved = await options.config();
      if ('problem' in resolved) {
        return '';
      }
      const root = await options.workspaceRoot?.();
      const system =
        (await options.system?.({
          tools: [],
          ...(root === undefined ? {} : {workspaceRoot: root}),
          history: input.history,
        })) ?? FALLBACK_SYSTEM;

      const nudge =
        input.reasoning.trim().length > 0
          ? `While thinking, you wrote: ${input.reasoning.slice(-2000)}\n\n` +
            'You never wrote the answer. Write it now, as prose, without calling a tool.'
          : 'Your last reply had no words in it at all. Write the answer now, as ' +
            'prose, without calling a tool.';

      let text = '';
      for await (const chunk of chatStream({
        url: resolved.url,
        ...(resolved.model === undefined ? {} : {model: resolved.model}),
        messages: [
          ...messagesFrom(input.history, system),
          {role: 'user', content: nudge},
        ],
        /*
         * The rescue samples the same way the turn did. It exists because the model
         * produced nothing, and a different sampler is a different model as far as
         * the answer is concerned — including the repetition this profile avoids.
         */
        ...(resolved.sampling === undefined
          ? {}
          : {sampling: resolved.sampling}),
        signal: input.signal,
        ...(options.fetchImpl === undefined
          ? {}
          : {fetchImpl: options.fetchImpl}),
      })) {
        if (chunk.type === 'text') {
          text += chunk.text;
        }
      }
      return text;
    },
  };
}

/** Arguments as the model sent them, or nothing worth failing over. */
function parseArguments(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * What the card says.
 *
 * Written here rather than derived from the schema, because the person reading it
 * is deciding whether to lose a file and a field name is not an answer. `delete`
 * says the thing that matters, which is that there is no bin.
 */
function hintFor(
  definition: ToolDefinition,
  args: Record<string, unknown>,
): string {
  const path = typeof args.path === 'string' ? args.path : 'that file';
  if (definition.name === 'delete_file') {
    return `This deletes ${path} for good. There is no bin to get it back from.`;
  }
  if (definition.name === 'write_file') {
    return `This replaces the contents of ${path}. What is in it now will be gone.`;
  }
  if (definition.name === 'move_file') {
    const to = typeof args.to === 'string' ? args.to : 'somewhere else';
    return `This moves ${path} to ${to}, replacing what is there.`;
  }
  return `${definition.name} would change something in the Space.`;
}

/**
 * A counter for the events the driver keeps for its own next request.
 *
 * They never reach the log — the engine writes its own — so the only requirement
 * is that two of them in one request are distinguishable.
 */
let workingId = 0;

/** A timestamp for the events the driver keeps for its own next request. */
function stamp(history: readonly SessionEvent[]): {
  id: string;
  sessionId: string;
  at: string;
  turnId: string;
} {
  const last = history.at(-1);
  workingId += 1;
  return {
    id: `working-${String(workingId)}`,
    sessionId: last?.sessionId ?? '',
    at: new Date().toISOString(),
    turnId: last !== undefined && 'turnId' in last ? last.turnId : '',
  };
}
