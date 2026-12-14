/**
 * A lightweight Cordis-inspired plugin kernel (~250 lines, zero dependencies).
 *
 * Five ideas borrowed from DeepSeek Harness's Cordis architecture:
 * 1. A plugin is `{ name, inject?, apply(ctx, config) }`.
 * 2. Services live in a shared repository (`ctx.provide` / `ctx.get`), decoupling
 *    plugins from concrete imports.
 * 3. `inject` expresses load order declaratively: a plugin waits until its required
 *    services exist, then mounts automatically.
 * 4. Every registration is a reversible effect (`ctx.effect`), so disabling or
 *    reloading a plugin cleanly unwinds its tools, prompt sections, hooks, profiles,
 *    and channel bridges with no app restart.
 * 5. Typed hooks (`emit`, `serial`, `waterfall`, `bail`) let policies and plugins
 *    observe or wrap tool execution, prompt composition, and turn lifecycle.
 */
import type {ModelProfile} from '../model/profiles.js';
import type {ToolContext, ToolDefinition} from '../tools/contract.js';
import {ChannelRegistry, type ChannelAdapter} from './channels.js';
import type {PermissionDecision, PermissionPreset} from './policy.js';

export type Disposer = () => void | Promise<void>;

export interface PromptContributionInput {
  workspaceRoot?: string;
  botId?: string;
  mode?: 'normal' | 'plan';
}

export type PromptContributor = (
  input: PromptContributionInput,
) => string | undefined | Promise<string | undefined>;

export interface ToolBeforePayload {
  tool: ToolDefinition;
  args: Record<string, unknown>;
  context: ToolContext;
  preset: PermissionPreset;
  decision: PermissionDecision;
}

export interface ToolAfterPayload {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  result: unknown;
  durationMs: number;
}

export interface TurnLifecyclePayload {
  sessionId: string;
  turnId: string;
  botId?: string;
  spaceId?: string;
}

export interface WaterfallHookMap {
  'tool.before': ToolBeforePayload;
  'prompt.compose': {sections: string[]; input: PromptContributionInput};
}

export interface EmitHookMap {
  'tool.after': ToolAfterPayload;
  'turn.after': TurnLifecyclePayload & {outcome: 'completed' | 'failed' | 'aborted' | 'waiting'};
}

export interface SerialHookMap {
  'turn.before': TurnLifecyclePayload;
}

export interface BailHookMap {
  'tool.resolve': {name: string};
}

export type WaterfallListener<T> = (
  payload: T,
  next: (value: T) => Promise<T> | T,
) => Promise<T> | T;

export type EmitListener<T> = (payload: T) => void;
export type SerialListener<T> = (payload: T) => void | Promise<void>;
export type BailListener<T, R = unknown> = (payload: T) => R | undefined;

export interface MossPlugin<Config = Record<string, unknown>> {
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  /** Service keys that must be provided before `apply` runs. */
  readonly inject?: readonly string[];
  apply(ctx: PluginContext, config: Config): void | Promise<void>;
}

export interface PluginContext {
  readonly pluginName: string;
  get<T>(serviceKey: string): T;
  has(serviceKey: string): boolean;
  provide<T>(serviceKey: string, service: T): void;
  /** Registers cleanup run in reverse order when this plugin unloads. */
  effect(dispose: Disposer): void;
  registerTool(tool: ToolDefinition): void;
  contributePrompt(contributor: PromptContributor): void;
  registerModelProfile(profile: ModelProfile): void;
  registerChannel(adapter: ChannelAdapter): void;
  onWaterfall<K extends keyof WaterfallHookMap>(
    event: K,
    listener: WaterfallListener<WaterfallHookMap[K]>,
    options?: {prepend?: boolean},
  ): () => void;
  onEmit<K extends keyof EmitHookMap>(
    event: K,
    listener: EmitListener<EmitHookMap[K]>,
  ): () => void;
  onSerial<K extends keyof SerialHookMap>(
    event: K,
    listener: SerialListener<SerialHookMap[K]>,
  ): () => void;
  onBail<K extends keyof BailHookMap>(
    event: K,
    listener: BailListener<BailHookMap[K]>,
  ): () => void;
}

