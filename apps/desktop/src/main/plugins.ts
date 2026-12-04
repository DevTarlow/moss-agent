/**
 * Plugins in the window's process.
 *
 * The runtime owns the folder, the child processes and the tool definitions; this
 * is the part only Electron can do: store a plugin's secret with `safeStorage`,
 * show a plugin's notification, open its folder, and turn `host/turn` into a
 * real turn through the agent.
 *
 * A plugin runs only while the app is open. The headless runner never imports
 * any of this, so a scheduled job cannot start or call one.
 */
import {Notification, shell} from 'electron';

import {PRODUCT_NAME} from '../shared/product.js';
import {secretStore as makeSecretStore} from './secrets.js';
import {secretFile} from '@marimo/runtime';
import {
  PluginHost,
  PluginStore,
  pluginToolDefinitions,
} from '@marimo/runtime';
import type {AppPaths} from '@marimo/runtime';
import type {
  PluginsSettings,
  PluginsState,
  PluginView,
  SettingsPatch,
  StoredSettings,
} from '@marimo/protocol';
import type {AnyToolDefinition} from '@marimo/agent';

export interface PluginServiceOptions {
  paths: AppPaths;
  /**
   * The one settings store, reached through the agent that owns it.
   *
   * A second `SettingsStore` over the same file would cache its own copy, so a
   * plugin switch written here would be invisible to the agent until restart.
   */
  settings: {
    load: () => Promise<StoredSettings>;
    patch: (patch: SettingsPatch) => Promise<StoredSettings>;
  };
  /** Runs one turn for a plugin, when the person allowed it. */
  runTurn: (plugin: string, text: string) => Promise<{ok: boolean; text: string}>;
  /** Told after a plugin changes, so the window's card can re-read. */
  onChanged?: () => void;
}

export class PluginService {
  private readonly store: PluginStore;
  private readonly host: PluginHost;

  constructor(private readonly options: PluginServiceOptions) {
    this.store = new PluginStore({root: options.paths.plugins});
    this.host = new PluginHost({
      store: this.store,
      settings: async () => (await options.settings.load()).plugins,
      readSecret: async (name, key) => await this.readSecret(name, key),
      nodePath: process.execPath,
      env: {ELECTRON_RUN_AS_NODE: '1'},
      notify: (plugin, title, body) => {
        if (!Notification.isSupported()) {
          return;
        }
        new Notification({
          title: title.length === 0 ? `${PRODUCT_NAME}: ${plugin}` : title,
          body,
        }).show();
      },
      runTurn: this.options.runTurn,
      log: (plugin, message) => {
        console.error(`[marimo plugin ${plugin}] ${message}`);
      },
    });
  }

  /** Starts every enabled plugin at launch, so a long-lived one can connect. */
  async startEnabled(): Promise<void> {
    await this.host.startEnabled();
  }

  async dispose(): Promise<void> {
    await this.host.stopAll();
  }

  /** The tool definitions the agent receives on each turn. */
  async toolDefinitions(): Promise<readonly AnyToolDefinition[]> {
    return await pluginToolDefinitions(this.host);
  }

