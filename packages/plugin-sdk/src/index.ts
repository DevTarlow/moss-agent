/**
 * The authoring side of a Marimo plugin.
 *
 * A plugin is a program the app starts as a child process and speaks JSON-RPC
 * to over stdin and stdout. This package is the small amount of plumbing that
 * turns a few tool handlers into that program: `definePlugin` describes the
 * tools, `serve` answers the wire, and the host helpers let a tool ask the app
 * for a notification, a log line or an assistant turn.
 *
 * It holds no dependency beyond the protocol's types. The wire is newline
 * delimited JSON, so there is no framework to load, and a plugin bundled with
 * esbuild is one file the app can run with its own binary.
 */
import {createInterface} from 'node:readline';

import type {PluginTool} from '@marimo/protocol';

/** The plain (non-secret) configuration values `initialize` delivers. */
export type PluginConfig = Record<string, string | number | boolean>;

/** The secret configuration values `initialize` delivers. */
export type PluginSecrets = Record<string, string>;

/** The parameters of the `initialize` request. */
export interface InitializeParams {
  apiVersion: number;
  config: PluginConfig;
  secrets: PluginSecrets;
}

/** An answer from `host/turn`. */
export interface AssistantAnswer {
  ok: boolean;
  text: string;
}

/**
 * What a tool returns.
 *
 * `content` is what the model and the person read. A refused call is a result
 * with `ok: false`, not a thrown error: the turn still needs an answer, and a
 * sentence is more useful to the model than a failed request.
 */
export interface ToolResult {
  ok?: boolean;
  content: string;
}

/** A tool handler may answer with a string, which becomes its content. */
export type ToolOutcome = ToolResult | string;

/** The function a tool runs. */
export type ToolHandler = (
  args: Record<string, unknown>,
  context: PluginContext,
) => Promise<ToolOutcome> | ToolOutcome;

/**
 * What a tool handler is given when it runs.
 *
 * The configuration and secrets are filled from `initialize`. They are
 * read-only here because the app owns them: a plugin that wants a new value
 * asks the person to set it in Settings, rather than editing a copy nobody
 * sees.
 */
export interface PluginContext {
  /** The name the app started, from `MARIMO_PLUGIN`. */
  readonly plugin: string;
  readonly config: Readonly<PluginConfig>;
  readonly secrets: Readonly<PluginSecrets>;
  /** Shows a desktop notification through the app. */
  notify(title: string, body: string): Promise<void>;
  /** Writes a line to the app's log, which is where a plugin's output belongs. */
  log(message: string): Promise<void>;
  /** Asks the assistant a question, when the person allowed this plugin to. */
  askAssistant(text: string): Promise<AssistantAnswer>;
}

/** One tool, as the plugin offers it and the manifest describes it. */
export interface PluginToolDefinition extends Pick<
  PluginTool,
  'description' | 'inputSchema' | 'readOnly'
> {
  /**
   * The tool's implementation.
   *
   * `args` is whatever the model sent. The manifest's `inputSchema` is
   * documentation, so the handler validates its own arguments and answers a
   * refusal as a `ToolResult`.
   */
  run: ToolHandler;
}

/** Everything `definePlugin` accepts. */
export interface PluginDefinitionOptions {
  /** Keyed by the tool name the model calls and the manifest lists. */
  tools: Record<string, PluginToolDefinition>;
  /**
   * Runs once, before the first tool call.
   *
   * Its result is the answer to `initialize`. Use it to open a connection or
   * read the configuration; a throw refuses the startup with its message.
   */
  onInitialize?(
    params: InitializeParams,
    context: PluginContext,
  ): Promise<unknown> | unknown;
}

/** A plugin ready to be served. */
export interface PluginDefinition extends PluginDefinitionOptions {
  tools: Record<string, PluginToolDefinition>;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/**
 * The requests a plugin sends to the app.
 *
 * One link per process is enough: the host starts one child per plugin, so
 * there is one app on the other end of stdin.
 */
class HostLink {
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, {resolve, reject});
      send({jsonrpc: '2.0', id, method, params});
    });
  }

  /** Settles a response to one of this plugin's requests. */
  accept(message: Record<string, unknown>): void {
    const id = message['id'];
    if (typeof id !== 'number') {
      return;
    }
    const pending = this.pending.get(id);
    if (pending === undefined) {
      process.stderr.write(`[marimo-plugin] no request waits for id ${id}\n`);
      return;
    }
    this.pending.delete(id);
    const error = message['error'];
    if (isRecord(error) && typeof error['message'] === 'string') {
      pending.reject(new Error(error['message']));
      return;
    }
    pending.resolve(message['result']);
  }

  /** Refuses every request still in flight, so a dead app is not a hang. */
  fail(reason: string): void {
    for (const pending of this.pending.values()) {
      pending.reject(new Error(reason));
    }
    this.pending.clear();
  }
}

