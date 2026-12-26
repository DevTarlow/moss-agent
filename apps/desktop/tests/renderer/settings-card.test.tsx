// @vitest-environment jsdom
/**
 * Component-level checks for the settings sheet's guarded interactions.
 *
 * The pure helpers in `settings.test.ts` cover validation copy. These render the real
 * component because the failures being prevented are stateful: a control that looks
 * like it already granted every bot, a JSON save that leaves the search field stale,
 * and a close that silently discards a typed endpoint, server address, or Discord
 * credential.
 */
import {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';

import type {
  BotProfile,
  PluginSummary,
  Settings,
  SetupReport,
} from '@moss/core';

import {SettingsCard} from '../../src/renderer/SettingsCard';
import type {Agent} from '../../src/renderer/useAgent';

(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT =
  true;

const SETTINGS: Settings = {
  version: 4,
  modelUrl: 'http://127.0.0.1:8080/v1',
  spaces: [],
};

const REPORT: SetupReport = {
  checks: [],
  readLimit: 32768,
  start: {label: 'Test server', command: 'llama-server', notes: []},
};

const bot = (id: string, enabledPlugins: string[]): BotProfile => ({
  id,
  name: id === 'moss' ? 'Moss' : id,
  role: '',
  avatar: {glyph: id.slice(0, 1).toUpperCase(), color: 'moss'},
  instructions: '',
  isMain: id === 'moss',
  permissionPreset: 'ask-writes',
  enabledPlugins,
});

const plugin = (overrides: Partial<PluginSummary> = {}): PluginSummary => ({
  name: 'plugin-web',
  key: 'plugin-web',
  origin: 'builtin',
  enabled: true,
  approved: true,
  modified: false,
  requiresApproval: false,
  state: 'active',
  tools: [],
  ...overrides,
});

function makeAgent(
  options: {
    plugins?: PluginSummary[];
    bots?: BotProfile[];
    settings?: () => Promise<Settings>;
    setupReport?: () => Promise<SetupReport>;
    reloadPlugins?: () => Promise<{
      plugins: PluginSummary[];
      pluginsDir: string;
    }>;
    onClose?: () => void;
  } = {},
): {
  agent: Agent;
  updateBot: ReturnType<typeof vi.fn>;
  setPluginEnabled: ReturnType<typeof vi.fn>;
  reloadPlugins: ReturnType<typeof vi.fn>;
  setupReport: ReturnType<typeof vi.fn>;
} {
  const plugins = options.plugins ?? [plugin()];
  const bots = options.bots ?? [bot('moss', ['plugin-team']), bot('ada', [])];
  const updateBot = vi.fn(
    async (botId: string, patch: {enabledPlugins?: string[]}) => {
      const found = bots.find((b) => b.id === botId);
      return {...(found ?? bot(botId, [])), ...patch};
    },
  );
  const setPluginEnabled = vi.fn(
    async (params: {
      name: string;
      key?: string;
      enabled: boolean;
      approve?: boolean;
      config?: Record<string, unknown>;
    }) => ({
      plugins: plugins.map((p) =>
        p.key === (params.key ?? p.name)
          ? {...p, enabled: params.enabled, config: params.config}
          : p,
      ),
      pluginsDir: '/tmp/plugins',
    }),
  );
  const reloadPlugins = vi.fn(
    options.reloadPlugins ??
      (async () => ({plugins, pluginsDir: '/tmp/plugins'})),
  );
  const setupReport = vi.fn(options.setupReport ?? (async () => REPORT));
  const agent = {
    info: {
      name: 'Moss Agent',
      version: '0.2.1-beta',
      coreVersion: '0.2.1-beta',
      modelUrl: SETTINGS.modelUrl,
      dataDir: '/tmp/moss-test',
      scripted: true,
    },
    model: {
      url: SETTINGS.modelUrl,
      ok: true,
      checkedAt: '2026-01-01T00:00:00Z',
    },
    bots,
    spaces: {spaces: []},
    settings: vi.fn(options.settings ?? (async () => SETTINGS)),
    memory: vi.fn(async () => ({text: '', path: '/tmp/moss-test/memory.md'})),
    setupReport,
    listPlugins: vi.fn(async () => ({plugins, pluginsDir: '/tmp/plugins'})),
    listChannels: vi.fn(async () => ({
      bindings: [],
      adapters: [],
      discordTokenSaved: false,
    })),
    saveSettings: vi.fn(async () => SETTINGS),
    updateBot,
    setPluginEnabled,
    saveMemory: vi.fn(async (text: string) => ({text})),
    saveChannels: vi.fn(async () => ({
      bindings: [],
      adapters: [],
      discordTokenSaved: false,
    })),
    reloadPlugins,
    addSpace: vi.fn(async () => undefined),
    removeSpace: vi.fn(async () => undefined),
    testModel: vi.fn(async () => ({
      url: SETTINGS.modelUrl,
      ok: true,
      checkedAt: '2026-01-01T00:00:00Z',
    })),
    setDefaultEndpoint: vi.fn(async () => ({
      settings: SETTINGS,
      status: {
        url: SETTINGS.modelUrl,
        ok: true,
        checkedAt: '2026-01-01T00:00:00Z',
      },
    })),
    removeEndpoint: vi.fn(async () => SETTINGS),
    testEndpoint: vi.fn(async () => ({
      url: SETTINGS.modelUrl,
      ok: true,
      checkedAt: '2026-01-01T00:00:00Z',
    })),
  } as unknown as Agent;
  return {agent, updateBot, setPluginEnabled, reloadPlugins, setupReport};
}

let roots: Root[] = [];
let containers: HTMLElement[] = [];

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderSettings(
  agent: Agent,
  onClose: () => void,
  initialSection:
    | 'appearance'
    | 'model'
    | 'turns'
    | 'memory'
    | 'spaces'
    | 'plugins' = 'appearance',
): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <SettingsCard
        agent={agent}
        initialSection={initialSection}
        onClose={onClose}
      />,
    );
  });
  await flush();
  await flush();
  return container;
}

