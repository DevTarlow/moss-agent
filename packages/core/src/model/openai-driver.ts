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
import {FALLBACK_WINDOW, reserveFor} from '../context/budget.js';
import type {
  DriverEvent,
  DriverRecover,
  DriverResume,
  DriverRun,
  TurnDriver,
} from '../driver.js';
import type {SessionEvent, TurnMode} from '../events.js';
import type {MemoryStore} from '../memory/memory.js';
import type {PluginHost} from '../plugins/kernel.js';
import {
  DEFAULT_PERMISSION_PRESET,
  evaluatePolicy,
  filterToolsForPolicy,
  type PermissionPreset,
} from '../plugins/policy.js';
import {BUDGET_BOUNDS} from '../settings.js';
import {ASK_USER_TOOL_NAME} from '../tools/ask-user.js';
import {
  checkpointPathsFor,
  type CheckpointStore,
} from '../tools/checkpoints.js';
import {ALL_TOOLS, toolNamed} from '../tools/core-tools.js';
import {jsonSchemaOf} from '../tools/contract.js';
import {describeGate} from '../tools/gate.js';
import type {
  ToolContext,
  ToolDefinition,
  ToolOutcome,
} from '../tools/contract.js';
import {chatStream} from './client.js';
import type {OpenAiTool, OpenAiToolCall, Sampling} from './client.js';
import {messagesFrom, trimToolOutputsForBudget} from './messages.js';
import type {EndpointScheduler} from './scheduler.js';

export interface ModelConfig {
  url: string;
  /** Blank means the server's first loaded model. */
  model?: string;
  /** Optional Bearer token for authenticated endpoints; never logged. */
  apiKey?: string;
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
  /** Maximum parallel requests allowed for this endpoint (defaults to 1). */
  maxConcurrent?: number;
}

export interface OpenAiDriverOptions {
  /** Resolved for each invocation; receives optional `botId` for per-bot routing. */
  config: (botId?: string) => Promise<ModelConfig | {problem: string}>;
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
    botId?: string;
    /**
     * The conversation so far, so the instruction can carry the compaction that
     * stands in for its older half.
     */
    history: readonly SessionEvent[];
    mode?: TurnMode;
    extensions?: readonly string[];
  }) => string | Promise<string>;
  /**
   * Where this invocation may touch files.
   *
   * Handed the conversation's own space, because two conversations in one window can
   * name two folders and the tools have to follow the one they belong to. An
   * undefined answer means no file tools at all rather than a folder reached for.
   */
  workspaceRoot?: (spaceId: string | undefined) => Promise<string | undefined>;
  /** Injected by tests; the app offers the core set. */
  tools?: () => readonly ToolDefinition[];
  /** Present only when this turn may write shared user memory. */
  memory?: () => MemoryStore;
  /** Optional per-bot private memory store resolver. */
  botMemory?: (botId: string | undefined) => MemoryStore | undefined;
  /** Optional pre-mutation checkpoint store so file edits/deletes can be undone. */
  checkpoints?: CheckpointStore;
  /** Optional concurrency limiter so single-slot local servers do not thrash. */
  scheduler?: EndpointScheduler;
  /** Optional Cordis-inspired plugin host supplying extra tools, prompts, and hooks. */
  pluginHost?: PluginHost;
  /** Active permission preset for the turn (defaults to `ask-writes`). */
  permissionPreset?: (botId?: string) => PermissionPreset | Promise<PermissionPreset>;
  /** Optional plugin allowlist for this turn (undefined = all active plugins). */
  enabledPlugins?: (botId?: string) => readonly string[] | undefined | Promise<readonly string[] | undefined>;
  fetchImpl?: typeof fetch;
}

/**
 * How many times one invocation may go back to the model with results.
 *
 * This was eight, and eight is below the twelve a turn is handed and below the forty a
 * person can set — so the ceiling a turn actually met was one nobody could see, and a
 * failure at eight told the person to raise `Model steps` in Settings, where raising it
 * changed nothing. The engine counts steps itself and aborts the driver the moment its
 * budget is passed, so this is a backstop above anything configurable rather than a
 * second, hidden limit underneath it.
 */