/**
 * The one link to the app.
 *
 * A plugin process serves one plugin, so a module-level link is the whole
 * lifetime of `serve`. The exported helpers use it; a tool usually reaches
 * them through its context, which also carries the configuration.
 */
let active: HostLink | undefined;

/**
 * Describes a plugin.
 *
 * The tool names are checked here rather than when a call arrives, because the
 * same names have to be written into `marimo-plugin.json`: a name the manifest
 * cannot hold is a tool the card never lists and the model never sees.
 */
export function definePlugin(
  options: PluginDefinitionOptions,
): PluginDefinition {
  for (const [name, tool] of Object.entries(options.tools)) {
    if (name.length > 24 || !/^[a-z0-9][a-z0-9_-]*$/u.test(name)) {
      throw new Error(
        `"${name}" is not a tool name: use lower-case letters, digits, - and _, start with a letter or digit, and keep it to 24 characters.`,
      );
    }
    if (tool.description.trim().length === 0) {
      throw new Error(`The "${name}" tool needs a description for the model.`);
    }
  }
  return options;
}

/**
 * Reads requests from stdin until the app closes it.
 *
 * stdout is the wire. Never write anything else to it; a stray word is a line
 * the host cannot parse. Use `log` for output, or stderr, which the app logs.
 */
export function serve(plugin: PluginDefinition): void {
  if (active !== undefined) {
    throw new Error('serve() was already called in this process.');
  }
  const link = new HostLink();
  active = link;

  const tools = new Map(Object.entries(plugin.tools));
  const state: {config: PluginConfig; secrets: PluginSecrets} = {
    config: {},
    secrets: {},
  };
  const context: PluginContext = {
    plugin: process.env['MARIMO_PLUGIN'] ?? '',
    get config(): Readonly<PluginConfig> {
      return state.config;
    },
    get secrets(): Readonly<PluginSecrets> {
      return state.secrets;
    },
    notify: async (title, body) => {
      await notify(title, body);
    },
    log: async (message) => {
      await log(message);
    },
    askAssistant,
  };

  const handleRequest = async (
    message: Record<string, unknown>,
  ): Promise<void> => {
    const id = typeof message['id'] === 'number' ? message['id'] : undefined;
    const method = message['method'];
    const params = paramsOf(message);

    try {
      if (method === 'initialize') {
        if (params['apiVersion'] !== 1) {
          replyError(
            id,
            -32602,
            `This plugin speaks API version 1, not ${String(params['apiVersion'])}.`,
          );
          return;
        }
        state.config = configOf(params['config']);
        state.secrets = secretsOf(params['secrets']);
        const answer = await plugin.onInitialize?.(
          {apiVersion: 1, config: state.config, secrets: state.secrets},
          context,
        );
        // `undefined` would omit `result` and leave the host waiting, so an
        // initialiser with nothing to say answers null.
        reply(id, answer ?? null);
        return;
      }

      if (method === 'tool.call') {
        const name = typeof params['tool'] === 'string' ? params['tool'] : '';
        const tool = tools.get(name);
        if (tool === undefined) {
          replyError(id, -32602, `This plugin has no "${name}" tool.`);
          return;
        }
        const args = isRecord(params['args']) ? params['args'] : {};
        try {
          const outcome: unknown = await tool.run(args, context);
          reply(id, toolResult(outcome));
        } catch (failure) {
          // A thrown handler is still an answer, so the turn keeps its result
          // and the model reads what went wrong.
          reply(id, {
            ok: false,
            content: `The "${name}" tool failed: ${describe(failure)}`,
          });
        }
        return;
      }

      if (method === 'shutdown') {
        const answer = {
          jsonrpc: '2.0',
          ...(id === undefined ? {} : {id}),
          result: null,
        };
        // Leave only after the answer is written; the host waits for it before
        // it ends the process.
        send(answer, () => {
          process.exit(0);
        });
        return;
      }

      replyError(id, -32601, `Unknown method: ${String(method)}`);
    } catch (failure) {
      replyError(id, -32603, describe(failure));
    }
  };

  /*
   * Host requests are answered in the order they arrive: initialize has to
   * finish before a tool runs, and shutdown has to answer after the tools
   * already sent. A response to a request this plugin made is settled straight
   * away instead, so a handler waiting on host/turn cannot deadlock the queue.
   */
  let queue = Promise.resolve();
  const dispatch = (line: string): void => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      replyError(
        undefined,
        -32700,
        'This plugin received a line that is not JSON.',
      );
      return;
    }
    if (!isRecord(message)) {
      replyError(undefined, -32600, 'A JSON-RPC message has to be an object.');
      return;
    }
    if (typeof message['method'] !== 'string') {
      link.accept(message);
      return;
    }
    queue = queue
      .then(() => handleRequest(message))
      .catch((failure: unknown) => {
        // A handler catches its own failures. This keeps one unexpected throw
        // from stopping every later request, including shutdown.
        process.stderr.write(`[marimo-plugin] ${describe(failure)}\n`);
      });
  };

  const lines = createInterface({input: process.stdin, terminal: false});
  lines.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      void dispatch(trimmed);
    }
  });
  lines.on('close', () => {
    // The app is gone, so a request still waiting on it has no answer.
    link.fail('The app closed the plugin connection.');
    active = undefined;
  });
}