async function typeInto(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter === undefined) {
    throw new Error('missing value setter');
  }
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event('input', {bubbles: true}));
  });
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    (element as HTMLElement).click();
  });
  await flush();
}

function buttonNamed(container: HTMLElement, name: string): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name ||
      candidate.textContent?.trim() === name,
  );
  if (button === undefined) {
    throw new Error(`no button named ${name}`);
  }
  return button as HTMLButtonElement;
}

beforeAll(() => {
  if (typeof HTMLDialogElement !== 'undefined') {
    if (typeof HTMLDialogElement.prototype.showModal !== 'function') {
      HTMLDialogElement.prototype.showModal = function showModal(
        this: HTMLDialogElement,
      ) {
        this.open = true;
      };
    }
    if (typeof HTMLDialogElement.prototype.close !== 'function') {
      HTMLDialogElement.prototype.close = function close(
        this: HTMLDialogElement,
      ) {
        this.open = false;
        this.dispatchEvent(new Event('close'));
      };
    }
  }
});

afterEach(() => {
  act(() => {
    for (const root of roots) {
      root.unmount();
    }
  });
  for (const container of containers) {
    container.remove();
  }
  roots = [];
  containers = [];
});

describe('SettingsCard grant confirmation', () => {
  it('asks before granting a plugin to all bots, then grants only the missing ones', async () => {
    const {agent, updateBot} = makeAgent();
    const onClose = vi.fn();
    const container = await renderSettings(agent, onClose, 'plugins');

    const allBots = buttonNamed(container, 'Enable for all bots: plugin-web');
    await click(allBots);
    expect(updateBot).not.toHaveBeenCalled();
    expect(
      container.querySelector(
        '[role="group"][aria-label="Confirm enabling plugin-web"]',
      ),
    ).not.toBeNull();
    expect(container.textContent).toContain('Enable plugin-web for all bots?');

    await click(buttonNamed(container, 'Cancel'));
    expect(updateBot).not.toHaveBeenCalled();
    expect(
      container.querySelector(
        '[role="group"][aria-label="Confirm enabling plugin-web"]',
      ),
    ).toBeNull();

    await click(buttonNamed(container, 'Enable for all bots: plugin-web'));
    await click(buttonNamed(container, 'Confirm enable'));
    expect(updateBot).toHaveBeenCalledTimes(2);
    const updated = updateBot.mock.calls.map((call) => call[0] as string);
    expect(updated.sort()).toEqual(['ada', 'moss']);
    for (const [, patch] of updateBot.mock.calls) {
      expect((patch as {enabledPlugins: string[]}).enabledPlugins).toContain(
        'plugin-web',
      );
    }
  });
});