const MAX_ROUNDS = BUDGET_BOUNDS.maxSteps.max;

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

const MUTATING_TOOLS = new Set([
  'write_file',
  'edit_file',
  'move_file',
  'delete_file',
  'run_command',
]);

export function createOpenAiDriver(options: OpenAiDriverOptions): TurnDriver {
  const tools = options.tools ?? (() => ALL_TOOLS);

  /** The tools this turn may offer: no Space, no file tools; Plan mode & Read-only omit mutating tools. */
  function offeredFor(
    root: string | undefined,
    mode: TurnMode = 'normal',
    preset: PermissionPreset = DEFAULT_PERMISSION_PRESET,
    allowedPlugins?: readonly string[],
  ): readonly ToolDefinition[] {
    const base = tools();
    const pluginTools =
      options.pluginHost?.registeredTools(allowedPlugins) ?? [];
    const seenNames = new Set(base.map((tool) => tool.name));
    const combined: ToolDefinition[] = [...base];
    for (const tool of pluginTools) {
      if (!seenNames.has(tool.name)) {
        seenNames.add(tool.name);
        combined.push(tool);
      }
    }
    let available =
      root === undefined
        ? combined.filter((tool) => tool.requiresWorkspace !== true)
        : combined;
    available = filterToolsForPolicy(available, preset);
    if (mode === 'plan') {
      available = available.filter(
        (tool) =>
          !MUTATING_TOOLS.has(tool.name) && tool.needsApproval === undefined,
      );
    }
    return available;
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

  async function executeWithCheckpoint(input: {
    sessionId: string;
    callId: string;
    definition: ToolDefinition;
    rawArgs: unknown;
    context: ToolContext;
  }): Promise<{
    outcome: ToolOutcome & {args: Record<string, unknown>};
    checkpoint?: {checkpointId: string; paths: string[]};
  }> {
    const argsObj =
      typeof input.rawArgs === 'object' && input.rawArgs !== null
        ? (input.rawArgs as Record<string, unknown>)
        : {};
    const paths = checkpointPathsFor(input.definition.name, argsObj);
    const captured =
      options.checkpoints !== undefined && paths.length > 0
        ? await options.checkpoints.capture({
            sessionId: input.sessionId,
            callId: input.callId,
            tool: input.definition.name,
            workspaceRoot: input.context.workspaceRoot,
            paths,
          })
        : undefined;

    const outcome = await execute(input.definition, input.rawArgs, input.context);
    if (outcome.ok && captured !== undefined && options.checkpoints !== undefined) {
      await options.checkpoints.recordAfter({
        sessionId: input.sessionId,
        checkpointId: captured.checkpointId,
        workspaceRoot: input.context.workspaceRoot,
      });
      return {
        outcome,
        checkpoint: {
          checkpointId: captured.checkpointId,
          paths: captured.paths,
        },
      };
    }
    return {outcome};
  }

  async function* turn(input: {
    sessionId: string;
    history: readonly SessionEvent[];
    signal: AbortSignal;
    spaceId?: string;
    botId?: string;
    agentName?: string;
    mode?: TurnMode;
    drainSteer?: () => string[];
    decisions?: readonly {callId: string; confirmed: boolean}[];
    questionAnswers?: readonly {callId: string; answer: string}[];
    /** The harness's sentence for a continued turn. See `DriverRun.nudge`. */
    nudge?: string;
  }): AsyncGenerator<DriverEvent> {
    const resolved = await options.config(input.botId);
    if ('problem' in resolved) {
      yield {type: 'error', message: resolved.problem, code: 'model'};
      return;
    }

    const mode: TurnMode = input.mode ?? 'normal';
    const preset: PermissionPreset =
      (await options.permissionPreset?.(input.botId)) ?? DEFAULT_PERMISSION_PRESET;
    const allowedPlugins = await options.enabledPlugins?.(input.botId);
    const botMem = options.botMemory?.(input.botId);
    const root = await options.workspaceRoot?.(input.spaceId);
    const context: ToolContext | undefined =
      root === undefined
        ? undefined
        : {
            workspaceRoot: root,
            signal: input.signal,
            sessionId: input.sessionId,
            ...(input.spaceId === undefined ? {} : {spaceId: input.spaceId}),
            ...(input.botId === undefined ? {} : {botId: input.botId}),
            ...(options.memory === undefined ? {} : {memory: options.memory()}),
            ...(botMem === undefined ? {} : {botMemory: botMem}),
            ...(resolved.contextTokens === undefined
              ? {}
              : {contextTokens: resolved.contextTokens}),
          };
    const offered = offeredFor(root, mode, preset, allowedPlugins);
    const schemas = offered.map(schemaOf);
    const offeredByName = new Map(offered.map((tool) => [tool.name, tool]));
    const extensions =
      options.pluginHost === undefined
        ? []
        : await options.pluginHost.promptSections(
            {
              ...(root === undefined ? {} : {workspaceRoot: root}),
              ...(input.botId === undefined ? {} : {botId: input.botId}),
              mode,
            },
            allowedPlugins,
          );

    const system =
      (await options.system?.({
        tools: offered.map((tool) => ({
          name: tool.name,
          description: tool.description,
        })),
        ...(root === undefined ? {} : {workspaceRoot: root}),
        ...(input.botId === undefined ? {} : {botId: input.botId}),
        history: input.history,
        mode,
        ...(extensions.length === 0 ? {} : {extensions}),
      })) ?? FALLBACK_SYSTEM;
    let working: SessionEvent[] = [...input.history];
    /*
     * The harness's own sentence, when this is the continuation of a turn that ended
     * on a promise. It goes into the conversation this invocation sends and nowhere
     * else: it is scaffolding around one request, not something either side said.
     */
    if (input.nudge !== undefined && input.nudge.trim().length > 0) {
      working = [
        ...working,
        {
          ...stamp(working),
          type: 'user.message',
          text: input.nudge,
        } as SessionEvent,
      ];
    }
    const seen = new Map<string, number>();
    let decisions = input.decisions;
    let questionAnswers = input.questionAnswers;
    const usableWindow =
      (resolved.contextTokens ?? FALLBACK_WINDOW) -
      reserveFor(resolved.contextTokens ?? FALLBACK_WINDOW);
    const wireTokenBudget = Math.max(1024, Math.floor(usableWindow * 0.85));

    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      /* Settle any answered `ask_user` cards first on resume. */
      if (questionAnswers !== undefined && questionAnswers.length > 0) {
        for (const qa of questionAnswers) {
          const answerText = `The person answered: ${qa.answer}`;
          yield {
            type: 'tool.result',
            callId: qa.callId,
            tool: ASK_USER_TOOL_NAME,
            ok: true,
            result: answerText,
          };
          working = [
            ...working,
            {
              ...stamp(working),
              type: 'tool.result',
              callId: qa.callId,
              tool: ASK_USER_TOOL_NAME,
              ok: true,
              result: answerText,
            } as SessionEvent,
          ];
        }
        questionAnswers = undefined;
      }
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

          const definition = offeredByName.get(gate.tool) ?? toolNamed(gate.tool);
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
            working = [
              ...working,
              {
                ...stamp(working),
                type: 'tool.result',
                callId: gate.callId,
                tool: gate.tool,
                ok: false,
                result: DECLINED,
              } as SessionEvent,
            ];
            continue;
          }

          const {outcome, checkpoint} = await executeWithCheckpoint({
            sessionId: input.sessionId,
            callId: gate.callId,
            definition,
            rawArgs: gate.args,
            context,
          });
          if (checkpoint !== undefined) {
            yield {
              type: 'checkpoint.created',
              checkpointId: checkpoint.checkpointId,
              callId: gate.callId,
              tool: gate.tool,
              paths: checkpoint.paths,
            };
          }
          yield {
            type: 'tool.result',
            callId: gate.callId,
            tool: gate.tool,
            ok: outcome.ok,
            result: outcome.result,
          };
          working = [
            ...working,
            {
              ...stamp(working),
              type: 'tool.result',
              callId: gate.callId,
              tool: gate.tool,
              ok: outcome.ok,
              result: outcome.result,
            } as SessionEvent,
          ];
        }
        decisions = undefined;
      }

      /* Inject any mid-turn follow-up the person sent while tools were running. */
      const steers = input.drainSteer?.() ?? [];
      for (const steerText of steers) {
        yield {type: 'user.steer', text: steerText};
        working = [
          ...working,
          {
            ...stamp(working),
            type: 'user.steer',
            text: steerText,
          } as SessionEvent,
        ];
      }

      yield {type: 'step'};

      let text = '';
      let reasoning = '';
      let calls: OpenAiToolCall[] = [];

      const wireMessages = trimToolOutputsForBudget(
        messagesFrom(working, system, {
          ...(input.botId === undefined ? {} : {viewerBotId: input.botId}),
        }),
        wireTokenBudget,
      );
      const releaseSlot =
        options.scheduler === undefined
          ? undefined
          : await options.scheduler.acquire(resolved.url, {
              ...(resolved.maxConcurrent === undefined
                ? {}
                : {maxConcurrent: resolved.maxConcurrent}),
              signal: input.signal,
            });
      try {
        for await (const chunk of chatStream({
          url: resolved.url,
          ...(resolved.model === undefined ? {} : {model: resolved.model}),
          ...(resolved.apiKey === undefined ? {} : {apiKey: resolved.apiKey}),
          messages: wireMessages,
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
      } finally {
        releaseSlot?.();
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
            ...stamp(working),
            type: 'assistant.message',
            author: input.agentName ?? 'Moss',
            ...(input.botId === undefined ? {} : {botId: input.botId}),
            text,
            ...(reasoning.trim().length === 0 ? {} : {reasoning}),
          } as SessionEvent,
        ];
      }

      if (calls.length === 0) {
        yield {type: 'done'};
        return;
      }

      for (const [callIndex, call] of calls.entries()) {
        const callId =
          call.id.length > 0 ? call.id : `call_${round}_${callIndex}`;
        const parsedArgs = parseToolArguments(call.function.arguments);
        const args = parsedArgs.ok ? parsedArgs.args : {};
        const definition = offeredByName.get(call.function.name);

        yield {
          type: 'tool.call',
          callId,
          tool: call.function.name,
          args,
        };
        working = [
          ...working,
          {
            ...stamp(working),
            type: 'tool.call',
            callId,
            tool: call.function.name,
            args,
          } as SessionEvent,
        ];

        if (!parsedArgs.ok) {
          const problem =
            `The arguments for ${call.function.name} were not valid JSON (${parsedArgs.problem}). ` +
            'Send a valid JSON object matching the tool schema.';
          yield {
            type: 'tool.result',
            callId,
            tool: call.function.name,
            ok: false,
            result: problem,
          };
          working = [
            ...working,
            {
              ...stamp(working),
              type: 'tool.result',
              callId,
              tool: call.function.name,
              ok: false,
              result: problem,
            } as SessionEvent,
          ];
          continue;
        }

        if (definition === undefined) {
          const missing =
            mode === 'plan' && toolNamed(call.function.name) !== undefined
              ? `"${call.function.name}" is disabled in Plan mode. Finish the plan without changing files.`
              : `There is no tool called "${call.function.name}" available in this turn.`;
          yield {
            type: 'tool.result',
            callId,
            tool: call.function.name,
            ok: false,
            result: missing,
          };
          working = [
            ...working,
            {
              ...stamp(working),
              type: 'tool.result',
              callId,
              tool: call.function.name,
              ok: false,
              result: missing,
            } as SessionEvent,
          ];
          continue;
        }
        if (context === undefined && definition.requiresWorkspace === true) {
          const noSpace =
            'No folder is chosen, so the file tools cannot run. Ask the person ' +
            'to pick one in the Space panel.';
          yield {
            type: 'tool.result',
            callId,
            tool: call.function.name,
            ok: false,
            result: noSpace,
          };
          working = [
            ...working,
            {
              ...stamp(working),
              type: 'tool.result',
              callId,
              tool: call.function.name,
              ok: false,
              result: noSpace,
            } as SessionEvent,
          ];
          continue;
        }

        const effectiveContext: ToolContext = context ?? {
          workspaceRoot: '',
          signal: input.signal,
          sessionId: input.sessionId,
          ...(input.spaceId === undefined ? {} : {spaceId: input.spaceId}),
          ...(input.botId === undefined ? {} : {botId: input.botId}),
          ...(options.memory === undefined ? {} : {memory: options.memory()}),
          ...(botMem === undefined ? {} : {botMemory: botMem}),
          ...(resolved.contextTokens === undefined
            ? {}
            : {contextTokens: resolved.contextTokens}),
        };

        /* `ask_user` pauses the turn with a durable interactive question card. */
        if (call.function.name === ASK_USER_TOOL_NAME) {
          const questionText =
            typeof args.question === 'string' && args.question.trim().length > 0
              ? args.question.trim()
              : 'Could you clarify how you would like me to proceed?';
          const rawOptions = Array.isArray(args.options)
            ? args.options
                .filter((opt): opt is string => typeof opt === 'string' && opt.trim().length > 0)
                .map((opt) => opt.trim())
                .slice(0, 5)
            : undefined;
          yield {
            type: 'question.request',
            callId,
            question: questionText,
            ...(rawOptions !== undefined && rawOptions.length > 0
              ? {options: rawOptions}
              : {}),
            ...(typeof args.allowFreeform === 'boolean'
              ? {allowFreeform: args.allowFreeform}
              : {allowFreeform: true}),
          };
          return;
        }

        /*
         * The gate is decided here, in code, via the Permission Policy Engine and any
         * mounted `tool.before` plugin hooks. A denied call returns a clear refusal
         * result; an `ask` call parks the turn on an approval card.
         */
        const defaultNeedsApproval =
          (await definition.needsApproval?.(args, effectiveContext)) === true;
        const baseDecision = evaluatePolicy({
          preset,
          tool: definition,
          args,
          context: effectiveContext,
          defaultNeedsApproval,
        });
        const hookResult =
          options.pluginHost === undefined
            ? {decision: baseDecision}
            : await options.pluginHost.waterfall('tool.before', {
                tool: definition,
                args,
                context: effectiveContext,
                preset,
                decision: baseDecision,
              });
        if (hookResult.decision.decision === 'deny') {
          const reason =
            hookResult.decision.reason ??
            `"${call.function.name}" is not permitted in this turn.`;
          yield {
            type: 'tool.result',
            callId,
            tool: call.function.name,
            ok: false,
            result: reason,
          };
          working = [
            ...working,
            {
              ...stamp(working),
              type: 'tool.result',
              callId,
              tool: call.function.name,
              ok: false,
              result: reason,
            } as SessionEvent,
          ];
          continue;
        }
        if (hookResult.decision.decision === 'ask') {
          yield {
            type: 'approval.request',
            callId,
            tool: call.function.name,
            args,
            ...(await describeGate(definition, args, root)),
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
          const loopMsg =
            'You have already made this exact call twice. It will not answer ' +
            'differently a third time. Change the approach, or tell the person ' +
            'what you found so far.';
          yield {
            type: 'tool.result',
            callId,
            tool: call.function.name,
            ok: false,
            result: loopMsg,
          };
          working = [
            ...working,
            {
              ...stamp(working),
              type: 'tool.result',
              callId,
              tool: call.function.name,
              ok: false,
              result: loopMsg,
            } as SessionEvent,
          ];
          continue;
        }

        const toolStartedAt = Date.now();
        const {outcome, checkpoint} = await executeWithCheckpoint({
          sessionId: input.sessionId,
          callId,
          definition,
          rawArgs: args,
          context: effectiveContext,
        });
        options.pluginHost?.emit('tool.after', {
          tool: call.function.name,
          args,
          ok: outcome.ok,
          result: outcome.result,
          durationMs: Math.max(0, Date.now() - toolStartedAt),
        });
        if (checkpoint !== undefined) {
          yield {
            type: 'checkpoint.created',
            checkpointId: checkpoint.checkpointId,
            callId,
            tool: call.function.name,
            paths: checkpoint.paths,
          };
        }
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
            ...stamp(working),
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
      return turn({
        sessionId: input.sessionId,
        history: input.history,
        signal: input.signal,
        ...(input.spaceId === undefined ? {} : {spaceId: input.spaceId}),
        ...(input.botId === undefined ? {} : {botId: input.botId}),
        ...(input.agentName === undefined ? {} : {agentName: input.agentName}),
        ...(input.mode === undefined ? {} : {mode: input.mode}),
        ...(input.drainSteer === undefined ? {} : {drainSteer: input.drainSteer}),
        ...(input.nudge === undefined ? {} : {nudge: input.nudge}),
      });
    },
    resume(input: DriverResume): AsyncGenerator<DriverEvent> {
      return turn({
        sessionId: input.sessionId,
        history: input.history,
        signal: input.signal,
        decisions: input.decisions,
        ...(input.questionAnswers === undefined
          ? {}
          : {questionAnswers: input.questionAnswers}),
        ...(input.spaceId === undefined ? {} : {spaceId: input.spaceId}),
        ...(input.botId === undefined ? {} : {botId: input.botId}),
        ...(input.agentName === undefined ? {} : {agentName: input.agentName}),
        ...(input.mode === undefined ? {} : {mode: input.mode}),
        ...(input.drainSteer === undefined ? {} : {drainSteer: input.drainSteer}),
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
      const resolved = await options.config(input.botId);
      if ('problem' in resolved) {
        return '';
      }
      const root = await options.workspaceRoot?.(input.spaceId);
      const system =
        (await options.system?.({
          tools: [],
          ...(root === undefined ? {} : {workspaceRoot: root}),
          ...(input.botId === undefined ? {} : {botId: input.botId}),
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
        ...(resolved.apiKey === undefined ? {} : {apiKey: resolved.apiKey}),
        messages: [
          ...messagesFrom(input.history, system, {
            ...(input.botId === undefined ? {} : {viewerBotId: input.botId}),
          }),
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

/**
 * Arguments as the model sent them, with safe trailing-comma repair and an explicit
 * parse failure when the model sent broken JSON rather than silently passing `{}`.
 */
export function parseToolArguments(
  raw: string,
): {ok: true; args: Record<string, unknown>} | {ok: false; problem: string} {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {ok: true, args: {}};
  }
  const tryParse = (
    text: string,
  ): {ok: true; args: Record<string, unknown>} | {ok: false; problem: string} => {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return {ok: false, problem: 'expected a JSON object'};
      }
      return {ok: true, args: parsed as Record<string, unknown>};
    } catch (error) {
      return {
        ok: false,
        problem: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const direct = tryParse(trimmed);
  if (direct.ok) {
    return direct;
  }
  // Small models frequently emit trailing commas inside JSON objects/arrays.
  const repaired = trimmed.replace(/,\s*([}\]])/gu, '$1');
  if (repaired !== trimmed) {
    const second = tryParse(repaired);
    if (second.ok) {
      return second;
    }
  }
  return direct;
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