export type PluginState = 'active' | 'waiting' | 'failed';

export interface PluginStatus {
  name: string;
  version?: string;
  description?: string;
  state: PluginState;
  missingServices?: string[];
  error?: string;
  tools: string[];
}

interface MountedPlugin {
  plugin: MossPlugin<Record<string, unknown>>;
  config: Record<string, unknown>;
  state: PluginState;
  error?: string;
  disposers: Disposer[];
  tools: string[];
}

export interface RegisteredPluginTool {
  pluginName: string;
  tool: ToolDefinition;
}

export class PluginHost {
  private readonly services = new Map<string, {value: unknown; owner: string}>();
  private readonly mounted = new Map<string, MountedPlugin>();
  private readonly activating = new Set<string>();
  private readonly tools: RegisteredPluginTool[] = [];
  private readonly prompts: Array<{pluginName: string; fn: PromptContributor}> = [];
  private readonly profiles: Array<{pluginName: string; profile: ModelProfile}> = [];
  private readonly waterfalls = new Map<string, Array<{owner: string; fn: WaterfallListener<unknown>}>>();
  private readonly emits = new Map<string, Array<{owner: string; fn: EmitListener<unknown>}>>();
  private readonly serials = new Map<string, Array<{owner: string; fn: SerialListener<unknown>}>>();
  private readonly bails = new Map<string, Array<{owner: string; fn: BailListener<unknown>}>>();
  readonly channels = new ChannelRegistry();

  constructor() {
    this.services.set('channels', {value: this.channels, owner: 'core'});
  }

  provide<T>(serviceKey: string, service: T, owner = 'core'): () => void {
    this.services.set(serviceKey, {value: service, owner});
    void this.tryActivateWaiting();
    return () => {
      const current = this.services.get(serviceKey);
      if (current?.owner === owner && current.value === service) {
        this.services.delete(serviceKey);
      }
    };
  }

  has(serviceKey: string): boolean {
    return this.services.has(serviceKey);
  }

  get<T>(serviceKey: string): T {
    const entry = this.services.get(serviceKey);
    if (entry === undefined) {
      throw new Error(`Service "${serviceKey}" is not mounted.`);
    }
    return entry.value as T;
  }

  /**
   * Registers and activates a plugin once all its `inject` services exist.
   * Safe against failures: an error inside `apply()` rolls back partial effects
   * and marks the plugin `failed` without taking down the host.
   */
  async mount<Config extends Record<string, unknown> = Record<string, unknown>>(
    plugin: MossPlugin<Config>,
    config: Config = {} as Config,
  ): Promise<PluginStatus> {
    if (this.mounted.has(plugin.name)) {
      await this.unload(plugin.name);
    }
    const record: MountedPlugin = {
      plugin: plugin as unknown as MossPlugin<Record<string, unknown>>,
      config,
      state: 'waiting',
      disposers: [],
      tools: [],
    };
    this.mounted.set(plugin.name, record);
    await this.activate(record);
    return this.statusOf(record);
  }

  /** Unwinds every effect registered by `pluginName` in LIFO order. */
  async unload(pluginName: string): Promise<void> {
    const record = this.mounted.get(pluginName);
    if (record === undefined) {
      return;
    }
    this.mounted.delete(pluginName);
    await this.disposeRecord(record);
  }

  /** Unloads every mounted plugin cleanly (called on app quit or test teardown). */
  async disposeAll(): Promise<void> {
    const names = [...this.mounted.keys()].reverse();
    for (const name of names) {
      await this.unload(name);
    }
  }

  statuses(): PluginStatus[] {
    return [...this.mounted.values()].map((record) => this.statusOf(record));
  }