describe('SettingsCard cross-field sync', () => {
  it('copies searchEndpoint saved through the JSON config into the search field', async () => {
    const {agent, setPluginEnabled} = makeAgent();
    const onClose = vi.fn();
    const container = await renderSettings(agent, onClose, 'plugins');
    const json = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="plugin-web JSON configuration"]',
    );
    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search endpoint for plugin-web"]',
    );
    expect(json).not.toBeNull();
    expect(search).not.toBeNull();

    await typeInto(
      json!,
      JSON.stringify({searchEndpoint: 'https://search.example/q={query}'}),
    );
    await click(buttonNamed(container, 'Save config'));

    expect(setPluginEnabled).toHaveBeenCalledWith({
      name: 'plugin-web',
      key: 'plugin-web',
      enabled: true,
      config: {searchEndpoint: 'https://search.example/q={query}'},
    });
    expect(search!.value).toBe('https://search.example/q={query}');

    await click(buttonNamed(container, 'Close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('loads saved config and search endpoint for newly discovered plugins on reload while preserving dirty drafts', async () => {
    const mcp = plugin({name: 'plugin-mcp', key: 'plugin-mcp'});
    const webConfig = {
      searchEndpoint: 'https://saved.example/search?q={query}',
      timeoutMs: 5000,
    };
    const web = plugin({name: 'plugin-web', key: 'plugin-web'});
    let settingsReads = 0;
    const {agent, setPluginEnabled, reloadPlugins} = makeAgent({
      plugins: [mcp],
      settings: async () => {
        settingsReads += 1;
        return settingsReads === 1
          ? SETTINGS
          : {
              ...SETTINGS,
              plugins: {
                'plugin-web': {enabled: true, config: webConfig},
              },
            };
      },
      reloadPlugins: async () => ({
        plugins: [mcp, web],
        pluginsDir: '/tmp/plugins',
      }),
    });
    const onClose = vi.fn();
    const container = await renderSettings(agent, onClose, 'plugins');

    const mcpJson = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="plugin-mcp JSON configuration"]',
    );
    expect(mcpJson).not.toBeNull();
    const dirtyDraft = '{"servers":{"local":{"command":"demo"}}}';
    await typeInto(mcpJson!, dirtyDraft);

    await click(buttonNamed(container, 'Reload plugins'));
    expect(reloadPlugins).toHaveBeenCalledTimes(1);
    expect(settingsReads).toBe(2);

    const webJson = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="plugin-web JSON configuration"]',
    );
    const webSearch = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search endpoint for plugin-web"]',
    );
    expect(webJson).not.toBeNull();
    expect(webSearch).not.toBeNull();
    expect(webJson!.value).toBe(JSON.stringify(webConfig, null, 2));
    expect(webSearch!.value).toBe(webConfig.searchEndpoint);
    expect(mcpJson!.value).toBe(dirtyDraft);

    const webSaveConfig = webJson!
      .closest('.plugin-subpanel')!
      .querySelector<HTMLButtonElement>('button');
    expect(webSaveConfig).not.toBeNull();
    await click(webSaveConfig!);
    expect(setPluginEnabled).toHaveBeenCalledWith({
      name: 'plugin-web',
      key: 'plugin-web',
      enabled: true,
      config: webConfig,
    });
  });

  it('does not treat a reloaded plugin with saved config as dirty on close', async () => {
    const mcp = plugin({name: 'plugin-mcp', key: 'plugin-mcp'});
    const webConfig = {
      searchEndpoint: 'https://saved.example/search?q={query}',
    };
    const web = plugin({name: 'plugin-web', key: 'plugin-web'});
    const {agent} = makeAgent({
      plugins: [mcp],
      settings: async () => ({
        ...SETTINGS,
        plugins: {
          'plugin-web': {enabled: true, config: webConfig},
        },
      }),
      reloadPlugins: async () => ({
        plugins: [mcp, web],
        pluginsDir: '/tmp/plugins',
      }),
    });
    const onClose = vi.fn();
    const container = await renderSettings(agent, onClose, 'plugins');

    await click(buttonNamed(container, 'Reload plugins'));
    await click(buttonNamed(container, 'Close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('SettingsCard close guard', () => {
  it.each([
    {
      label: 'search endpoint',
      section: 'plugins' as const,
      find: (container: HTMLElement) =>
        container.querySelector<HTMLInputElement>(
          'input[aria-label="Search endpoint for plugin-web"]',
        ),
      value: 'https://search.example/q={query}',
    },
    {
      label: 'server address',
      section: 'model' as const,
      find: (container: HTMLElement) =>
        container.querySelector<HTMLInputElement>(
          'input[placeholder="http://127.0.0.1:8080/v1"]',
        ),
      value: 'http://127.0.0.1:9090/v1',
    },
  ])(
    'warns before closing with an unsaved $label edit',
    async ({section, find, value}) => {
      const {agent} = makeAgent();
      const onClose = vi.fn();
      const container = await renderSettings(agent, onClose, section);
      const field = find(container);
      expect(field).not.toBeNull();
      await typeInto(field!, value);
      await click(buttonNamed(container, 'Close'));
      expect(onClose).not.toHaveBeenCalled();
      expect(container.textContent).toContain('You have unsaved changes');
      expect(container.textContent).toContain(`unsaved changes in`);
      await click(buttonNamed(container, 'Discard & close'));
      expect(onClose).toHaveBeenCalledTimes(1);
    },
  );

  it('warns before closing with an unsaved Discord token', async () => {
    const {agent} = makeAgent({
      plugins: [
        plugin(),
        plugin({
          name: 'plugin-discord',
          key: 'plugin-discord',
          description: 'Discord bridge',
        }),
      ],
    });
    const onClose = vi.fn();
    const container = await renderSettings(agent, onClose, 'plugins');
    const token = container.querySelector<HTMLInputElement>(
      'input[placeholder="Paste Discord bot token"]',
    );
    expect(token).not.toBeNull();
    await typeInto(token!, 'discord-secret-token');
    await click(buttonNamed(container, 'Close'));
    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Discord settings');
  });

  it('warns before closing with an uncommitted additional endpoint draft or invalid budget', async () => {
    const {agent} = makeAgent();
    const onClose = vi.fn();
    const container = await renderSettings(agent, onClose, 'model');
    const epName = container.querySelector<HTMLInputElement>(
      'input[placeholder="Fast helper"]',
    );
    expect(epName).not.toBeNull();
    await typeInto(epName!, 'Secondary');
    await click(buttonNamed(container, 'Close'));
    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).toContain('additional endpoint');

    await click(buttonNamed(container, 'Keep editing'));
    await typeInto(epName!, '');

    // Switch to Budgets and type an out-of-range value
    await click(container.querySelector('#settings-tab-turns')!);
    const maxSteps =
      container.querySelector<HTMLInputElement>('#budget-max-steps');
    expect(maxSteps).not.toBeNull();
    await typeInto(maxSteps!, '999');
    await click(buttonNamed(container, 'Close'));
    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).toContain('turn budgets');
  });

  it('does not falsely flag Discord target bot selection alone as dirty', async () => {
    const {agent} = makeAgent({
      plugins: [
        plugin({
          name: 'plugin-discord',
          key: 'plugin-discord',
          description: 'Discord bridge',
        }),
      ],
    });
    const onClose = vi.fn();
    const container = await renderSettings(agent, onClose, 'plugins');
    const select = container.querySelector<HTMLSelectElement>('select');
    if (select !== null) {
      await act(async () => {
        select.value = 'ada';
        select.dispatchEvent(new Event('change', {bubbles: true}));
      });
    }
    await click(buttonNamed(container, 'Close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('SettingsCard experimental plugins, version, and endpoint switching', () => {
  it('displays app version alongside coreVersion and links tabs via aria-controls', async () => {
    const {agent} = makeAgent();
    const container = await renderSettings(agent, vi.fn(), 'appearance');
    expect(container.textContent).toContain('v0.2.1-beta');
    expect(container.textContent).toContain('core 0.2.1-beta');
    const tab = container.querySelector('#settings-tab-plugins');
    expect(tab?.getAttribute('aria-controls')).toBe('settings-panel-plugins');
    expect(container.querySelector('#settings-panel-plugins')).not.toBeNull();
  });

  it('marks experimental plugins and hides bot-grant buttons for non-tool plugins', async () => {
    const {agent} = makeAgent({
      plugins: [
        plugin({name: 'plugin-web', key: 'plugin-web'}),
        plugin({
          name: 'plugin-discord',
          key: 'plugin-discord',
          description: 'Discord bridge',
        }),
        plugin({
          name: 'plugin-schedules',
          key: 'plugin-schedules',
          description: 'Scheduled tasks',
        }),
        plugin({
          name: 'plugin-mcp',
          key: 'plugin-mcp',
          description: 'MCP servers',
        }),
      ],
    });
    const container = await renderSettings(agent, vi.fn(), 'plugins');
    const cards = [...container.querySelectorAll('.plugin-card')];
    const cardFor = (name: string) =>
      cards.find(
        (c) => c.querySelector('.plugin-card-name')?.textContent === name,
      )!;

    const web = cardFor('plugin-web');
    expect(web.textContent).not.toContain('Experimental');
    expect(web.textContent).toContain('Enabled for 0 bots');

    const discord = cardFor('plugin-discord');
    expect(discord.textContent).toContain('Experimental');
    expect(discord.textContent).not.toContain('Enabled for 0 bots');
    expect(discord.textContent).not.toContain('Enable for Moss');
    expect(discord.textContent).not.toContain('Enable for all bots');

    const schedules = cardFor('plugin-schedules');
    expect(schedules.textContent).toContain('Experimental');
    expect(schedules.textContent).not.toContain('Enabled for 0 bots');
    expect(schedules.textContent).toContain('"tasks"');

    const mcp = cardFor('plugin-mcp');
    expect(mcp.textContent).toContain('Experimental');
    expect(mcp.textContent).toContain('Enabled for 0 bots');
    expect(mcp.textContent).toContain('"servers"');
  });

  it('refreshes setup report when clicking Use on an additional endpoint', async () => {
    const docWithTwo: Settings = {
      ...SETTINGS,
      endpoints: [
        {id: 'ep1', name: 'Primary', url: 'http://127.0.0.1:8080/v1'},
        {id: 'ep2', name: 'Fast', url: 'http://127.0.0.1:8081/v1'},
      ],
      defaultEndpointId: 'ep1',
    };
    const {agent, setupReport} = makeAgent({
      settings: async () => docWithTwo,
    });
    const container = await renderSettings(agent, vi.fn(), 'model');
    expect(setupReport).toHaveBeenCalledTimes(1);
    await click(buttonNamed(container, 'Make Fast default'));
    expect(setupReport).toHaveBeenCalledTimes(2);
  });
});
