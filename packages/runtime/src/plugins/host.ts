/**
 * The enabled plugins, as the four things the rest of the app consumes:
 * connector presets, skill folders, hook commands and a memory command.
 *
 * The store knows what is on disk; this knows what the person switched on. Every
 * method reads the settings at call time, so enabling or disabling a plugin
 * takes effect on the next card refresh or turn without rebuilding an object.
 */
import {join} from 'node:path';

import {
  mcpServerSchema,
  type McpServer,
  type PluginCommand,
  type PluginHook,
  type PluginInfo,
  type PluginManifest,
  type PluginSettings,
} from '@marimo/protocol';

import type {PluginRecord} from './store.js';
import {PluginStore} from './store.js';

export interface PluginRuntimeSettings {
  plugins: PluginSettings;
  memoryProvider: string;
  mcpServers: McpServer[];
}

export interface EnabledPlugin {
  record: PluginRecord;
  manifest: PluginManifest;
}

export interface PluginSkillRoot {
  root: string;
  plugin: string;
}

export interface PluginHookCommand {
  plugin: string;
  path: string;
  hook: PluginHook;
}

export interface PluginMemoryCommand {
  plugin: string;
  path: string;
  command: PluginCommand;
}

export class PluginHost {
  constructor(
    private readonly options: {
      store: PluginStore;
      readSettings: () => Promise<PluginRuntimeSettings>;
    },
  ) {}

  /** The plugins that are switched on and completely readable. */
  async enabled(): Promise<EnabledPlugin[]> {
    const settings = await this.options.readSettings();
    const wanted = new Set(settings.plugins.enabled);
    return (await this.options.store.list())
      .filter(
        (record): record is PluginRecord & {manifest: PluginManifest} =>
          record.manifest !== undefined &&
          record.problems.length === 0 &&
          wanted.has(record.id),
      )
      .map((record) => ({record, manifest: record.manifest}));
  }

  /** Everything the Plugins card draws. */
  async list(): Promise<PluginInfo[]> {
    const settings = await this.options.readSettings();
    const records = await this.options.store.list();
    const out: PluginInfo[] = [];
    for (const record of records) {
      const manifest = record.manifest;
      const skills =
        manifest === undefined ? [] : await this.options.store.skillsOf(record);
      out.push({
        id: record.id,
        title: manifest?.title ?? record.id,
        version: manifest?.version ?? '',
        ...(manifest?.author === undefined ? {} : {author: manifest.author}),
        description: manifest?.description ?? '',
        path: record.path,
        enabled:
          manifest !== undefined &&
          record.problems.length === 0 &&
          settings.plugins.enabled.includes(record.id),
        problems: record.problems,
        contributions: {
          connectors: (manifest?.contributes.mcpServers ?? []).map((server) => ({
            id: `mcp:${server.name}`,
            name: server.name,
            transport: server.transport,
          })),
          skills,
          hooks: (manifest?.contributes.hooks ?? []).map((hook) => ({
            event: hook.event,
            command: [hook.command, ...hook.args].join(' '),
          })),
          ...(manifest?.contributes.memory === undefined
            ? {}
            : {
                memory: [
                  manifest.contributes.memory.command,
                  ...manifest.contributes.memory.args,
                ].join(' '),
              }),
        },
      });
    }
    return out;
  }

  /**
   * A preset copied into the connectors document.
   *
   * The app decides the four fields the manifest may not: the id comes from the
   * name, the plugin's switch covers `enabled`, and trust and secret storage
   * belong to the person in the Connectors card. A connector already in the
   * list is refused rather than duplicated.
   */
  async connector(
    pluginId: string,
    name: string,
  ): Promise<{server: McpServer} | {problem: string}> {
    const settings = await this.options.readSettings();
    const enabled = await this.enabled();
    const found = enabled.find((entry) => entry.record.id === pluginId);
    if (found === undefined) {
      return {problem: `There is no enabled plugin called "${pluginId}".`};
    }
    const preset = found.manifest.contributes.mcpServers.find(
      (server) => server.name === name,
    );
    if (preset === undefined) {
      return {problem: `"${pluginId}" does not offer a connector called "${name}".`};
    }
    const id = `mcp:${name}`;
    if (settings.mcpServers.some((server) => server.id === id)) {
      return {problem: `"${name}" is already in your connector list.`};
    }
    return {
      server: mcpServerSchema.parse({
        ...preset,
        id,
        enabled: true,
        trusted: false,
        secretStorage: 'keychain',
      }),
    };
  }

  /** The read-only skill folders of the enabled plugins. */
  async skillRoots(): Promise<PluginSkillRoot[]> {
    return (await this.enabled())
      .filter((entry) => entry.manifest.contributes.skills === true)
      .map((entry) => ({
        root: join(entry.record.path, 'skills'),
        plugin: entry.record.id,
      }));
  }

  /** The hook commands, in plugin order, for the runtime to run. */
  async hookCommands(): Promise<PluginHookCommand[]> {
    const out: PluginHookCommand[] = [];
    for (const entry of await this.enabled()) {
      for (const hook of entry.manifest.contributes.hooks) {
        out.push({plugin: entry.record.id, path: entry.record.path, hook});
      }
    }
    return out;
  }

  /** The one memory command, when the person chose a provider that is on. */
  async memoryProvider(): Promise<PluginMemoryCommand | undefined> {
    const settings = await this.options.readSettings();
    if (settings.memoryProvider.length === 0) {
      return undefined;
    }
    const found = (await this.enabled()).find(
      (entry) =>
        entry.record.id === settings.memoryProvider &&
        entry.manifest.contributes.memory !== undefined,
    );
    if (found === undefined) {
      return undefined;
    }
    return {
      plugin: found.record.id,
      path: found.record.path,
      command: found.manifest.contributes.memory!,
    };
  }
}