  registeredTools(enabledPlugins?: readonly string[]): ToolDefinition[] {
    if (enabledPlugins === undefined) {
      return this.tools.map((entry) => entry.tool);
    }
    const allowed = new Set(enabledPlugins);
    return this.tools
      .filter((entry) => allowed.has(entry.pluginName))
      .map((entry) => entry.tool);
  }

  toolEntries(): readonly RegisteredPluginTool[] {
    return this.tools;
  }

  registeredProfiles(): ModelProfile[] {
    return this.profiles.map((entry) => entry.profile);
  }

  async promptSections(
    input: PromptContributionInput,
    enabledPlugins?: readonly string[],
  ): Promise<string[]> {
    const allowed =
      enabledPlugins === undefined ? undefined : new Set(enabledPlugins);
    const sections: string[] = [];
    for (const entry of this.prompts) {
      if (allowed !== undefined && !allowed.has(entry.pluginName)) {
        continue;
      }
      try {
        const text = await entry.fn(input);
        if (typeof text === 'string' && text.trim().length > 0) {
          sections.push(text.trim());
        }
      } catch {
        // A broken prompt contributor never crashes a turn.
      }
    }
    const composed = await this.waterfall('prompt.compose', {sections, input});
    return composed.sections;
  }

  async waterfall<K extends keyof WaterfallHookMap>(
    event: K,
    initial: WaterfallHookMap[K],
  ): Promise<WaterfallHookMap[K]> {
    const listeners = this.waterfalls.get(event) ?? [];
    let index = 0;
    const run = async (value: WaterfallHookMap[K]): Promise<WaterfallHookMap[K]> => {
      const current = listeners[index];
      index += 1;
      if (current === undefined) {
        return value;
      }
      return (await current.fn(value, (nextVal) =>
        run(nextVal as WaterfallHookMap[K]),
      )) as WaterfallHookMap[K];
    };
    return run(initial);
  }

  emit<K extends keyof EmitHookMap>(event: K, payload: EmitHookMap[K]): void {
    const listeners = this.emits.get(event) ?? [];
    for (const entry of listeners) {
      try {
        entry.fn(payload);
      } catch {
        // Observers must never break the emitter.
      }
    }
  }

  async serial<K extends keyof SerialHookMap>(
    event: K,
    payload: SerialHookMap[K],
  ): Promise<void> {
    const listeners = this.serials.get(event) ?? [];
    for (const entry of listeners) {
      await entry.fn(payload);
    }
  }

  bail<K extends keyof BailHookMap, R = unknown>(
    event: K,
    payload: BailHookMap[K],
  ): R | undefined {
    const listeners = this.bails.get(event) ?? [];
    for (const entry of listeners) {
      const out = entry.fn(payload);
      if (out !== undefined) {
        return out as R;
      }
    }
    return undefined;
  }

  private async tryActivateWaiting(): Promise<void> {
    for (const record of this.mounted.values()) {
      if (record.state === 'waiting') {
        await this.activate(record);
      }
    }
  }

  private async activate(record: MountedPlugin): Promise<void> {
    if (this.activating.has(record.plugin.name) || record.state === 'active') {
      return;
    }
    const missing = (record.plugin.inject ?? []).filter(
      (key) => !this.services.has(key),
    );
    if (missing.length > 0) {
      record.state = 'waiting';
      return;
    }

    this.activating.add(record.plugin.name);
    const ctx = this.createContext(record);
    try {
      await record.plugin.apply(ctx, record.config);
      record.state = 'active';
      record.error = undefined;
    } catch (error) {
      await this.disposeRecord(record);
      record.state = 'failed';
      record.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.activating.delete(record.plugin.name);
    }
    if (record.state === 'active') {
      await this.tryActivateWaiting();
    }
  }

