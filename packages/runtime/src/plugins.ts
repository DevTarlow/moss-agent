/**
 * The plugin folder, and the one child process a plugin gets.
 *
 * A plugin is a directory under `userData/plugins/` with a
 * `marimo-plugin.json` at its root. The app reads that manifest and nothing
 * else: it never imports the plugin's code, so a plugin cannot reach the agent,
 * the IPC bridge or the stores. When the plugin is enabled the app starts one
 * child process and speaks JSON-RPC 2.0 over its stdin and stdout, one message
 * per line. Switching the plugin off, or quitting, ends the process.
 *
 * The host is deliberately thinner than the old in-process plugin stack: no
 * hooks, no prompt text, no settings screen of its own. A plugin offers tools,
 * and optionally asks the assistant a question through `host/turn` when the
 * person has allowed it.
 */
import {spawn} from 'node:child_process';
import type {ChildProcess} from 'node:child_process';
import {readdir, readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';

import {pluginManifestSchema} from '@marimo/protocol';
import type {
  PluginConnector,
  PluginManifest,
  PluginTool,
  PluginsSettings,
} from '@marimo/protocol';

/** One manifest as the store found it, with the problem when there is one. */
export interface PluginEntry {
  name: string;
  folder: string;
  manifest?: PluginManifest;
  problem?: string;
}

export interface PluginStoreOptions {
  /** `userData/plugins`. */
  root: string;
}

/**
 * The manifests on disk.
 *
 * A malformed manifest is *listed with its problem*, never skipped: a plugin
 * that vanished from the window is indistinguishable from one the app refused,
 * and the person cannot fix a file they cannot see.
 */
export class PluginStore {
  constructor(private readonly options: PluginStoreOptions) {}

  get root(): string {
    return this.options.root;
  }

  async list(): Promise<PluginEntry[]> {
    let names: string[];
    try {
      names = await readdir(this.options.root);
    } catch (error) {
      if (isMissing(error)) {
        return [];
      }
      throw error;
    }
    const entries: PluginEntry[] = [];
    for (const folder of names.sort()) {
      if (folder.startsWith('.')) {
        continue;
      }
      const entry = await this.read(folder);
      if (entry !== undefined) {
        entries.push(entry);
      }
    }
    return entries;
  }

  async read(folder: string): Promise<PluginEntry | undefined> {
    const dir = join(this.options.root, folder);
    let raw: string;
    try {
      raw = await readFile(join(dir, 'marimo-plugin.json'), 'utf8');
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      return {name: folder, folder: dir, problem: describe(error)};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {
        name: folder,
        folder: dir,
        problem: 'marimo-plugin.json is not valid JSON.',
      };
    }
    const manifest = pluginManifestSchema.safeParse(parsed);
    if (!manifest.success) {
      return {
        name: folder,
        folder: dir,
        problem: manifest.error.issues
          .map((issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`)
          .join('; '),
      };
    }
    if (manifest.data.name !== folder) {
      return {
        name: folder,
        folder: dir,
        manifest: manifest.data,
        problem:
          `The manifest calls the plugin "${manifest.data.name}", but its folder is ` +
          `"${folder}". Rename one to match the other.`,
      };
    }
    return {name: folder, folder: dir, manifest: manifest.data};
  }
}

/** The secrets and the plugin folders, as the host needs them. */
export interface PluginHostOptions {
  store: PluginStore;
  /** The current settings, read per call so a switch lands immediately. */
  settings: () => Promise<PluginsSettings>;
  /** A plain config value is in settings; a secret is read through here. */
  readSecret: (name: string, key: string) => Promise<string | undefined>;
  /**
   * The binary to run an `entry` plugin with, and the environment that makes it
   * Node. The app passes its own executable; a test passes `process.execPath`.
   */
  nodePath: string;
  /** Extra environment for the child, merged over the process's own. */
  env?: Record<string, string>;
  /** `host/notify`: the app turns it into a desktop notification. */
  notify: (plugin: string, title: string, body: string) => void;
  /** `host/turn`: the app runs a turn and answers with its text. */
  runTurn: (plugin: string, text: string) => Promise<{ok: boolean; text: string}>;
  log?: (plugin: string, message: string) => void;
  /** How long a tool call may take before it is refused. */
  callTimeoutMs?: number;
  /** How long a plugin gets to answer `shutdown` before it is killed. */
  shutdownTimeoutMs?: number;
}

interface Child {
  process: ChildProcess;
  name: string;
  buffer: string;
  pending: Map<number, PendingCall>;
  nextId: number;
  stderr: string;
  exited: boolean;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_CALL_TIMEOUT_MS = 120_000;

/**
 * The running plugins.
 *
 * One process per plugin, started on first use and kept until the plugin is
 * switched off, the app quits, or the process dies. A crash is reported and the
 * next call starts a fresh process, with a small backoff so a broken plugin
 * cannot spin.
 */
export class PluginHost {
  private readonly children = new Map<string, Child>();
  private readonly restarts = new Map<string, {at: number; count: number}>();
  private disposed = false;

  constructor(private readonly options: PluginHostOptions) {}

  running(name: string): boolean {
    const child = this.children.get(name);
    return child !== undefined && !child.exited;
  }

  /**
   * Calls one tool on an enabled plugin.
   *
   * Every failure is an answer rather than a throw, because the caller is a
   * tool: a plugin that is off, missing or broken is a sentence the model and
   * the person can read, not a failed turn.
   */
  async callTool(
    name: string,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ok: boolean; result: string}> {
    const settings = await this.options.settings();
    if (!settings.enabled.includes(name)) {
      return {ok: false, result: `The "${name}" plugin is switched off.`};
    }
    const entry = await this.options.store.read(name);
    if (entry?.manifest === undefined) {
      return {
        ok: false,
        result: `The "${name}" plugin cannot start: ${entry?.problem ?? 'its manifest is missing.'}`,
      };
    }
    if (!entry.manifest.tools.some((candidate) => candidate.name === tool)) {
      return {ok: false, result: `The "${name}" plugin has no "${tool}" tool.`};
    }
    let child: Child;
    try {
      child = await this.ensure(name, entry.manifest);
    } catch (error) {
      return {
        ok: false,
        result: `The "${name}" plugin did not start: ${describe(error)}`,
      };
    }
    try {
      const answer = await this.request(child, 'tool.call', {tool, args}, signal, this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
      const record =
        answer !== null && typeof answer === 'object'
          ? (answer as {ok?: unknown; content?: unknown; result?: unknown})
          : {};
      const result =
        typeof record.content === 'string'
          ? record.content
          : typeof record.result === 'string'
            ? record.result
            : JSON.stringify(answer ?? null);
      return {ok: record.ok !== false, result};
    } catch (error) {
      return {
        ok: false,
        result: `The "${name}" plugin failed: ${describe(error)}`,
      };
    }
  }

  /** Starts an enabled plugin now, so a long-lived one can begin its own work. */
  async start(name: string): Promise<void> {
    const settings = await this.options.settings();
    if (!settings.enabled.includes(name)) {
      return;
    }
    const entry = await this.options.store.read(name);
    if (entry?.manifest === undefined) {
      this.log(name, `cannot start: ${entry?.problem ?? 'manifest is missing'}`);
      return;
    }
    try {
      await this.ensure(name, entry.manifest);
    } catch (error) {
      this.log(name, `did not start: ${describe(error)}`);
    }
  }

  async startEnabled(): Promise<void> {
    const settings = await this.options.settings();
    for (const name of settings.enabled) {
      await this.start(name);
    }
  }

  /** Stops one plugin. A plugin that will not exit is killed. */
  async stop(name: string): Promise<void> {
    const child = this.children.get(name);
    this.children.delete(name);
    if (child === undefined) {
      return;
    }
    try {
      await this.request(
        child,
        'shutdown',
        {},
        undefined,
        this.options.shutdownTimeoutMs ?? 2_000,
      );
    } catch {
      // The kill below is the answer to a plugin that did not say goodbye.
    }
    child.process.kill('SIGTERM');
    setTimeout(() => {
      if (!child.exited) {
        child.process.kill('SIGKILL');
      }
    }, 500).unref();
  }

  async stopAll(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.children.keys()].map((name) => this.stop(name)));
  }

  dispose(): void {
    void this.stopAll();
  }

  /** Tool definitions for the agent, for every enabled plugin. */
  async definitions(): Promise<
    Array<{
      plugin: string;
      trusted: boolean;
      tool: PluginTool;
    }>
  > {
    const settings = await this.options.settings();
    const out: Array<{plugin: string; trusted: boolean; tool: PluginTool}> = [];
    for (const name of settings.enabled) {
      const entry = await this.options.store.read(name);
      if (entry?.manifest === undefined) {
        continue;
      }
      for (const tool of entry.manifest.tools) {
        out.push({plugin: name, trusted: settings.trusted.includes(name), tool});
      }
    }
    return out;
  }

  private async ensure(name: string, manifest: PluginManifest): Promise<Child> {
    const existing = this.children.get(name);
    if (existing !== undefined && !existing.exited) {
      return existing;
    }
    this.assertNotSpinning(name);
    if (this.disposed) {
      throw new Error('The app is shutting down.');
    }

    const settings = await this.options.settings();
    const secrets: Record<string, string> = {};
    const plain: Record<string, string | number | boolean> = {
      ...(settings.config[name] ?? {}),
    };
    for (const field of manifest.config) {
      if (!field.secret) {
        continue;
      }
      const value = await this.options.readSecret(name, field.key);
      if (value !== undefined) {
        secrets[field.key] = value;
      }
      if (field.required && value === undefined) {
        throw new Error(`set "${field.label}" first.`);
      }
    }
    for (const field of manifest.config) {
      if (field.secret || plain[field.key] !== undefined) {
        continue;
      }
      if (field.default !== undefined) {
        plain[field.key] = field.default;
      } else if (field.required) {
        throw new Error(`set "${field.label}" first.`);
      }
    }

    const child = this.spawnChild(name, manifest);
    this.children.set(name, child);
    try {
      await this.request(child, 'initialize', {
        apiVersion: 1,
        config: plain,
        secrets,
      }, undefined, 15_000);
    } catch (error) {
      child.process.kill('SIGKILL');
      this.children.delete(name);
      throw error;
    }
    return child;
  }

  private assertNotSpinning(name: string): void {
    const now = Date.now();
    const record = this.restarts.get(name);
    if (record === undefined || now - record.at > 10 * 60_000) {
      this.restarts.set(name, {at: now, count: 0});
      return;
    }
    if (record.count >= 5) {
      throw new Error(
        'it crashed five times in ten minutes, so it is left off until it is switched off and on again.',
      );
    }
  }

  private spawnChild(name: string, manifest: PluginManifest): Child {
    const folder = join(this.options.store.root, name);
    const [command, args] =
      manifest.command !== undefined
        ? [manifest.command[0] as string, manifest.command.slice(1)]
        : [this.options.nodePath, [resolve(folder, manifest.entry as string)]];
    const childProcess = spawn(command, args, {
      cwd: folder,
      env: {
        ...globalThis.process.env,
        ...this.options.env,
        ...(manifest.command === undefined ? {ELECTRON_RUN_AS_NODE: '1'} : {}),
        MARIMO_PLUGIN: name,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    const child: Child = {
      process: childProcess,
      name,
      buffer: '',
      pending: new Map(),
      nextId: 1,
      stderr: '',
      exited: false,
    };
    childProcess.stdout?.setEncoding('utf8');
    childProcess.stdout?.on('data', (chunk: string) => {
      this.onData(child, chunk);
    });
    childProcess.stderr?.setEncoding('utf8');
    childProcess.stderr?.on('data', (chunk: string) => {
      child.stderr = `${child.stderr}${chunk}`.slice(-4_000);
      for (const line of chunk.split('\n')) {
        if (line.trim().length > 0) {
          this.log(name, line);
        }
      }
    });
    childProcess.on('error', (error) => {
      this.failPending(child, describe(error));
    });
    /*
     * A child that exits between a call and its write turns the write into
     * `EPIPE` on the stdin socket. An unhandled `error` event there is an
     * uncaught exception in the main process, not a rejected call — and the
     * calls already pending would otherwise wait for their timeouts. The exit
     * handler still reports why the plugin stopped; this only makes sure the
     * input's own failure cannot take the app's process with it.
     */
    childProcess.stdin?.on('error', (error) => {
      this.failPending(
        child,
        `the plugin's input closed: ${describe(error)}`,
      );
    });
    childProcess.on('exit', (code, signal) => {
      child.exited = true;
      const why =
        signal !== null
          ? `it was ended by ${signal}`
          : `it exited with code ${String(code)}`;
      this.failPending(
        child,
        `${why}${child.stderr.trim().length === 0 ? '' : `: ${child.stderr.trim().split('\n').at(-1) ?? ''}`}`,
      );
      if (this.children.get(name) === child) {
        /*
         * An unexpected exit counts; a `stop()` removes the child first, so a
         * plugin the person switched off does not look like a crash.
         */
        this.children.delete(name);
        if (!this.disposed) {
          const record = this.restarts.get(name) ?? {
            at: Date.now(),
            count: 0,
          };
          this.restarts.set(name, {at: record.at, count: record.count + 1});
          this.log(name, `stopped: ${why}`);
        }
      }
    });
    return child;
  }

  private onData(child: Child, chunk: string): void {
    child.buffer += chunk;
    let newline = child.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = child.buffer.slice(0, newline).trim();
      child.buffer = child.buffer.slice(newline + 1);
      if (line.length > 0) {
        this.onMessage(child, line);
      }
      newline = child.buffer.indexOf('\n');
    }
  }

  private onMessage(child: Child, line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('not an object');
      }
      message = parsed as Record<string, unknown>;
    } catch {
      this.log(child.name, `sent a line that is not JSON: ${line.slice(0, 200)}`);
      return;
    }
    const id = message['id'];
    if (typeof id === 'number' && this.isResponse(message)) {
      const pending = child.pending.get(id);
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        child.pending.delete(id);
        if (isErrorResponse(message)) {
          pending.reject(new Error(errorMessage(message)));
        } else {
          pending.resolve(message['result']);
        }
      }
      return;
    }
    if (typeof message['method'] === 'string') {
      void this.onRequest(child, message, typeof id === 'number' ? id : undefined);
    }
  }

  private isResponse(message: Record<string, unknown>): boolean {
    return 'result' in message || 'error' in message;
  }

  private async onRequest(
    child: Child,
    message: Record<string, unknown>,
    id: number | undefined,
  ): Promise<void> {
    const method = message['method'] as string;
    const params =
      message['params'] !== null &&
      typeof message['params'] === 'object' &&
      !Array.isArray(message['params'])
        ? (message['params'] as Record<string, unknown>)
        : {};
    try {
      if (method === 'host/notify') {
        this.options.notify(
          child.name,
          typeof params['title'] === 'string' ? params['title'] : child.name,
          typeof params['body'] === 'string' ? params['body'] : '',
        );
        this.reply(child, id, null);
        return;
      }
      if (method === 'host/log') {
        this.log(
          child.name,
          typeof params['message'] === 'string' ? params['message'] : '',
        );
        this.reply(child, id, null);
        return;
      }
      if (method === 'host/turn') {
        const settings = await this.options.settings();
        if (!settings.allowTurns.includes(child.name)) {
          this.replyError(child, id, -32001, `The "${child.name}" plugin may not ask the assistant a question.`);
          return;
        }
        const text = typeof params['text'] === 'string' ? params['text'] : '';
        if (text.trim().length === 0) {
          this.replyError(child, id, -32602, 'host/turn needs some text.');
          return;
        }
        const answer = await this.options.runTurn(child.name, text);
        this.reply(child, id, answer);
        return;
      }
      this.replyError(child, id, -32601, `Unknown method: ${method}`);
    } catch (error) {
      this.replyError(child, id, -32603, describe(error));
    }
  }

  private reply(child: Child, id: number | undefined, result: unknown): void {
    if (id === undefined) {
      return;
    }
    this.write(child, {jsonrpc: '2.0', id, result});
  }

  private replyError(
    child: Child,
    id: number | undefined,
    code: number,
    message: string,
  ): void {
    if (id === undefined) {
      return;
    }
    this.write(child, {jsonrpc: '2.0', id, error: {code, message}});
  }

  private request(
    child: Child,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<unknown> {
    return new Promise((resolvePromise, reject) => {
      if (child.exited) {
        reject(new Error('the plugin is not running'));
        return;
      }
      const id = child.nextId++;
      const timer = setTimeout(() => {
        child.pending.delete(id);
        reject(new Error(`${method} took longer than ${Math.round(timeoutMs / 1000)} seconds`));
      }, timeoutMs);
      let abort: (() => void) | undefined;
      const settle = (): void => {
        if (abort !== undefined) {
          signal?.removeEventListener('abort', abort);
        }
      };
      const pending: PendingCall = {
        resolve: (value) => {
          settle();
          resolvePromise(value);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
        timer,
      };
      child.pending.set(id, pending);
      abort = (): void => {
        if (!child.pending.has(id)) {
          return;
        }
        clearTimeout(timer);
        child.pending.delete(id);
        reject(new Error('the call was stopped'));
      };
      if (signal !== undefined) {
        if (signal.aborted) {
          abort();
          return;
        }
        signal.addEventListener('abort', abort, {once: true});
      }
      this.write(child, {jsonrpc: '2.0', id, method, params});
    });
  }

  private write(child: Child, message: Record<string, unknown>): void {
    const stdin = child.process.stdin;
    /*
     * Writing into a stream whose other end is gone is a failure event, not a
     * return value, so it is checked before the write rather than caught after
     * one. The pending calls are answered here instead of at their timeouts.
     */
    if (child.exited || stdin === null || !stdin.writable) {
      this.failPending(child, `${child.name} is not running.`);
      return;
    }
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  private failPending(child: Child, reason: string): void {
    for (const pending of child.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    child.pending.clear();
  }

  private log(plugin: string, message: string): void {
    if (message.trim().length === 0) {
      return;
    }
    this.options.log?.(plugin, message);
  }
}

/** The connectors an installed plugin offers, for the card's "Add" buttons. */
export function connectorsOf(manifest: PluginManifest): PluginConnector[] {
  return manifest.connectors;
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as {code?: string}).code === 'ENOENT'
  );
}

function isErrorResponse(message: Record<string, unknown>): boolean {
  return 'error' in message;
}

function errorMessage(message: Record<string, unknown>): string {
  const error = message['error'];
  if (error !== null && typeof error === 'object') {
    const record = error as {message?: unknown};
    if (typeof record.message === 'string') {
      return record.message;
    }
  }
  return 'The plugin refused the call.';
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