/** Shows a desktop notification through the app. */
export async function notify(title: string, body: string): Promise<void> {
  await requireLink().request('host/notify', {title, body});
}

/** Writes a line to the app's log rather than to the wire. */
export async function log(message: string): Promise<void> {
  await requireLink().request('host/log', {message});
}

/**
 * Asks the assistant a question.
 *
 * A plugin may only do this when the person ticked "Let it ask the assistant".
 * A refusal is an answer with `ok: false` and the app's sentence, because a
 * bridge that cannot reach the assistant should say so in its tool result.
 */
export async function askAssistant(text: string): Promise<AssistantAnswer> {
  try {
    const answer = await requireLink().request('host/turn', {text});
    if (isRecord(answer)) {
      return {
        ok: answer['ok'] !== false,
        text: typeof answer['text'] === 'string' ? answer['text'] : '',
      };
    }
    return {ok: false, text: 'The assistant gave no answer.'};
  } catch (failure) {
    return {ok: false, text: describe(failure)};
  }
}

function requireLink(): HostLink {
  if (active === undefined) {
    throw new Error(
      'The plugin is not being served. Call serve() before using a host helper.',
    );
  }
  return active;
}

function send(message: Record<string, unknown>, onFlush?: () => void): void {
  process.stdout.write(`${JSON.stringify(message)}\n`, onFlush);
}

function reply(id: number | undefined, result: unknown): void {
  send({jsonrpc: '2.0', ...(id === undefined ? {} : {id}), result});
}

function replyError(
  id: number | undefined,
  code: number,
  message: string,
): void {
  send({
    jsonrpc: '2.0',
    ...(id === undefined ? {} : {id}),
    error: {code, message},
  });
}

function paramsOf(message: Record<string, unknown>): Record<string, unknown> {
  return isRecord(message['params']) ? message['params'] : {};
}

function configOf(value: unknown): PluginConfig {
  const config: PluginConfig = {};
  if (!isRecord(value)) {
    return config;
  }
  for (const [key, item] of Object.entries(value)) {
    if (
      typeof item === 'string' ||
      typeof item === 'number' ||
      typeof item === 'boolean'
    ) {
      config[key] = item;
    }
  }
  return config;
}

function secretsOf(value: unknown): PluginSecrets {
  const secrets: PluginSecrets = {};
  if (!isRecord(value)) {
    return secrets;
  }
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') {
      secrets[key] = item;
    }
  }
  return secrets;
}

/**
 * Brings a handler's answer into the shape `tool.call` promises.
 *
 * Plugins are often plain JavaScript, so this also has to cope with a handler
 * that returned nothing at all.
 */
function toolResult(outcome: unknown): ToolResult {
  if (typeof outcome === 'string') {
    return {content: outcome};
  }
  if (isRecord(outcome) && typeof outcome['content'] === 'string') {
    return {
      ...(typeof outcome['ok'] === 'boolean' ? {ok: outcome['ok']} : {}),
      content: outcome['content'],
    };
  }
  return {content: JSON.stringify(outcome ?? null)};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