  async list(): Promise<PluginsState> {
    const settings = (await this.options.settings.load()).plugins;
    let entries;
    try {
      entries = await this.store.list();
    } catch (error) {
      return {
        plugins: [],
        folder: this.options.paths.plugins,
        problem: `The plugins folder could not be read: ${describe(error)}`,
      };
    }
    const plugins: PluginView[] = [];
    for (const entry of entries) {
      if (entry.manifest === undefined) {
        plugins.push({
          name: entry.name,
          version: '?',
          tools: [],
          connectors: [],
          config: [],
          enabled: settings.enabled.includes(entry.name),
          trusted: settings.trusted.includes(entry.name),
          allowTurns: settings.allowTurns.includes(entry.name),
          running: false,
          ...(entry.problem === undefined ? {} : {problem: entry.problem}),
        });
        continue;
      }
      const manifest = entry.manifest;
      const config = [];
      for (const field of manifest.config) {
        const saved = field.secret
          ? await this.secretStore(entry.name, field.key).read()
          : ({state: 'absent'} as const);
        config.push({
          key: field.key,
          label: field.label,
          ...(field.description === undefined
            ? {}
            : {description: field.description}),
          secret: field.secret,
          required: field.required,
          ...(field.secret
            ? {set: saved.state === 'present'}
            : settings.config[entry.name]?.[field.key] === undefined
              ? field.default === undefined
                ? {}
                : {value: field.default}
              : {value: settings.config[entry.name]?.[field.key]}),
        });
      }
      plugins.push({
        name: entry.name,
        version: manifest.version,
        ...(manifest.description === undefined
          ? {}
          : {description: manifest.description}),
        ...(manifest.author === undefined ? {} : {author: manifest.author}),
        ...(manifest.homepage === undefined
          ? {}
          : {homepage: manifest.homepage}),
        tools: manifest.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          ...(tool.readOnly === undefined ? {} : {readOnly: tool.readOnly}),
        })),
        connectors: manifest.connectors,
        config,
        enabled: settings.enabled.includes(entry.name),
        trusted: settings.trusted.includes(entry.name),
        allowTurns: settings.allowTurns.includes(entry.name),
        running: this.host.running(entry.name),
        ...(entry.problem === undefined ? {} : {problem: entry.problem}),
      });
    }
    return {plugins, folder: this.options.paths.plugins};
  }

  async setEnabled(name: string, enabled: boolean): Promise<PluginsState> {
    await this.patchList('enabled', name, enabled);
    if (enabled) {
      await this.host.start(name);
    } else {
      await this.host.stop(name);
    }
    return await this.changed();
  }

  async setTrusted(name: string, trusted: boolean): Promise<PluginsState> {
    await this.patchList('trusted', name, trusted);
    return await this.changed();
  }

  async setAllowTurns(name: string, allowTurns: boolean): Promise<PluginsState> {
    await this.patchList('allowTurns', name, allowTurns);
    return await this.changed();
  }

  async setConfig(
    name: string,
    values: Record<string, string | number | boolean>,
  ): Promise<PluginsState> {
    await this.options.settings.patch({plugins: {config: {[name]: values}}});
    await this.restart(name);
    return await this.changed();
  }

  async setSecret(
    name: string,
    key: string,
    value: string | null,
  ): Promise<PluginsState> {
    const store = this.secretStore(name, key);
    if (value === null) {
      await store.clear();
    } else {
      /*
       * Never plaintext. A plugin secret is like a hosted provider's key: if
       * this machine cannot encrypt, the form says so rather than writing a
       * credential to disk in the clear.
       */
      await store.set(value, {allowPlaintext: false});
    }
    await this.restart(name);
    return await this.changed();
  }

  /**
   * Adds a connector a plugin offers.
   *
   * It writes an ordinary MCP server — the existing connector path, with the
   * existing secret and trust handling — and the person configures it in the
   * Connectors card. A connector is not a second kind of transport.
   */
  async addConnector(
    name: string,
    connectorId: string,
  ): Promise<PluginsState> {
    const entry = await this.store.read(name);
    const connector = entry?.manifest?.connectors.find(
      (candidate) => candidate.id === connectorId,
    );
    if (connector === undefined) {
      throw new Error(`The "${name}" plugin offers no connector "${connectorId}".`);
    }
    const id = `plugin-${name}-${connector.id}`;
    /*
     * The connector's own display name, made into the shape an MCP server name
     * has to be: lower case, digits and underscores, at most 32.
     */
    const displayName = `${name}_${connector.name}`
      .toLowerCase()
      .replace(/[^a-z0-9_]+/gu, '_')
      .replace(/^_+/u, '')
      .slice(0, 32);
    const settings = await this.options.settings.load();
    if (settings.mcpServers.some((server) => server.id === id)) {
      return await this.changed();
    }
    await this.options.settings.patch({
      mcpServers: [
        ...settings.mcpServers,
        {
          id,
          name: displayName,
          enabled: false,
          trusted: false,
          transport: connector.transport,
          ...(connector.command === undefined
            ? {}
            : {
                command: connector.command[0],
                args: connector.command.slice(1),
              }),
          ...(connector.url === undefined ? {} : {url: connector.url}),
          secretStorage: 'keychain',
        },
      ],
    });
    return await this.changed();
  }

  async openFolder(name: string): Promise<{opened: boolean}> {
    const entry = await this.store.read(name);
    const folder = entry?.folder ?? this.options.paths.plugins;
    return {opened: (await shell.openPath(folder)) === ''};
  }

  private async patchList(
    field: 'enabled' | 'trusted' | 'allowTurns',
    name: string,
    on: boolean,
  ): Promise<void> {
    const settings: PluginsSettings = (await this.options.settings.load())
      .plugins;
    const next = new Set(settings[field]);
    if (on) {
      next.add(name);
    } else {
      next.delete(name);
    }
    await this.options.settings.patch({plugins: {[field]: [...next]}});
  }

  /** A config or secret change is only read at start, so restart the child. */
  private async restart(name: string): Promise<void> {
    const settings = (await this.options.settings.load()).plugins;
    if (!settings.enabled.includes(name)) {
      return;
    }
    await this.host.stop(name);
    await this.host.start(name);
  }

  private async changed(): Promise<PluginsState> {
    this.options.onChanged?.();
    return await this.list();
  }

  private secretStore(name: string, key: string) {
    return makeSecretStore(
      secretFile(this.options.paths, `plugin:${name}:${key}`),
      `The "${key}" value for the "${name}" plugin`,
    );
  }

  private async readSecret(
    name: string,
    key: string,
  ): Promise<string | undefined> {
    const read = await this.secretStore(name, key).read();
    return read.state === 'present' ? read.value : undefined;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
