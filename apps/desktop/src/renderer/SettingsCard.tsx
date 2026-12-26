import {type KeyboardEvent, useEffect, useRef, useState} from 'react';

import type {
  AdoptionReport,
  BotProfile,
  ChannelAdapterInfo,
  ChannelBinding,
  ModelStatus,
  PluginSummary,
  Settings,
  SetupReport,
} from '@moss/core';

import {AdoptionNotice} from './AdoptionNotice';
import {CopyButton} from './CopyButton';
import type {Agent} from './useAgent';

/**
 * The one settings screen, organized as a two-column category sheet.
 *
 * One screen, and nothing behind a mode switch: how the window is lit, which server
 * answers, what a turn may spend, what it remembers, which folders it may touch, and
 * which plugins are mounted. Keeping every panel mounted inside the dialog preserves
 * half-typed drafts while switching sections and keeps feedback pinned in view.
 */
export type SettingsSection =
  'appearance' | 'model' | 'turns' | 'memory' | 'spaces' | 'plugins';

const SETTINGS_SECTIONS: ReadonlyArray<{
  id: SettingsSection;
  label: string;
}> = [
  {id: 'appearance', label: 'Appearance'},
  {id: 'model', label: 'Models'},
  {id: 'turns', label: 'Budgets'},
  {id: 'memory', label: 'Memory'},
  {id: 'spaces', label: 'Spaces'},
  {id: 'plugins', label: 'Plugins'},
];

/** How many bots have a plugin in their own `enabledPlugins` allowlist. */
export function botsUsingPlugin(
  bots: readonly BotProfile[],
  pluginName: string,
): number {
  return bots.filter((bot) => bot.enabledPlugins.includes(pluginName)).length;
}

/** The warning a row shows when a previously approved entry file changed on disk. */
export function pluginModifiedNotice(
  plugin: Pick<PluginSummary, 'modified'>,
): string | undefined {
  return plugin.modified
    ? 'Plugin modified — re-approve to run the edited entry file.'
    : undefined;
}

/** The row's primary action, with re-approval named explicitly after an edit. */
export function pluginActionLabel(
  plugin: Pick<
    PluginSummary,
    'enabled' | 'approved' | 'requiresApproval' | 'modified'
  >,
): 'Disable' | 'Re-approve & enable' | 'Approve & enable' | 'Enable' {
  const enabling = plugin.requiresApproval && !plugin.approved;
  if (plugin.enabled && !enabling) {
    return 'Disable';
  }
  if (plugin.modified) {
    return 'Re-approve & enable';
  }
  return enabling ? 'Approve & enable' : 'Enable';
}

/**
 * Why a search endpoint cannot be saved, or nothing when it can.
 *
 * The backend refuses a template without `{query}` at the moment a search runs, which
 * reaches the model as a failed tool call several steps into a turn. The same sentence in
 * the field, before Save, is the difference between a setting that cannot be entered and a
 * search that cannot work.
 *
 * Empty is allowed and means the bundled public page, so this validates only what was typed.
 */
export function searchEndpointError(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === '') {
    return undefined;
  }
  if (!trimmed.includes('{query}')) {
    return 'The address needs {query} where the words go — for example https://search.example/search?q={query}&format=json.';
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed.replace('{query}', 'test'));
  } catch {
    return 'That is not an address this app can open. Use an http or https one.';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `Only http and https addresses can be fetched; ${parsed.protocol} is not one of them.`;
  }
  return undefined;
}

/** Fill only keys that have no entry yet, keeping any existing draft intact. */
function fillMissing(
  prev: Record<string, string>,
  defaults: Record<string, string>,
): Record<string, string> {
  let changed = false;
  const next = {...prev};
  for (const [key, value] of Object.entries(defaults)) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) {
      next[key] = value;
      changed = true;
    }
  }
  return changed ? next : prev;
}

/** The three ways the window can be lit. */
const THEMES = [
  {value: 'system', label: 'System'},
  {value: 'light', label: 'Light'},
  {value: 'dark', label: 'Dark'},
] as const;

const EXPERIMENTAL_PLUGINS = new Set([
  'plugin-discord',
  'plugin-schedules',
  'plugin-mcp',
]);

const NON_TOOL_PLUGINS = new Set(['plugin-discord', 'plugin-schedules']);

const PLUGIN_SCHEMA_HINTS: Readonly<Record<string, string>> = {
  'plugin-mcp':
    '{"servers": {"local": {"command": "npx", "args": ["-y", "your-mcp-server"]}}}',
  'plugin-schedules':
    '{"tasks": [{"id": "daily", "cron": "0 9 * * *", "prompt": "Summarize today", "botId": "moss"}]}',
};