  private createContext(record: MountedPlugin): PluginContext {
    const owner = record.plugin.name;
    const effect = (dispose: Disposer): void => {
      record.disposers.push(dispose);
    };

    return {
      pluginName: owner,
      get: <T>(key: string) => this.get<T>(key),
      has: (key: string) => this.has(key),
      provide: <T>(key: string, service: T) => {
        effect(this.provide(key, service, owner));
      },
      effect,
      registerTool: (tool: ToolDefinition) => {
        const entry: RegisteredPluginTool = {pluginName: owner, tool};
        this.tools.push(entry);
        record.tools.push(tool.name);
        effect(() => {
          const idx = this.tools.indexOf(entry);
          if (idx >= 0) {
            this.tools.splice(idx, 1);
          }
          const nameIdx = record.tools.indexOf(tool.name);
          if (nameIdx >= 0) {
            record.tools.splice(nameIdx, 1);
          }
        });
      },
      contributePrompt: (fn: PromptContributor) => {
        const entry = {pluginName: owner, fn};
        this.prompts.push(entry);
        effect(() => {
          const idx = this.prompts.indexOf(entry);
          if (idx >= 0) {
            this.prompts.splice(idx, 1);
          }
        });
      },
      registerModelProfile: (profile: ModelProfile) => {
        const entry = {pluginName: owner, profile};
        this.profiles.push(entry);
        effect(() => {
          const idx = this.profiles.indexOf(entry);
          if (idx >= 0) {
            this.profiles.splice(idx, 1);
          }
        });
      },
      registerChannel: (adapter: ChannelAdapter) => {
        const dispose = this.channels.register(owner, adapter);
        effect(dispose);
      },
      onWaterfall: (event, listener, opts) => {
        const list = this.waterfalls.get(event) ?? [];
        const entry = {owner, fn: listener as WaterfallListener<unknown>};
        if (opts?.prepend === true) {
          list.unshift(entry);
        } else {
          list.push(entry);
        }
        this.waterfalls.set(event, list);
        const off = (): void => {
          const idx = list.indexOf(entry);
          if (idx >= 0) {
            list.splice(idx, 1);
          }
        };
        effect(off);
        return off;
      },
      onEmit: (event, listener) => {
        const list = this.emits.get(event) ?? [];
        const entry = {owner, fn: listener as EmitListener<unknown>};
        list.push(entry);
        this.emits.set(event, list);
        const off = (): void => {
          const idx = list.indexOf(entry);
          if (idx >= 0) {
            list.splice(idx, 1);
          }
        };
        effect(off);
        return off;
      },
      onSerial: (event, listener) => {
        const list = this.serials.get(event) ?? [];
        const entry = {owner, fn: listener as SerialListener<unknown>};
        list.push(entry);
        this.serials.set(event, list);
        const off = (): void => {
          const idx = list.indexOf(entry);
          if (idx >= 0) {
            list.splice(idx, 1);
          }
        };
        effect(off);
        return off;
      },
      onBail: (event, listener) => {
        const list = this.bails.get(event) ?? [];
        const entry = {owner, fn: listener as BailListener<unknown>};
        list.push(entry);
        this.bails.set(event, list);
        const off = (): void => {
          const idx = list.indexOf(entry);
          if (idx >= 0) {
            list.splice(idx, 1);
          }
        };
        effect(off);
        return off;
      },
    };
  }

  private async disposeRecord(record: MountedPlugin): Promise<void> {
    const list = record.disposers.splice(0, record.disposers.length).reverse();
    for (const fn of list) {
      try {
        await fn();
      } catch {
        // Teardown must continue unwinding remaining effects.
      }
    }
    record.tools = [];
  }

  private statusOf(record: MountedPlugin): PluginStatus {
    const missing = (record.plugin.inject ?? []).filter(
      (key) => !this.services.has(key),
    );
    return {
      name: record.plugin.name,
      ...(record.plugin.version === undefined
        ? {}
        : {version: record.plugin.version}),
      ...(record.plugin.description === undefined
        ? {}
        : {description: record.plugin.description}),
      state: record.state,
      ...(record.state === 'waiting' && missing.length > 0
        ? {missingServices: missing}
        : {}),
      ...(record.error === undefined ? {} : {error: record.error}),
      tools: [...record.tools],
    };
  }
}