export function SettingsCard({
  agent,
  initialSection = 'appearance',
  adoption,
  onDismissAdoption,
  onClose,
}: {
  agent: Agent;
  initialSection?: SettingsSection;
  adoption?: AdoptionReport;
  onDismissAdoption?: () => void;
  onClose: () => void;
}) {
  const [activeSection, setActiveSection] =
    useState<SettingsSection>(initialSection);
  const [url, setUrl] = useState(agent.info?.modelUrl ?? '');
  const [status, setStatus] = useState<ModelStatus | undefined>(agent.model);
  const [report, setReport] = useState<SetupReport>();
  const [document, setDocument] = useState<Settings>();
  const [memory, setMemory] = useState<{text: string; path: string}>();
  const [pluginList, setPluginList] = useState<{
    plugins: PluginSummary[];
    pluginsDir: string;
  }>();
  const [channelsState, setChannelsState] = useState<{
    bindings: ChannelBinding[];
    adapters: ChannelAdapterInfo[];
    discordTokenSaved: boolean;
  }>();
  const [discordToken, setDiscordToken] = useState('');
  const [discordTokenVisible, setDiscordTokenVisible] = useState(false);
  const [discordSenderIds, setDiscordSenderIds] = useState('');
  const [discordChannelIds, setDiscordChannelIds] = useState('');
  const [discordTargetBot, setDiscordTargetBot] = useState('moss');
  const [pluginConfigDrafts, setPluginConfigDrafts] = useState<
    Record<string, string>
  >({});
  const [savedPluginConfigs, setSavedPluginConfigs] = useState<
    Record<string, string>
  >({});
  const [searchEndpoints, setSearchEndpoints] = useState<
    Record<string, string>
  >({});
  const [savedSearchEndpoints, setSavedSearchEndpoints] = useState<
    Record<string, string>
  >({});
  const [searchEndpointTouched, setSearchEndpointTouched] = useState<
    Record<string, boolean>
  >({});
  const [grantConfirm, setGrantConfirm] = useState<{
    key: string;
    target: 'main' | 'all';
  }>();
  const [draft, setDraft] = useState('');
  const [epName, setEpName] = useState('');
  const [epUrl, setEpUrl] = useState('');
  const [epModel, setEpModel] = useState('');
  const [epAuth, setEpAuth] = useState('');
  const [epAuthVisible, setEpAuthVisible] = useState(false);
  const [epSlots, setEpSlots] = useState('1');
  const [epStatus, setEpStatus] = useState<Record<string, string>>({});
  const [testingEndpointId, setTestingEndpointId] = useState<string>();
  const [testingPrimary, setTestingPrimary] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingMemory, setSavingMemory] = useState(false);
  const [savingPluginKey, setSavingPluginKey] = useState<string>();
  const [reloadingPlugins, setReloadingPlugins] = useState(false);
  const [savingDiscord, setSavingDiscord] = useState(false);
  const [invalidBudgets, setInvalidBudgets] = useState<Record<string, boolean>>(
    {},
  );
  const [problem, setProblem] = useState<string>();
  const [saved, setSaved] = useState<string>();
  const [discardConfirm, setDiscardConfirm] = useState(false);

  const memoryDirty = memory !== undefined && draft !== memory.text;
  const pluginConfigDirty = Object.keys(pluginConfigDrafts).some(
    (key) =>
      (pluginConfigDrafts[key] ?? '{}') !== (savedPluginConfigs[key] ?? '{}'),
  );
  const urlChanged =
    document !== undefined && url.trim() !== document.modelUrl.trim();
  const epDraftDirty =
    epName.trim().length > 0 ||
    epUrl.trim().length > 0 ||
    epModel.trim().length > 0 ||
    epAuth.trim().length > 0 ||
    epSlots.trim() !== '1';
  const budgetInvalidDirty = Object.values(invalidBudgets).some(Boolean);
  const searchEndpointDirty = Object.keys(searchEndpoints).some(
    (key) => (searchEndpoints[key] ?? '') !== (savedSearchEndpoints[key] ?? ''),
  );
  const discordDirty =
    discordToken.trim().length > 0 ||
    discordSenderIds.trim().length > 0 ||
    discordChannelIds.trim().length > 0;
  const pluginsDirty = pluginConfigDirty || searchEndpointDirty || discordDirty;
  const hasDirtyDraft =
    memoryDirty ||
    pluginConfigDirty ||
    urlChanged ||
    epDraftDirty ||
    budgetInvalidDirty ||
    searchEndpointDirty ||
    discordDirty;
  const dirtySourceLabels = [
    memoryDirty ? 'Memory' : undefined,
    pluginConfigDirty ? 'plugin JSON' : undefined,
    urlChanged ? 'server address' : undefined,
    epDraftDirty ? 'additional endpoint' : undefined,
    budgetInvalidDirty ? 'turn budgets' : undefined,
    searchEndpointDirty ? 'search endpoint' : undefined,
    discordDirty ? 'Discord settings' : undefined,
  ].filter((label): label is string => label !== undefined);

  const sheet = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<
    Partial<Record<SettingsSection, HTMLButtonElement | null>>
  >({});
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const close = useRef(onClose);
  const dirtyRef = useRef(hasDirtyDraft);

  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    dirtyRef.current = hasDirtyDraft;
  }, [hasDirtyDraft]);

  useEffect(() => {
    setActiveSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    if (bodyRef.current !== null) {
      bodyRef.current.scrollTop = 0;
    }
  }, [activeSection]);

  useEffect(() => {
    if (saved === undefined) {
      return;
    }
    const timer = window.setTimeout(() => {
      setSaved(undefined);
    }, 4000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [saved]);

  useEffect(() => {
    if (discardConfirm) {
      keepEditingRef.current?.focus();
    }
  }, [discardConfirm]);

  useEffect(() => {
    const node = sheet.current;
    if (node === null) {
      return;
    }
    node.showModal();
    const closed = (): void => {
      close.current();
    };
    const cancelled = (event: Event): void => {
      if (dirtyRef.current) {
        event.preventDefault();
        setDiscardConfirm(true);
      }
    };
    node.addEventListener('close', closed);
    node.addEventListener('cancel', cancelled);
    const hasNativeClosedBy = 'closedBy' in HTMLDialogElement.prototype;
    let pressedOutside = false;
    const isOutside = (e: PointerEvent): boolean => {
      const r = node.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };
    const onPointerDown = (e: PointerEvent): void => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent): void => {
      if (pressedOutside && isOutside(e)) {
        if (dirtyRef.current) {
          setDiscardConfirm(true);
        } else {
          close.current();
        }
      }
      pressedOutside = false;
    };
    if (!hasNativeClosedBy) {
      node.addEventListener('pointerdown', onPointerDown);
      node.addEventListener('pointerup', onPointerUp);
    }
    return () => {
      node.removeEventListener('close', closed);
      node.removeEventListener('cancel', cancelled);
      if (!hasNativeClosedBy) {
        node.removeEventListener('pointerdown', onPointerDown);
        node.removeEventListener('pointerup', onPointerUp);
      }
    };
  }, []);

  const requestClose = (): void => {
    if (hasDirtyDraft) {
      setDiscardConfirm(true);
      return;
    }
    onClose();
  };

  /*
   * One read on open, rather than a form that saves what it half-loaded. The document
   * is the source of every field here, so a failed read leaves the fields empty and
   * the Save buttons unable to write a stale value over a good one.
   */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [loaded, stored, diagnosis, pluginsRes, channelsRes] =
          await Promise.all([
            agent.settings(),
            agent.memory(),
            agent.setupReport(),
            agent.listPlugins(),
            agent.listChannels(),
          ]);
        if (cancelled) {
          return;
        }
        setDocument(loaded);
        if (loaded.modelUrl.length > 0) {
          setUrl(loaded.modelUrl);
        }
        setMemory(stored);
        setDraft(stored.text);
        setReport(diagnosis);
        setPluginList(pluginsRes);
        setChannelsState(channelsRes);
        const drafts: Record<string, string> = {};
        for (const plug of pluginsRes.plugins) {
          const existing = loaded.plugins?.[plug.key]?.config;
          drafts[plug.key] =
            existing === undefined ? '{}' : JSON.stringify(existing, null, 2);
        }
        setPluginConfigDrafts(drafts);
        setSavedPluginConfigs(drafts);
        const endpoints: Record<string, string> = {};
        for (const plug of pluginsRes.plugins) {
          const configured = loaded.plugins?.[plug.key]?.config?.searchEndpoint;
          endpoints[plug.key] =
            typeof configured === 'string' ? configured : '';
        }
        setSearchEndpoints(endpoints);
        setSavedSearchEndpoints(endpoints);
      } catch (error) {
        if (!cancelled) {
          setProblem((error as Error).message);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    agent.settings,
    agent.memory,
    agent.setupReport,
    agent.listPlugins,
    agent.listChannels,
  ]);

  const test = async (): Promise<void> => {
    setTestingPrimary(true);
    setProblem(undefined);
    setSaved(undefined);
    try {
      const next = await agent.testModel(url);
      setStatus(next);
      setReport(await agent.setupReport());
      setDocument(await agent.settings());
      if (next.ok) {
        setSaved('Server connected.');
      }
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setTestingPrimary(false);
    }
  };

  const save = async (
    patch: Parameters<Agent['saveSettings']>[0],
    feedback = 'Saved.',
  ): Promise<void> => {
    setSavingSettings(true);
    setProblem(undefined);
    setSaved(undefined);
    try {
      setDocument(await agent.saveSettings(patch));
      setSaved(feedback);
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setSavingSettings(false);
    }
  };

  const budgets = document?.budgets ?? {};
  const theme = document?.theme ?? 'system';
  const modes = report?.profile?.modes ?? {};
  const mode = document?.samplingMode ?? report?.profile?.defaultMode ?? '';
  const mainBot =
    agent.bots.find((bot) => bot.id === 'moss') ??
    agent.bots.find((bot) => bot.isMain);

  const modelHasIssue =
    status?.ok === false ||
    (report?.checks.some((c) => c.state !== 'ok') ?? false);
  const enabledPluginCount =
    pluginList?.plugins.filter((p) => p.enabled).length ?? 0;

  const grantPlugin = async (
    pluginName: string,
    target: 'main' | 'all',
  ): Promise<void> => {
    setSavingPluginKey(pluginName);
    setProblem(undefined);
    setSaved(undefined);
    try {
      const targets =
        target === 'main'
          ? mainBot === undefined
            ? []
            : [mainBot]
          : agent.bots;
      for (const bot of targets) {
        if (bot.enabledPlugins.includes(pluginName)) {
          continue;
        }
        await agent.updateBot(bot.id, {
          enabledPlugins: [...bot.enabledPlugins, pluginName],
        });
      }
      const label = target === 'main' ? (mainBot?.name ?? 'Moss') : 'all bots';
      setSaved(`Enabled ${pluginName} for ${label}.`);
      setGrantConfirm(undefined);
    } catch (error) {
      setProblem(String((error as Error).message));
    } finally {
      setSavingPluginKey(undefined);
    }
  };

  const saveSearchEndpoint = async (plugin: PluginSummary): Promise<void> => {
    setSearchEndpointTouched((prev) => ({...prev, [plugin.key]: true}));
    const typed = searchEndpoints[plugin.key] ?? '';
    const invalid = searchEndpointError(typed);
    if (invalid !== undefined) {
      setProblem(invalid);
      return;
    }
    const rawDraft = pluginConfigDrafts[plugin.key] ?? '{}';
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawDraft) as Record<string, unknown>;
    } catch {
      setProblem(
        `The ${plugin.name} JSON below is not valid JSON, so the endpoint was not saved.`,
      );
      return;
    }
    setSavingPluginKey(plugin.key);
    setProblem(undefined);
    setSaved(undefined);
    try {
      const next: Record<string, unknown> = {...parsed};
      if (typed.trim() === '') {
        delete next.searchEndpoint;
      } else {
        next.searchEndpoint = typed.trim();
      }
      setPluginList(
        await agent.setPluginEnabled({
          name: plugin.name,
          key: plugin.key,
          enabled: plugin.enabled,
          config: next,
        }),
      );
      const formatted = JSON.stringify(next, null, 2);
      setPluginConfigDrafts((prev) => ({...prev, [plugin.key]: formatted}));
      setSavedPluginConfigs((prev) => ({...prev, [plugin.key]: formatted}));
      const storedEndpoint =
        typeof next.searchEndpoint === 'string' ? next.searchEndpoint : '';
      setSearchEndpoints((prev) => ({
        ...prev,
        [plugin.key]: storedEndpoint,
      }));
      setSavedSearchEndpoints((prev) => ({
        ...prev,
        [plugin.key]: storedEndpoint,
      }));
      setSaved(
        typed.trim() === ''
          ? `Search endpoint cleared for ${plugin.name}.`
          : `Search endpoint saved for ${plugin.name}.`,
      );
    } catch (error) {
      setProblem(String((error as Error).message));
    } finally {
      setSavingPluginKey(undefined);
    }
  };

  const onTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    let nextIndex: number | undefined;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      nextIndex = (index + 1) % SETTINGS_SECTIONS.length;
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      nextIndex =
        (index - 1 + SETTINGS_SECTIONS.length) % SETTINGS_SECTIONS.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = SETTINGS_SECTIONS.length - 1;
    }
    if (nextIndex === undefined) {
      return;
    }
    event.preventDefault();
    const nextSection = SETTINGS_SECTIONS[nextIndex]!.id;
    setActiveSection(nextSection);
    tabRefs.current[nextSection]?.focus();
  };

  const discordBindings = (channelsState?.bindings ?? []).filter(
    (b) => b.channelType === 'discord',
  );
  const discordEnabled =
    pluginList?.plugins.some((p) => p.name === 'plugin-discord' && p.enabled) ??
    false;

  return (
    <dialog
      className="sheet-dialog settings-dialog"
      ref={sheet}
      aria-labelledby="settings-title"
      {...({closedby: hasDirtyDraft ? 'none' : 'any'} as Record<
        string,
        string
      >)}
    >
      <div className="settings-shell">
        <header className="settings-head">
          <h2 id="settings-title">Settings</h2>
          <div className="settings-head-actions">
            {saved === undefined ? null : (
              <span className="settings-saved-pill" role="status">
                {saved}
              </span>
            )}
            <button
              type="button"
              className="button-quiet"
              onClick={requestClose}
            >
              Close
            </button>
          </div>
        </header>
        {adoption !== undefined && onDismissAdoption !== undefined ? (
          <AdoptionNotice report={adoption} onDismiss={onDismissAdoption} />
        ) : null}

        {discardConfirm ? (
          <div
            className="settings-banner settings-banner-warn"
            role="alert"
            id="settings-discard-msg"
          >
            <span>
              You have unsaved changes
              {dirtySourceLabels.length === 0
                ? ''
                : ` in ${dirtySourceLabels.join(', ')}`}
              .
            </span>
            <div className="settings-banner-actions">
              <button
                type="button"
                className="button-quiet"
                onClick={() => {
                  setDiscardConfirm(false);
                  onClose();
                }}
              >
                Discard &amp; close
              </button>
              <button
                type="button"
                className="button-primary"
                ref={keepEditingRef}
                aria-describedby="settings-discard-msg"
                onClick={() => {
                  setDiscardConfirm(false);
                }}
              >
                Keep editing
              </button>
            </div>
          </div>
        ) : null}

        {problem === undefined ? null : (
          <div className="settings-banner settings-banner-error" role="alert">
            <span>{problem}</span>
            <button
              type="button"
              className="button-quiet"
              onClick={() => {
                setProblem(undefined);
              }}
            >
              Dismiss
            </button>
          </div>
        )}

        <div className="settings-layout">
          <aside className="settings-sidebar">
            <div
              className="settings-tablist"
              role="tablist"
              aria-label="Settings sections"
            >
              {SETTINGS_SECTIONS.map((section, idx) => {
                const selected = activeSection === section.id;
                const tabId = `settings-tab-${section.id}`;
                return (
                  <button
                    key={section.id}
                    ref={(node) => {
                      tabRefs.current[section.id] = node;
                    }}
                    type="button"
                    role="tab"
                    id={tabId}
                    className="settings-tab"
                    aria-selected={selected}
                    aria-controls={`settings-panel-${section.id}`}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => {
                      setActiveSection(section.id);
                    }}
                    onKeyDown={(event) => {
                      onTabKeyDown(event, idx);
                    }}
                  >
                    <span>{section.label}</span>
                    <span className="settings-tab-meta">
                      {section.id === 'model' && modelHasIssue ? (
                        <span
                          className={`settings-tab-dot${status?.ok === false ? ' is-bad' : ''}`}
                          aria-label="Server needs attention"
                        />
                      ) : null}
                      {section.id === 'model' &&
                      !modelHasIssue &&
                      (urlChanged || epDraftDirty) ? (
                        <span
                          className="settings-tab-dot"
                          aria-label="Unsaved model changes"
                        />
                      ) : null}
                      {section.id === 'turns' && budgetInvalidDirty ? (
                        <span
                          className="settings-tab-dot is-bad"
                          aria-label="Invalid budget value"
                        />
                      ) : null}
                      {section.id === 'memory' && memoryDirty ? (
                        <span
                          className="settings-tab-dot"
                          aria-label="Unsaved memory changes"
                        />
                      ) : null}
                      {section.id === 'spaces' ? (
                        <span className="settings-tab-count">
                          {agent.spaces.spaces.length}
                        </span>
                      ) : null}
                      {section.id === 'plugins' && pluginsDirty ? (
                        <span
                          className="settings-tab-dot"
                          aria-label="Unsaved plugin changes"
                        />
                      ) : null}
                      {section.id === 'plugins' && pluginList !== undefined ? (
                        <span className="settings-tab-count">
                          {enabledPluginCount}
                        </span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="settings-sidebar-foot">
              Moss Agent v{agent.info?.version ?? 'unknown'}
              <br />
              core {agent.info?.coreVersion ?? 'unknown'}
            </div>
          </aside>

          <div className="settings-body" ref={bodyRef}>
            <section
              id="settings-panel-appearance"
              className="settings-panel"
              role="tabpanel"
              aria-labelledby="settings-tab-appearance"
              hidden={activeSection !== 'appearance'}
            >
              <div className="settings-panel-inner">
                <div className="settings-panel-head">
                  <h3 id="settings-appearance">Appearance</h3>
                  <p className="group-note">
                    Choose light, dark, or match your system. Changes apply
                    immediately.
                  </p>
                </div>

                <div className="settings-subcard">
                  <fieldset
                    className="appearance-choice"
                    aria-labelledby="settings-appearance"
                  >
                    {THEMES.map((choice) => (
                      <label key={choice.value} className="appearance-option">
                        <input
                          type="radio"
                          name="theme"
                          value={choice.value}
                          checked={theme === choice.value}
                          disabled={savingSettings}
                          onChange={() => {
                            void save(
                              {theme: choice.value},
                              `Theme: ${choice.label}.`,
                            );
                          }}
                        />
                        <span>{choice.label}</span>
                      </label>
                    ))}
                  </fieldset>
                </div>
              </div>
            </section>

            <section
              id="settings-panel-model"
              className="settings-panel"
              role="tabpanel"
              aria-labelledby="settings-tab-model"
              hidden={activeSection !== 'model'}
            >
              <div className="settings-panel-inner">
                <div className="settings-panel-head">
                  <h3>Model server &amp; endpoints</h3>
                  <p className="group-note">
                    Point Moss Agent at your local or remote OpenAI-compatible
                    server. It probes the model name and context window from
                    there.
                  </p>
                </div>

                <div className="settings-subcard">
                  <div className="settings-subcard-head">
                    <h4>Primary server</h4>
                    {status === undefined ? null : status.ok ? (
                      <span className="chip chip-good">Connected</span>
                    ) : (
                      <span className="chip chip-bad">Not answering</span>
                    )}
                  </div>

                  <label className="field">
                    <span>Server address</span>
                    <input
                      className="field-input field-input-mono"
                      value={url}
                      spellCheck={false}
                      placeholder="http://127.0.0.1:8080/v1"
                      onChange={(event) => {
                        setUrl(event.target.value);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          void test();
                        }
                      }}
                    />
                  </label>

                  <div className="sheet-actions">
                    <button
                      type="button"
                      className="button-primary"
                      disabled={testingPrimary}
                      onClick={() => {
                        void test();
                      }}
                    >
                      {testingPrimary
                        ? 'Checking…'
                        : urlChanged
                          ? 'Save & test connection'
                          : 'Test connection'}
                    </button>
                    {agent.info?.scripted === true ? (
                      <span className="status-quiet">
                        Scripted turn build — address is saved and tested, turns
                        use scripted output.
                      </span>
                    ) : null}
                  </div>

                  {status === undefined ? null : status.ok ? (
                    <dl className="facts">
                      <dt>Model</dt>
                      <dd>{status.model ?? '(the server did not name one)'}</dd>
                      <dt>Context window</dt>
                      <dd>
                        {status.contextTokens === undefined
                          ? 'unknown'
                          : `${String(status.contextTokens)} tokens`}
                        {status.contextSource === 'settings'
                          ? ' (assumed)'
                          : ' (from the server)'}
                      </dd>
                    </dl>
                  ) : (
                    <p className="status-bad">
                      {status.error ?? 'That address did not answer.'}
                    </p>
                  )}
                </div>

                {report === undefined ? null : (
                  <Setup report={report} defaultOpen={modelHasIssue} />
                )}

                <div className="settings-subcard">
                  <h4>Additional endpoints</h4>
                  <p className="group-note">
                    Add extra servers so specialist bots can route to different
                    models. Use <code>env:VAR_NAME</code> or store an API key in
                    your OS keychain.
                  </p>

                  {(document?.endpoints ?? []).length > 0 ? (
                    <ul className="space-plain">
                      {(document?.endpoints ?? []).map((ep) => {
                        const isDefault =
                          ep.id ===
                          (document?.defaultEndpointId ??
                            document?.endpoints?.[0]?.id);
                        const isTesting = testingEndpointId === ep.id;
                        return (
                          <li key={ep.id}>
                            <span className="space-plain-name">
                              {ep.name}
                              {isDefault ? (
                                <span className="status-quiet"> · default</span>
                              ) : null}
                              {ep.model !== undefined ? (
                                <span className="status-quiet">
                                  {' '}
                                  · {ep.model}
                                </span>
                              ) : null}
                            </span>
                            <span className="space-plain-path" title={ep.url}>
                              {ep.url} · {String(ep.maxConcurrent ?? 1)} slot
                              {(ep.maxConcurrent ?? 1) === 1 ? '' : 's'}
                              {epStatus[ep.id] === undefined
                                ? ''
                                : ` · ${epStatus[ep.id]}`}
                            </span>
                            <div className="card-actions">
                              <button
                                type="button"
                                className="button-quiet"
                                disabled={isTesting}
                                aria-label={`Test ${ep.name}`}
                                onClick={() => {
                                  setTestingEndpointId(ep.id);
                                  void agent
                                    .testEndpoint(ep.id)
                                    .then((res) => {
                                      setEpStatus((prev) => ({
                                        ...prev,
                                        [ep.id]: res.ok
                                          ? `ok (${res.model ?? 'ready'})`
                                          : (res.error ?? 'failed'),
                                      }));
                                    })
                                    .catch((err: unknown) => {
                                      setEpStatus((prev) => ({
                                        ...prev,
                                        [ep.id]: String((err as Error).message),
                                      }));
                                    })
                                    .finally(() => {
                                      setTestingEndpointId((curr) =>
                                        curr === ep.id ? undefined : curr,
                                      );
                                    });
                                }}
                              >
                                {isTesting ? 'Checking…' : 'Test'}
                              </button>
                              {isDefault ? null : (
                                <>
                                  <button
                                    type="button"
                                    className="button-quiet"
                                    aria-label={`Make ${ep.name} default`}
                                    onClick={() => {
                                      void agent
                                        .setDefaultEndpoint(ep.id)
                                        .then(async (res) => {
                                          setDocument(res.settings);
                                          setUrl(res.settings.modelUrl);
                                          setStatus(res.status);
                                          try {
                                            setReport(
                                              await agent.setupReport(),
                                            );
                                          } catch {
                                            // Keep existing report if refresh fails.
                                          }
                                          setSaved(
                                            `${ep.name} set as default.`,
                                          );
                                        })
                                        .catch((err: unknown) => {
                                          setProblem(
                                            String((err as Error).message),
                                          );
                                        });
                                    }}
                                  >
                                    Use
                                  </button>
                                  <button
                                    type="button"
                                    className="button-quiet"
                                    aria-label={`Remove ${ep.name}`}
                                    onClick={() => {
                                      void agent
                                        .removeEndpoint(ep.id)
                                        .then((nextDoc) => {
                                          setDocument(nextDoc);
                                          setSaved(`Removed ${ep.name}.`);
                                        })
                                        .catch((err: unknown) => {
                                          setProblem(
                                            String((err as Error).message),
                                          );
                                        });
                                    }}
                                  >
                                    Remove
                                  </button>
                                </>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}

                  <div className="field-row">
                    <label className="field">
                      <span>Name</span>
                      <input
                        className="field-input"
                        value={epName}
                        placeholder="Fast helper"
                        onChange={(event) => {
                          setEpName(event.target.value);
                        }}
                      />
                    </label>
                    <label className="field">
                      <span>Endpoint URL</span>
                      <input
                        className="field-input field-input-mono"
                        value={epUrl}
                        placeholder="http://127.0.0.1:8081/v1"
                        spellCheck={false}
                        onChange={(event) => {
                          setEpUrl(event.target.value);
                        }}
                      />
                    </label>
                  </div>
                  <div className="field-row">
                    <label className="field">
                      <span>Model ID (optional)</span>
                      <input
                        className="field-input field-input-mono"
                        value={epModel}
                        placeholder="server default"
                        spellCheck={false}
                        onChange={(event) => {
                          setEpModel(event.target.value);
                        }}
                      />
                    </label>
                    <label className="field">
                      <span>API key or env:VAR (optional)</span>
                      <div className="field-input-group">
                        <input
                          className="field-input field-input-mono"
                          type={epAuthVisible ? 'text' : 'password'}
                          value={epAuth}
                          placeholder="env:OPENAI_API_KEY"
                          autoComplete="off"
                          spellCheck={false}
                          onChange={(event) => {
                            setEpAuth(event.target.value);
                          }}
                        />
                        <button
                          type="button"
                          className="button-quiet"
                          aria-pressed={epAuthVisible}
                          onClick={() => {
                            setEpAuthVisible((prev) => !prev);
                          }}
                        >
                          {epAuthVisible ? 'Hide' : 'Show'}
                        </button>
                      </div>
                    </label>
                    <label className="field">
                      <span>Slots</span>
                      <input
                        className="field-input field-input-mono"
                        type="number"
                        min={1}
                        max={8}
                        value={epSlots}
                        onChange={(event) => {
                          setEpSlots(event.target.value);
                        }}
                      />
                    </label>
                  </div>
                  <div className="sheet-actions">
                    <button
                      type="button"
                      className="button-primary"
                      disabled={
                        epName.trim().length === 0 || epUrl.trim().length === 0
                      }
                      onClick={() => {
                        const trimmedAuth = epAuth.trim();
                        const isEnv = trimmedAuth.startsWith('env:');
                        setProblem(undefined);
                        setSaved(undefined);
                        void agent
                          .upsertEndpoint({
                            name: epName.trim(),
                            url: epUrl.trim(),
                            ...(epModel.trim().length === 0
                              ? {}
                              : {model: epModel.trim()}),
                            ...(trimmedAuth.length === 0
                              ? {}
                              : isEnv
                                ? {authRef: trimmedAuth}
                                : {apiKey: trimmedAuth}),
                            maxConcurrent: Math.max(
                              1,
                              Math.min(8, Number(epSlots) || 1),
                            ),
                          })
                          .then((nextDoc) => {
                            setDocument(nextDoc);
                            setEpName('');
                            setEpUrl('');
                            setEpModel('');
                            setEpAuth('');
                            setEpSlots('1');
                            setSaved('Endpoint added.');
                          })
                          .catch((err: unknown) => {
                            setProblem(String((err as Error).message));
                          });
                      }}
                    >
                      Add endpoint
                    </button>
                  </div>
                </div>
              </div>
            </section>

            <section
              id="settings-panel-turns"
              className="settings-panel"
              role="tabpanel"
              aria-labelledby="settings-tab-turns"
              hidden={activeSection !== 'turns'}
            >
              <div className="settings-panel-inner">
                <div className="settings-panel-head">
                  <h3>Sampling &amp; turn budgets</h3>
                  <p className="group-note">
                    Read when a turn starts, so changes take effect on your next
                    message rather than interrupting one already running.
                  </p>
                </div>

                <div className="settings-subcard">
                  <label className="field">
                    <span>
                      Sampling profile
                      {report?.profile === undefined ? null : (
                        <span className="status-quiet">
                          {' '}
                          · {report.profile.label}
                        </span>
                      )}
                    </span>
                    <select
                      className="field-input"
                      value={mode}
                      disabled={
                        Object.keys(modes).length === 0 || savingSettings
                      }
                      onChange={(event) => {
                        void save(
                          {samplingMode: event.target.value},
                          'Sampling profile saved.',
                        );
                      }}
                    >
                      {Object.keys(modes).length === 0 ? (
                        <option value="">
                          No profile for this model — your server decides
                        </option>
                      ) : null}
                      {Object.entries(modes).map(([key, entry]) => (
                        <option key={key} value={key}>
                          {entry.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  {Object.keys(modes).length === 0 ? null : (
                    <p className="group-note">
                      {modes[mode]?.note ?? 'The profile’s default mode.'}
                    </p>
                  )}
                </div>

                <div className="settings-subcard">
                  <h4>Turn limits</h4>
                  <div className="field-row">
                    <NumberField
                      id="budget-max-steps"
                      label="Model steps"
                      hint="Max model round-trips per turn (1–40)."
                      value={budgets.maxSteps}
                      fallback={12}
                      min={1}
                      max={40}
                      onValidityChange={(isValid) => {
                        setInvalidBudgets((prev) =>
                          prev.maxSteps === !isValid
                            ? prev
                            : {...prev, maxSteps: !isValid},
                        );
                      }}
                      onSave={(maxSteps) => {
                        void save(
                          {budgets: {maxSteps}},
                          `Model steps: ${String(maxSteps)}.`,
                        );
                      }}
                    />
                    <NumberField
                      id="budget-max-calls"
                      label="Tool calls"
                      hint="Total tool calls per turn (0–64)."
                      value={budgets.maxToolCalls}
                      fallback={16}
                      min={0}
                      max={64}
                      onValidityChange={(isValid) => {
                        setInvalidBudgets((prev) =>
                          prev.maxToolCalls === !isValid
                            ? prev
                            : {...prev, maxToolCalls: !isValid},
                        );
                      }}
                      onSave={(maxToolCalls) => {
                        void save(
                          {budgets: {maxToolCalls}},
                          `Tool calls: ${String(maxToolCalls)}.`,
                        );
                      }}
                    />
                    <NumberField
                      id="budget-timeout"
                      label="Turn timeout (s)"
                      hint="Seconds before stopping a slow turn (30–1800)."
                      value={
                        budgets.timeoutMs === undefined
                          ? undefined
                          : Math.round(budgets.timeoutMs / 1000)
                      }
                      fallback={300}
                      min={30}
                      max={1800}
                      formatPreview={(secs) =>
                        secs >= 60
                          ? `≈ ${String(Math.round((secs / 60) * 10) / 10)} min`
                          : undefined
                      }
                      onValidityChange={(isValid) => {
                        setInvalidBudgets((prev) =>
                          prev.timeoutMs === !isValid
                            ? prev
                            : {...prev, timeoutMs: !isValid},
                        );
                      }}
                      onSave={(seconds) => {
                        void save(
                          {budgets: {timeoutMs: seconds * 1000}},
                          `Turn timeout: ${String(seconds)} s.`,
                        );
                      }}
                    />
                  </div>
                </div>
              </div>
            </section>

            <section
              id="settings-panel-memory"
              className="settings-panel"
              role="tabpanel"
              aria-labelledby="settings-tab-memory"
              hidden={activeSection !== 'memory'}
            >
              <div className="settings-panel-inner">
                <div className="settings-panel-head">
                  <h3 id="settings-memory">Memory</h3>
                  <p className="group-note">
                    Sent in every prompt as concise facts. The assistant appends
                    details as you talk, and you can edit or prune it anytime.
                  </p>
                </div>

                <div className="settings-subcard">
                  <textarea
                    className="field-area"
                    aria-labelledby="settings-memory"
                    value={draft}
                    spellCheck={false}
                    placeholder="- Preferred stack, project conventions, or key facts"
                    rows={10}
                    onChange={(event) => {
                      setDraft(event.target.value);
                    }}
                  />
                  <div className="sheet-actions">
                    <button
                      type="button"
                      className="button-primary"
                      disabled={savingMemory || !memoryDirty}
                      onClick={() => {
                        void (async () => {
                          setSavingMemory(true);
                          setProblem(undefined);
                          setSaved(undefined);
                          try {
                            const stored = await agent.saveMemory(draft);
                            setMemory((prev) =>
                              prev === undefined
                                ? undefined
                                : {...prev, text: stored.text},
                            );
                            setDraft(stored.text);
                            setSaved('Memory saved.');
                          } catch (error) {
                            setProblem((error as Error).message);
                          } finally {
                            setSavingMemory(false);
                          }
                        })();
                      }}
                    >
                      {savingMemory ? 'Saving…' : 'Save memory'}
                    </button>
                    {memoryDirty ? (
                      <span className="chip chip-warn">Unsaved changes</span>
                    ) : null}
                    {memory === undefined ? null : (
                      <span className="status-quiet">{memory.path}</span>
                    )}
                  </div>
                </div>
              </div>
            </section>

            <section
              id="settings-panel-spaces"
              className="settings-panel"
              role="tabpanel"
              aria-labelledby="settings-tab-spaces"
              hidden={activeSection !== 'spaces'}
            >
              <div className="settings-panel-inner">
                <div className="settings-panel-head">
                  <h3>Spaces</h3>
                  <p className="group-note">
                    File tools are strictly confined to the Space a conversation
                    uses. Forgetting a folder removes it from this list without
                    touching files on disk.
                  </p>
                </div>

                <div className="settings-subcard">
                  {agent.spaces.spaces.length === 0 ? (
                    <p className="group-note">
                      No folders added yet, so turns currently run with no file
                      tools.
                    </p>
                  ) : (
                    <ul className="space-plain">
                      {agent.spaces.spaces.map((space) => (
                        <li key={space.id}>
                          <span className="space-plain-name">
                            {space.name}
                            {space.id === agent.spaces.activeId ? (
                              <span className="status-quiet"> · in use</span>
                            ) : null}
                          </span>
                          <span className="space-plain-path" title={space.path}>
                            {space.path}
                          </span>
                          <button
                            type="button"
                            className="button-quiet"
                            onClick={() => {
                              void agent.removeSpace(space.id);
                            }}
                          >
                            Forget
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}

                  <div className="sheet-actions">
                    <button
                      type="button"
                      className="button-primary"
                      onClick={() => {
                        void agent.addSpace();
                      }}
                    >
                      Add a folder
                    </button>
                  </div>
                </div>
              </div>
            </section>

            <section
              id="settings-panel-plugins"
              className="settings-panel"
              role="tabpanel"
              aria-labelledby="settings-tab-plugins"
              hidden={activeSection !== 'plugins'}
            >
              <div className="settings-panel-inner">
                <div className="settings-panel-head">
                  <h3>Plugins</h3>
                  <p className="group-note">
                    Extend tools, model profiles, or chat bridges live without
                    restarting. Space-local plugins require approval before
                    running.
                  </p>
                </div>

                {pluginList === undefined || pluginList.plugins.length === 0 ? (
                  <div className="settings-subcard">
                    <p className="group-note">
                      No plugins installed yet. Drop a folder with{' '}
                      <code>moss-plugin.json</code> into{' '}
                      <code>{pluginList?.pluginsDir ?? 'plugins/'}</code> and
                      click Reload plugins.
                    </p>
                  </div>
                ) : (
                  <ul className="plugin-list">
                    {pluginList.plugins.map((plugin) => {
                      const botCount = botsUsingPlugin(agent.bots, plugin.name);
                      const mainHas =
                        mainBot !== undefined &&
                        mainBot.enabledPlugins.includes(plugin.name);
                      const missingAny = agent.bots.some(
                        (bot) => !bot.enabledPlugins.includes(plugin.name),
                      );
                      const pluginRef =
                        plugin.path === undefined
                          ? plugin.name
                          : `${plugin.name} (${plugin.path})`;
                      const isExperimental = EXPERIMENTAL_PLUGINS.has(
                        plugin.name,
                      );
                      const isNonTool = NON_TOOL_PLUGINS.has(plugin.name);
                      const schemaHint = PLUGIN_SCHEMA_HINTS[plugin.name];
                      const isConfigurable =
                        plugin.name === 'plugin-web' ||
                        plugin.name === 'plugin-mcp' ||
                        plugin.name === 'plugin-schedules';
                      const enabling =
                        plugin.requiresApproval && !plugin.approved;
                      const showingEnabled = plugin.enabled && !enabling;
                      const actionLabel = pluginActionLabel(plugin);
                      const modifiedNotice = pluginModifiedNotice(plugin);
                      const pluginBusy =
                        savingPluginKey === plugin.key ||
                        savingPluginKey === plugin.name;
                      const confirmTarget =
                        grantConfirm?.key === plugin.key
                          ? grantConfirm.target
                          : undefined;
                      const typedEndpoint = searchEndpoints[plugin.key] ?? '';
                      const endpointValidation = searchEndpointTouched[
                        plugin.key
                      ]
                        ? searchEndpointError(typedEndpoint)
                        : undefined;

                      return (
                        <li key={plugin.key} className="plugin-card">
                          <div className="plugin-card-head">
                            <div className="plugin-card-title">
                              <span className="plugin-card-name">
                                {plugin.name}
                              </span>
                              {plugin.version === undefined ? null : (
                                <span className="chip">v{plugin.version}</span>
                              )}
                              <span className="chip">{plugin.origin}</span>
                              {isExperimental ? (
                                <span className="chip chip-warn">
                                  Experimental
                                </span>
                              ) : null}
                              <span
                                className={`chip ${
                                  plugin.error !== undefined
                                    ? 'chip-bad'
                                    : showingEnabled
                                      ? 'chip-good'
                                      : ''
                                }`}
                              >
                                {plugin.state}
                              </span>
                            </div>
                            <button
                              type="button"
                              className={
                                showingEnabled
                                  ? 'button-quiet'
                                  : 'button-primary'
                              }
                              disabled={pluginBusy}
                              aria-label={`${actionLabel} ${pluginRef}`}
                              onClick={() => {
                                setSavingPluginKey(plugin.key);
                                setProblem(undefined);
                                setSaved(undefined);
                                void agent
                                  .setPluginEnabled({
                                    name: plugin.name,
                                    key: plugin.key,
                                    enabled: !showingEnabled,
                                    ...(enabling ? {approve: true} : {}),
                                  })
                                  .then(async (nextList) => {
                                    setPluginList(nextList);
                                    setGrantConfirm(undefined);
                                    setChannelsState(
                                      await agent.listChannels(),
                                    );
                                    setSaved(
                                      `${plugin.name} ${showingEnabled ? 'disabled' : 'enabled'}.`,
                                    );
                                  })
                                  .catch((err: unknown) => {
                                    setProblem(String((err as Error).message));
                                  })
                                  .finally(() => {
                                    setSavingPluginKey(undefined);
                                  });
                              }}
                            >
                              {actionLabel}
                            </button>
                          </div>

                          <p className="plugin-card-desc">
                            {plugin.error ??
                              plugin.description ??
                              (plugin.tools.length > 0
                                ? `Tools: ${plugin.tools.join(', ')}`
                                : 'No description')}
                          </p>

                          {plugin.path === undefined ? null : (
                            <p className="plugin-card-path">{plugin.path}</p>
                          )}

                          {modifiedNotice === undefined ? null : (
                            <p className="plugin-modified-note" role="status">
                              {modifiedNotice}
                            </p>
                          )}

                          {isNonTool ? null : (
                            <div className="plugin-card-footer">
                              <span className="status-quiet">
                                {botCount === 0
                                  ? 'Enabled for 0 bots'
                                  : `Enabled for ${String(botCount)} bot${botCount === 1 ? '' : 's'}`}
                                {showingEnabled && botCount === 0
                                  ? ' — grant a bot to use its tools'
                                  : ''}
                              </span>
                              {showingEnabled ? (
                                confirmTarget !== undefined ? (
                                  <div
                                    className="plugin-bot-confirm"
                                    role="group"
                                    aria-label={`Confirm enabling ${plugin.name}`}
                                  >
                                    <span className="status-quiet">
                                      Enable {plugin.name} for{' '}
                                      {confirmTarget === 'main'
                                        ? (mainBot?.name ?? 'Moss')
                                        : 'all bots'}
                                      ? Its tools become available on their next
                                      turn.
                                    </span>
                                    <button
                                      type="button"
                                      className="button-primary"
                                      disabled={pluginBusy}
                                      onClick={() => {
                                        void grantPlugin(
                                          plugin.name,
                                          confirmTarget,
                                        );
                                      }}
                                    >
                                      Confirm enable
                                    </button>
                                    <button
                                      type="button"
                                      className="button-quiet"
                                      onClick={() => {
                                        setGrantConfirm(undefined);
                                      }}
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                ) : (
                                  <div className="plugin-card-bots-actions">
                                    {mainBot !== undefined && !mainHas ? (
                                      <button
                                        type="button"
                                        className="button-quiet"
                                        disabled={pluginBusy}
                                        aria-label={`Enable for ${mainBot.name}: ${pluginRef}`}
                                        onClick={() => {
                                          setGrantConfirm({
                                            key: plugin.key,
                                            target: 'main',
                                          });
                                        }}
                                      >
                                        Enable for {mainBot.name}
                                      </button>
                                    ) : null}
                                    {missingAny ? (
                                      <button
                                        type="button"
                                        className="button-quiet"
                                        disabled={pluginBusy}
                                        aria-label={`Enable for all bots: ${pluginRef}`}
                                        onClick={() => {
                                          setGrantConfirm({
                                            key: plugin.key,
                                            target: 'all',
                                          });
                                        }}
                                      >
                                        Enable for all bots
                                      </button>
                                    ) : null}
                                  </div>
                                )
                              ) : null}
                            </div>
                          )}

                          {plugin.name === 'plugin-web' ? (
                            <div className="plugin-subpanel">
                              <label className="field">
                                <span>Search endpoint</span>
                                <input
                                  className={`field-input field-input-mono${endpointValidation === undefined ? '' : ' is-invalid'}`}
                                  value={typedEndpoint}
                                  spellCheck={false}
                                  placeholder="https://your-searxng/search?q={query}&format=json"
                                  aria-label={`Search endpoint for ${pluginRef}`}
                                  aria-invalid={
                                    endpointValidation !== undefined
                                  }
                                  aria-describedby={
                                    endpointValidation === undefined
                                      ? `search-help-${plugin.key}`
                                      : `search-help-${plugin.key} search-err-${plugin.key}`
                                  }
                                  onChange={(event) => {
                                    const value = event.target.value;
                                    setSearchEndpoints((prev) => ({
                                      ...prev,
                                      [plugin.key]: value,
                                    }));
                                  }}
                                  onBlur={() => {
                                    setSearchEndpointTouched((prev) => ({
                                      ...prev,
                                      [plugin.key]: true,
                                    }));
                                  }}
                                  onKeyDown={(event) => {
                                    if (event.key === 'Enter') {
                                      event.preventDefault();
                                      void saveSearchEndpoint(plugin);
                                    }
                                  }}
                                />
                              </label>
                              {endpointValidation === undefined ? null : (
                                <p
                                  className="field-error"
                                  id={`search-err-${plugin.key}`}
                                >
                                  {endpointValidation}
                                </p>
                              )}
                              <p
                                className="group-note"
                                id={`search-help-${plugin.key}`}
                              >
                                Optional JSON search URL (e.g. SearXNG{' '}
                                <code>
                                  /search?q=&#123;query&#125;&amp;format=json
                                </code>
                                ). Leave blank to fall back to DuckDuckGo’s
                                public HTML page.
                              </p>
                              <div className="sheet-actions">
                                <button
                                  type="button"
                                  className="button-quiet"
                                  disabled={pluginBusy}
                                  aria-label={`Save search endpoint for ${pluginRef}`}
                                  onClick={() => {
                                    void saveSearchEndpoint(plugin);
                                  }}
                                >
                                  Save search endpoint
                                </button>
                              </div>
                            </div>
                          ) : null}

                          {isConfigurable ? (
                            <details className="plugin-config-disclosure">
                              <summary>Configure {plugin.name} JSON</summary>
                              <div className="plugin-subpanel">
                                {schemaHint === undefined ? null : (
                                  <p className="group-note plugin-schema-hint">
                                    Example: <code>{schemaHint}</code>
                                  </p>
                                )}
                                <textarea
                                  className="field-area"
                                  rows={4}
                                  spellCheck={false}
                                  aria-label={`${plugin.name} JSON configuration`}
                                  value={pluginConfigDrafts[plugin.key] ?? '{}'}
                                  onChange={(event) => {
                                    const val = event.target.value;
                                    setPluginConfigDrafts((prev) => ({
                                      ...prev,
                                      [plugin.key]: val,
                                    }));
                                  }}
                                />
                                <div className="sheet-actions">
                                  <button
                                    type="button"
                                    className="button-quiet"
                                    disabled={pluginBusy}
                                    onClick={() => {
                                      setProblem(undefined);
                                      setSaved(undefined);
                                      let parsed: Record<string, unknown>;
                                      try {
                                        parsed = JSON.parse(
                                          pluginConfigDrafts[plugin.key] ??
                                            '{}',
                                        ) as Record<string, unknown>;
                                      } catch {
                                        setProblem(
                                          `Configuration for ${plugin.name} must be valid JSON.`,
                                        );
                                        return;
                                      }
                                      setSavingPluginKey(plugin.key);
                                      void agent
                                        .setPluginEnabled({
                                          name: plugin.name,
                                          key: plugin.key,
                                          enabled: plugin.enabled,
                                          config: parsed,
                                        })
                                        .then((nextList) => {
                                          setPluginList(nextList);
                                          const formatted = JSON.stringify(
                                            parsed,
                                            null,
                                            2,
                                          );
                                          setPluginConfigDrafts((prev) => ({
                                            ...prev,
                                            [plugin.key]: formatted,
                                          }));
                                          setSavedPluginConfigs((prev) => ({
                                            ...prev,
                                            [plugin.key]: formatted,
                                          }));
                                          const storedEndpoint =
                                            typeof parsed.searchEndpoint ===
                                            'string'
                                              ? parsed.searchEndpoint
                                              : '';
                                          setSearchEndpoints((prev) => ({
                                            ...prev,
                                            [plugin.key]: storedEndpoint,
                                          }));
                                          setSavedSearchEndpoints((prev) => ({
                                            ...prev,
                                            [plugin.key]: storedEndpoint,
                                          }));
                                          setSaved(
                                            `Saved config for ${plugin.name}.`,
                                          );
                                        })
                                        .catch((err: unknown) => {
                                          setProblem(
                                            String((err as Error).message),
                                          );
                                        })
                                        .finally(() => {
                                          setSavingPluginKey(undefined);
                                        });
                                    }}
                                  >
                                    Save config
                                  </button>
                                </div>
                              </div>
                            </details>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )}

                {discordEnabled ? (
                  <div className="settings-subcard">
                    <div className="settings-subcard-head">
                      <h4>Discord bridge</h4>
                      {(() => {
                        const discordAdapter = channelsState?.adapters.find(
                          (adapter) => adapter.type === 'discord',
                        );
                        if (discordAdapter === undefined) {
                          return null;
                        }
                        const adapterStatus = discordAdapter.status;
                        const label =
                          adapterStatus?.state ??
                          (discordAdapter.running ? 'running' : 'stopped');
                        return (
                          <span
                            className={`chip ${discordAdapter.running ? 'chip-good' : ''}`}
                            role="status"
                          >
                            {label}
                            {adapterStatus?.attempts !== undefined &&
                            adapterStatus.attempts > 0
                              ? ` · attempt ${String(adapterStatus.attempts)}`
                              : ''}
                          </span>
                        );
                      })()}
                    </div>
                    <p className="group-note">
                      Deny-by-default pairing: only listed Discord user IDs can
                      reach your bots. Tokens stay encrypted in your OS
                      keychain.
                    </p>

                    {(() => {
                      const discordAdapter = channelsState?.adapters.find(
                        (adapter) => adapter.type === 'discord',
                      );
                      const lastError = discordAdapter?.status?.lastError;
                      return lastError === undefined ? null : (
                        <p className="status-bad">{lastError}</p>
                      );
                    })()}

                    <label className="field">
                      <span>
                        Discord bot token{' '}
                        {channelsState?.discordTokenSaved ? (
                          <em className="status-quiet">(saved in keychain)</em>
                        ) : (
                          <em className="status-quiet">
                            (or set DISCORD_BOT_TOKEN)
                          </em>
                        )}
                      </span>
                      <div className="field-input-group">
                        <input
                          type={discordTokenVisible ? 'text' : 'password'}
                          className="field-input field-input-mono"
                          value={discordToken}
                          placeholder={
                            channelsState?.discordTokenSaved
                              ? 'Enter new token to replace saved token'
                              : 'Paste Discord bot token'
                          }
                          spellCheck={false}
                          onChange={(event) => {
                            setDiscordToken(event.target.value);
                          }}
                        />
                        <button
                          type="button"
                          className="button-quiet"
                          aria-pressed={discordTokenVisible}
                          onClick={() => {
                            setDiscordTokenVisible((prev) => !prev);
                          }}
                        >
                          {discordTokenVisible ? 'Hide' : 'Show'}
                        </button>
                        <button
                          type="button"
                          className="button-quiet"
                          disabled={
                            savingDiscord || discordToken.trim().length === 0
                          }
                          onClick={() => {
                            setSavingDiscord(true);
                            setProblem(undefined);
                            setSaved(undefined);
                            void agent
                              .saveChannels({
                                bindings: channelsState?.bindings ?? [],
                                discordToken: discordToken.trim(),
                              })
                              .then((res) => {
                                setChannelsState(res);
                                setDiscordToken('');
                                setSaved('Discord token saved.');
                              })
                              .catch((err: unknown) => {
                                setProblem(String((err as Error).message));
                              })
                              .finally(() => {
                                setSavingDiscord(false);
                              });
                          }}
                        >
                          Save token
                        </button>
                      </div>
                    </label>

                    {discordBindings.length > 0 ? (
                      <ul className="space-plain">
                        {discordBindings.map((binding) => (
                          <li key={binding.id}>
                            <span className="space-plain-name">
                              Bot: {binding.targetId}
                            </span>
                            <span className="space-plain-path">
                              Users: {binding.allowedSenderIds.join(', ')}
                              {binding.allowedChannelIds !== undefined &&
                              binding.allowedChannelIds.length > 0
                                ? ` · Channels: ${binding.allowedChannelIds.join(', ')}`
                                : ''}
                            </span>
                            <button
                              type="button"
                              className="button-quiet"
                              disabled={savingDiscord}
                              onClick={() => {
                                const next = (
                                  channelsState?.bindings ?? []
                                ).filter((b) => b.id !== binding.id);
                                setSavingDiscord(true);
                                void agent
                                  .saveChannels({bindings: next})
                                  .then((res) => {
                                    setChannelsState(res);
                                    setSaved('Pairing removed.');
                                  })
                                  .catch((err: unknown) => {
                                    setProblem(String((err as Error).message));
                                  })
                                  .finally(() => {
                                    setSavingDiscord(false);
                                  });
                              }}
                            >
                              Remove
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : null}

                    <div className="discord-grid">
                      <label className="field">
                        <span>Target bot</span>
                        <select
                          className="field-input"
                          value={discordTargetBot}
                          onChange={(event) => {
                            setDiscordTargetBot(event.target.value);
                          }}
                        >
                          {agent.bots.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="field">
                        <span>Allowed Discord user IDs</span>
                        <input
                          className="field-input field-input-mono"
                          value={discordSenderIds}
                          placeholder="123456789012345678"
                          spellCheck={false}
                          onChange={(event) => {
                            setDiscordSenderIds(event.target.value);
                          }}
                        />
                      </label>
                      <label className="field">
                        <span>Optional channel IDs</span>
                        <input
                          className="field-input field-input-mono"
                          value={discordChannelIds}
                          placeholder="Blank for any paired DM/channel"
                          spellCheck={false}
                          onChange={(event) => {
                            setDiscordChannelIds(event.target.value);
                          }}
                        />
                      </label>
                    </div>
                    <div className="sheet-actions">
                      <button
                        type="button"
                        className="button-primary"
                        disabled={
                          savingDiscord || discordSenderIds.trim().length === 0
                        }
                        onClick={() => {
                          setProblem(undefined);
                          setSaved(undefined);
                          const senders = discordSenderIds
                            .split(',')
                            .map((s) => s.trim())
                            .filter((s) => s.length > 0);
                          if (senders.length === 0) {
                            setProblem(
                              'Enter at least one Discord user ID to add a pairing.',
                            );
                            return;
                          }
                          const chans = discordChannelIds
                            .split(',')
                            .map((s) => s.trim())
                            .filter((s) => s.length > 0);
                          const existing = channelsState?.bindings ?? [];
                          const nextBindings: ChannelBinding[] = [
                            ...existing,
                            {
                              id: `discord_${Date.now().toString(36)}`,
                              channelType: 'discord',
                              targetKind: 'bot',
                              targetId: discordTargetBot,
                              allowedSenderIds: senders,
                              ...(chans.length > 0
                                ? {allowedChannelIds: chans}
                                : {}),
                            },
                          ];
                          setSavingDiscord(true);
                          void agent
                            .saveChannels({
                              bindings: nextBindings,
                              ...(discordToken.trim().length > 0
                                ? {discordToken: discordToken.trim()}
                                : {}),
                            })
                            .then((res) => {
                              setChannelsState(res);
                              setDiscordToken('');
                              setDiscordSenderIds('');
                              setDiscordChannelIds('');
                              setSaved('Discord pairing added.');
                            })
                            .catch((err: unknown) => {
                              setProblem(String((err as Error).message));
                            })
                            .finally(() => {
                              setSavingDiscord(false);
                            });
                        }}
                      >
                        Add Discord pairing
                      </button>
                    </div>
                  </div>
                ) : null}

                <div className="sheet-actions">
                  <button
                    type="button"
                    className="button-quiet"
                    disabled={reloadingPlugins}
                    onClick={() => {
                      setReloadingPlugins(true);
                      setProblem(undefined);
                      void (async () => {
                        try {
                          const nextList = await agent.reloadPlugins();
                          setPluginList(nextList);
                          const fresh = await agent.settings();
                          const drafts: Record<string, string> = {};
                          const endpoints: Record<string, string> = {};
                          for (const plug of nextList.plugins) {
                            const existing = fresh.plugins?.[plug.key]?.config;
                            drafts[plug.key] =
                              existing === undefined
                                ? '{}'
                                : JSON.stringify(existing, null, 2);
                            const configured = existing?.searchEndpoint;
                            endpoints[plug.key] =
                              typeof configured === 'string' ? configured : '';
                          }
                          setPluginConfigDrafts((prev) =>
                            fillMissing(prev, drafts),
                          );
                          setSavedPluginConfigs((prev) =>
                            fillMissing(prev, drafts),
                          );
                          setSearchEndpoints((prev) =>
                            fillMissing(prev, endpoints),
                          );
                          setSavedSearchEndpoints((prev) =>
                            fillMissing(prev, endpoints),
                          );
                          setSaved('Plugins reloaded.');
                        } catch (err: unknown) {
                          setProblem(String((err as Error).message));
                        } finally {
                          setReloadingPlugins(false);
                        }
                      })();
                    }}
                  >
                    {reloadingPlugins ? 'Reloading…' : 'Reload plugins'}
                  </button>
                  {pluginList === undefined ? null : (
                    <span className="status-quiet">
                      {pluginList.pluginsDir}
                    </span>
                  )}
                </div>
              </div>
            </section>

            <p className="settings-narrow-version">
              Moss Agent v{agent.info?.version ?? 'unknown'} · core{' '}
              {agent.info?.coreVersion ?? 'unknown'}
            </p>
          </div>
        </div>
      </div>
    </dialog>
  );
}

/**
 * One bounded integer field with post-interaction validation.
 *
 * Avoids silent snap-backs when an out-of-range number is blurred: keeps the typed
 * text, marks `aria-invalid` after interaction, and shows the valid bounds inline.
 */
function NumberField({
  id,
  label,
  hint,
  value,
  fallback,
  min,
  max,
  formatPreview,
  onValidityChange,
  onSave,
}: {
  id: string;
  label: string;
  hint: string;
  value: number | undefined;
  fallback: number;
  min: number;
  max: number;
  formatPreview?: (value: number) => string | undefined;
  onValidityChange?: (valid: boolean) => void;
  onSave: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value ?? fallback));
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    setDraft(String(value ?? fallback));
    setTouched(false);
    onValidityChange?.(true);
  }, [value, fallback]);

  const trimmed = draft.trim();
  const parsed = Number(trimmed);
  const valid =
    trimmed.length > 0 &&
    Number.isInteger(parsed) &&
    parsed >= min &&
    parsed <= max;
  const showError = touched && !valid;
  const preview = valid ? formatPreview?.(parsed) : undefined;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;

  useEffect(() => {
    onValidityChange?.(valid);
  }, [valid]);

  const commit = (): void => {
    setTouched(true);
    if (!valid) {
      return;
    }
    if (parsed !== value) {
      onSave(parsed);
    }
  };

  return (
    <label className="field" htmlFor={id}>
      <span>
        {label}
        {preview === undefined ? null : (
          <em className="status-quiet"> ({preview})</em>
        )}
      </span>
      <input
        id={id}
        className={`field-input field-input-mono${showError ? ' is-invalid' : ''}`}
        type="number"
        min={min}
        max={max}
        step={1}
        required
        value={draft}
        aria-invalid={showError}
        aria-describedby={showError ? `${hintId} ${errorId}` : hintId}
        onChange={(event) => {
          setDraft(event.target.value);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          }
        }}
      />
      <span className="field-hint" id={hintId}>
        {hint}
      </span>
      {showError ? (
        <span className="field-error" id={errorId}>
          Enter a whole number from {String(min)} to {String(max)}.
        </span>
      ) : null}
    </label>
  );
}

/**
 * What is wrong, and who fixes it.
 *
 * Collapses behind a disclosure when every check passes so healthy configurations
 * leave room for endpoints; stays expanded whenever any check needs attention.
 */
function Setup({
  report,
  defaultOpen,
}: {
  report: SetupReport;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);

  useEffect(() => {
    if (defaultOpen) {
      setOpen(true);
    }
  }, [defaultOpen]);

  const body = (
    <div className="setup">
      <ul className="setup-list">
        {report.checks.map((check) => (
          <li key={check.id} className={`setup-row setup-${check.state}`}>
            <span className="setup-dot" aria-hidden="true" />
            <div>
              <p className="setup-title">{check.title}</p>
              <p className="setup-detail">{check.detail}</p>
              {check.fix === undefined ? null : (
                <p className="setup-detail setup-fix">{check.fix}</p>
              )}
            </div>
          </li>
        ))}
      </ul>

      <h3>{report.start.label} — the server this app is built around</h3>
      <div className="setup-command">
        <pre>{report.start.command}</pre>
        <CopyButton text={report.start.command} label="Copy the command" />
      </div>
      <ul className="setup-notes">
        {report.start.notes.map((note) => (
          <li key={note}>{note}</li>
        ))}
      </ul>

      {report.profile === undefined ? null : (
        <>
          <h3>What a turn sends for this model</h3>
          {report.mode === undefined ? null : (
            <p className="setup-detail">
              <strong>{report.mode.label}.</strong> {report.mode.note}
            </p>
          )}
        </>
      )}
    </div>
  );

  if (defaultOpen) {
    return (
      <div className="settings-subcard">
        <h4>Server diagnostics</h4>
        {body}
      </div>
    );
  }

  return (
    <details
      className="setup-disclosure"
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
    >
      <summary>
        Server diagnostics &amp; launch command — all checks passing
      </summary>
      {body}
    </details>
  );
}
