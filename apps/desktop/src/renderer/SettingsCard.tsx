import {useEffect, useRef, useState} from 'react';

import type {
  BotProfile,
  ChannelAdapterInfo,
  ChannelBinding,
  ModelStatus,
  PluginSummary,
  Settings,
  SetupReport,
} from '@moss/core';

import {CopyButton} from './CopyButton';
import type {Agent} from './useAgent';

/**
 * The one settings screen.
 *
 * One screen, and nothing behind a mode switch: how the window is lit, which server
 * answers, what a turn may spend, what it remembers, which folders it may touch, and
 * which plugins are mounted. Each group says what it is for in a sentence, because a
 * number with no explanation is a number nobody changes.
 *
 * The server group reports what the server says about itself rather than what the
 * address looks like, because the two disagree in the way that matters: a green dot
 * over a model whose template cannot render a tool call is how a person comes to watch
 * an agent narrate edits it cannot make. What cannot be fixed from here is separated
 * from what already has been, and the fix arrives with the command to paste.
 */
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

/** The three ways the window can be lit.
 *
 * `system` is the default and the one a fresh install has, because it is the answer the
 * app already gave before it could be asked: the desktop's own setting.
 */
const THEMES = [
  {value: 'system', label: 'System'},
  {value: 'light', label: 'Light'},
  {value: 'dark', label: 'Dark'},
] as const;

export function SettingsCard({
  agent,
  onClose,
}: {
  agent: Agent;
  onClose: () => void;
}) {
  const [url, setUrl] = useState(agent.info?.modelUrl ?? '');
  const [status, setStatus] = useState<ModelStatus>();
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
  const [discordSenderIds, setDiscordSenderIds] = useState('');
  const [discordChannelIds, setDiscordChannelIds] = useState('');
  const [discordTargetBot, setDiscordTargetBot] = useState('moss');
  const [pluginConfigDrafts, setPluginConfigDrafts] = useState<
    Record<string, string>
  >({});
  /* The search endpoint as a field of its own, keyed by plugin preference key. The JSON
     disclosure stays for the fields nobody has a form for yet. */
  const [searchEndpoints, setSearchEndpoints] = useState<Record<string, string>>(
    {},
  );
  const [grantConfirm, setGrantConfirm] = useState<{
    key: string;
    target: 'main' | 'all';
  }>();
  const [draft, setDraft] = useState('');
  const [epName, setEpName] = useState('');
  const [epUrl, setEpUrl] = useState('');
  const [epModel, setEpModel] = useState('');
  const [epAuth, setEpAuth] = useState('');
  const [epSlots, setEpSlots] = useState('1');
  const [epStatus, setEpStatus] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  /* Saving memory is its own errand: one flag for both made Save memory relabel the
     Test connection button across the sheet as "Checking…". */
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [saved, setSaved] = useState<string>();

  /*
   * The sheet is a native modal.
   *
   * `showModal()` is what supplies the four things the div this replaced claimed and
   * did not do: focus moves in, Tab cannot leave, Escape closes, and focus goes back
   * to whatever opened it. `closedby="any"` adds the click on the scrim, which used to
   * be the only dismissal and was the one that lost an unsaved memory draft.
   *
   * `onClose` is read through a ref so the effect can depend on nothing at all: a
   * captured callback would re-run `showModal()` on every parent render, and calling
   * it on a dialog that is already open throws.
   */
  const sheet = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);

  useEffect(() => {
    close.current = onClose;
  });

  useEffect(() => {
    const node = sheet.current;
    if (node === null) {
      return;
    }
    node.showModal();
    const closed = (): void => {
      close.current();
    };
    node.addEventListener('close', closed);
    return () => {
      node.removeEventListener('close', closed);
    };
  }, []);

  /*
   * One read on open, rather than a form that saves what it half-loaded. The document
   * is the source of every field here, so a failed read leaves the fields empty and
   * the Save buttons unable to write a stale value over a good one.
   */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        /*
         * The report as well as the document: the sampling selector is built from the
         * model's profile, so a screen that waited for Test connection would show "no
         * profile for this model" to a person running exactly the model it knows.
         */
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
        const endpoints: Record<string, string> = {};
        for (const plug of pluginsRes.plugins) {
          const configured = loaded.plugins?.[plug.key]?.config?.searchEndpoint;
          endpoints[plug.key] = typeof configured === 'string' ? configured : '';
        }
        setSearchEndpoints(endpoints);
      } catch (error) {
        if (!cancelled) {
          setProblem((error as Error).message);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    /*
     * The three callbacks, not `agent`. `agent` is a new object on every render of the
     * window, and this effect re-ran on every streamed token: three IPC reads per
     * token, and `setDraft(stored.text)` on the way through, which threw away whatever
     * the person had typed into Memory without saying so.
     */
  }, [
    agent.settings,
    agent.memory,
    agent.setupReport,
    agent.listPlugins,
    agent.listChannels,
  ]);

  const test = async (): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    try {
      const next = await agent.testModel(url);
      setStatus(next);
      setReport(await agent.setupReport());
      setDocument(await agent.settings());
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const save = async (
    patch: Parameters<Agent['saveSettings']>[0],
  ): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    setSaved(undefined);
    try {
      setDocument(await agent.saveSettings(patch));
      setSaved('Saved.');
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const budgets = document?.budgets ?? {};
  const theme = document?.theme ?? 'system';
  const modes = report?.profile?.modes ?? {};
  const mode = document?.samplingMode ?? report?.profile?.defaultMode ?? '';
  const mainBot = agent.bots.find((bot) => bot.id === 'moss') ?? agent.bots.find((bot) => bot.isMain);

  /*
   * The plugin toggle only mounts a plugin. A bot can use its tools only when its own
   * `enabledPlugins` names it, so this is the one-click way to grant that from Settings
   * without opening the Bot inspector for every bot.
   */
  const grantPlugin = async (
    pluginName: string,
    target: 'main' | 'all',
  ): Promise<void> => {
    setBusy(true);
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
      const label =
        target === 'main' ? (mainBot?.name ?? 'Moss') : 'all bots';
      setSaved(`Enabled ${pluginName} for ${label}.`);
      setGrantConfirm(undefined);
    } catch (error) {
      setProblem(String((error as Error).message));
    } finally {
      setBusy(false);
    }
  };

  /*
   * Saves the search endpoint into the same preference the JSON disclosure writes, so the
   * two halves of one plugin's configuration cannot disagree: the field is merged into the
   * parsed draft rather than replacing it, and an emptied field removes the key so the
   * bundled page comes back.
   */
  const saveSearchEndpoint = async (plugin: PluginSummary): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    setSaved(undefined);
    try {
      const typed = searchEndpoints[plugin.key] ?? '';
      const invalid = searchEndpointError(typed);
      if (invalid !== undefined) {
        setProblem(invalid);
        return;
      }
      const draft = pluginConfigDrafts[plugin.key] ?? '{}';
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(draft) as Record<string, unknown>;
      } catch {
        setProblem(
          `The ${plugin.name} JSON below is not valid JSON, so the endpoint was not saved.`,
        );
        return;
      }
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
      setPluginConfigDrafts((prev) => ({
        ...prev,
        [plugin.key]: JSON.stringify(next, null, 2),
      }));
      setSaved(
        typed.trim() === ''
          ? `Search endpoint cleared; ${plugin.name} will use the bundled search page.`
          : `Search endpoint saved for ${plugin.name}.`,
      );
    } catch (error) {
      setProblem(String((error as Error).message));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      className="sheet-dialog"
      ref={sheet}
      aria-labelledby="settings-title"
      {...({closedby: 'any'} as Record<string, string>)}
    >
      <div className="sheet">
        <div className="sheet-head">
          <h2 id="settings-title">Settings</h2>
          <button type="button" className="button-quiet" onClick={onClose}>
            Close
          </button>
        </div>

        <nav className="settings-nav" aria-label="Settings sections">
          <a href="#settings-section-appearance">Appearance</a>
          <a href="#settings-section-model">Models</a>
          <a href="#settings-section-turns">Budgets</a>
          <a href="#settings-section-memory">Memory</a>
          <a href="#settings-section-spaces">Spaces</a>
          <a href="#settings-section-plugins">Plugins</a>
        </nav>

        {problem === undefined ? null : (
          <p className="status-bad" role="alert">
            {problem}
          </p>
        )}

        <section className="group" id="settings-section-appearance">
          <h3 id="settings-appearance">Appearance</h3>
          <p className="group-note">
            Light, dark, or whatever this computer is set to. The window changes as
            soon as you choose, and remembers it the next time it opens.
          </p>
          {/*
            * Three radios rather than three buttons: one of them is always chosen, the
            * arrow keys walk the group, and a screen reader says which is which. The
            * pill is the label, so the ring has to be drawn on the label too — the
            * input itself is clipped, and a ring on an invisible box is no ring.
            */}
          <fieldset className="appearance-choice" aria-labelledby="settings-appearance">
            {THEMES.map((choice) => (
              <label key={choice.value} className="appearance-option">
                <input
                  type="radio"
                  name="theme"
                  value={choice.value}
                  checked={theme === choice.value}
                  onChange={() => {
                    void save({theme: choice.value});
                  }}
                />
                <span>{choice.label}</span>
              </label>
            ))}
          </fieldset>
        </section>

        <section className="group" id="settings-section-model">
          <h3>Model server</h3>
          <p className="group-note">
            The app does not start or download a model. Point it at the server
            you run — llama.cpp on port 8080 by default — and it reads back the
            model and the context window from there.
          </p>

          <label className="field">
            <span>Address</span>
            <input
              className="field-input"
              value={url}
              spellCheck={false}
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
              disabled={busy}
              onClick={() => {
                void test();
              }}
            >
              {busy ? 'Checking…' : 'Test connection'}
            </button>
            {agent.info?.scripted === true ? (
              <span className="status-quiet">
                This build answers with the scripted turn, so nothing is sent to
                that server. The address is still saved and still tested.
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

          {report === undefined ? null : <Setup report={report} />}

          <div className="setup">
            <h3>Model endpoints</h3>
            <p className="group-note">
              Add extra OpenAI-compatible servers (another local port, Ollama,
              or a remote server) so specialist bots can route to different
              models. Reference keys as <code>env:VAR_NAME</code> or paste a
              key to store it encrypted in your OS keychain.
            </p>
            {(document?.endpoints ?? []).length > 0 ? (
              <ul className="space-plain">
                {(document?.endpoints ?? []).map((ep) => {
                  const isDefault =
                    ep.id ===
                    (document?.defaultEndpointId ??
                      document?.endpoints?.[0]?.id);
                  return (
                    <li key={ep.id}>
                      <span className="space-plain-name">
                        {ep.name}
                        {isDefault ? (
                          <span className="status-quiet"> · default</span>
                        ) : null}
                        {ep.model !== undefined ? (
                          <span className="status-quiet"> · {ep.model}</span>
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
                          aria-label={`Test ${ep.name}`}
                          onClick={() => {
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
                              });
                          }}
                        >
                          Test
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
                                  .then((res) => {
                                    setDocument(res.settings);
                                    setUrl(res.settings.modelUrl);
                                    setStatus(res.status);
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
                                  .then(setDocument);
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
                  className="field-input"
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
                  className="field-input"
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
                <input
                  className="field-input"
                  type="password"
                  value={epAuth}
                  placeholder="env:OPENAI_API_KEY"
                  autoComplete="off"
                  onChange={(event) => {
                    setEpAuth(event.target.value);
                  }}
                />
              </label>
              <label className="field">
                <span>Slots</span>
                <input
                  className="field-input"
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
                className="button-quiet"
                disabled={
                  busy || epName.trim().length === 0 || epUrl.trim().length === 0
                }
                onClick={() => {
                  const trimmedAuth = epAuth.trim();
                  const isEnv = trimmedAuth.startsWith('env:');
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
                      maxConcurrent: Math.max(1, Math.min(8, Number(epSlots) || 1)),
                    })
                    .then((nextDoc) => {
                      setDocument(nextDoc);
                      setEpName('');
                      setEpUrl('');
                      setEpModel('');
                      setEpAuth('');
                      setEpSlots('1');
                      setSaved('Endpoint saved.');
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
        </section>

        <section className="group" id="settings-section-turns">
          <h3>Each turn</h3>
          <p className="group-note">
            How the model is asked to sample, and what a turn may spend. A turn
            reads these when it starts, so a change applies to the next one
            rather than the one already running.
          </p>

          <label className="field">
            <span>Sampling</span>
            <select
              className="field-input"
              value={mode}
              disabled={Object.keys(modes).length === 0}
              onChange={(event) => {
                void save({samplingMode: event.target.value});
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

          <div className="field-row">
            <NumberField
              label="Model steps"
              hint="How many times one turn may go back to the model."
              value={budgets.maxSteps}
              fallback={12}
              min={1}
              max={40}
              onSave={(maxSteps) => {
                void save({budgets: {maxSteps}});
              }}
            />
            <NumberField
              label="Tool calls"
              hint="How many calls one turn may make in total."
              value={budgets.maxToolCalls}
              fallback={16}
              min={0}
              max={64}
              onSave={(maxToolCalls) => {
                void save({budgets: {maxToolCalls}});
              }}
            />
            <NumberField
              label="Turn timeout"
              hint="Seconds before a turn is stopped as too slow."
              value={
                budgets.timeoutMs === undefined
                  ? undefined
                  : Math.round(budgets.timeoutMs / 1000)
              }
              fallback={300}
              min={30}
              max={1800}
              onSave={(seconds) => {
                void save({budgets: {timeoutMs: seconds * 1000}});
              }}
            />
          </div>
        </section>

        <section className="group" id="settings-section-memory">
          <h3 id="settings-memory">Memory</h3>
          <p className="group-note">
            Everything here goes into every prompt, so it is facts rather than
            notes. The app adds to it as you talk; you can correct it here at
            any time.
          </p>
          {/* Named by its own heading rather than a second visible label, which would
              be the word "Memory" twice in a row. */}
          <textarea
            className="field-area"
            aria-labelledby="settings-memory"
            value={draft}
            spellCheck={false}
            rows={8}
            onChange={(event) => {
              setDraft(event.target.value);
            }}
          />
          <div className="sheet-actions">
            <button
              type="button"
              className="button-primary"
              disabled={saving}
              onClick={() => {
                void (async () => {
                  setSaving(true);
                  setProblem(undefined);
                  setSaved(undefined);
                  try {
                    const stored = await agent.saveMemory(draft);
                    setDraft(stored.text);
                    setSaved('Saved.');
                  } catch (error) {
                    setProblem((error as Error).message);
                  } finally {
                    setSaving(false);
                  }
                })();
              }}
            >
              Save memory
            </button>
            {memory === undefined ? null : (
              <span className="status-quiet">{memory.path}</span>
            )}
          </div>
        </section>

        <section className="group" id="settings-section-spaces">
          <h3>Spaces</h3>
          <p className="group-note">
            Every file tool is confined to the folder a conversation is working
            in. A path that leaves it is refused, and that refusal is an answer
            rather than something to work around. Forgetting a folder here takes
            it out of the list; nothing on disk is removed.
          </p>

          {agent.spaces.spaces.length === 0 ? (
            <p className="group-note">
              No folder added yet, so a turn has no file tools at all.
            </p>
          ) : (
            <ul className="space-plain">
              {agent.spaces.spaces.map((space) => (
                <li key={space.id}>
                  <span className="space-plain-name">
                    {space.name}
                    {space.id === agent.spaces.activeId ? (
                      <span className="status-quiet"> · the one in use</span>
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
              className="button-quiet"
              onClick={() => {
                void agent.addSpace();
              }}
            >
              Add a folder
            </button>
          </div>
        </section>

        <section className="group" id="settings-section-plugins">
          <h3>Plugins</h3>
          <p className="group-note">
            Plugins add tools, prompt extensions, model profiles, or external
            chat bridges using a lightweight <code>apply(ctx)</code> contract.
            Toggling one unwinds its registrations live without restarting.
            Space-local plugins stay disabled until you approve them.
          </p>

          {pluginList === undefined || pluginList.plugins.length === 0 ? (
            <p className="group-note">
              No plugins installed yet. Drop a folder with{' '}
              <code>moss-plugin.json</code> into{' '}
              <code>{pluginList?.pluginsDir ?? 'plugins/'}</code> and click
              Reload.
            </p>
          ) : (
            <ul className="space-plain">
              {pluginList.plugins.map((plugin) => {
                const botCount = botsUsingPlugin(agent.bots, plugin.name);
                const mainHas =
                  mainBot !== undefined &&
                  mainBot.enabledPlugins.includes(plugin.name);
                const missingAny = agent.bots.some(
                  (bot) => !bot.enabledPlugins.includes(plugin.name),
                );
                const confirmTarget =
                  grantConfirm?.key === plugin.key
                    ? grantConfirm.target
                    : undefined;
                const pluginRef =
                  plugin.path === undefined
                    ? plugin.name
                    : `${plugin.name} (${plugin.path})`;
                const isConfigurable =
                  plugin.name === 'plugin-web' ||
                  plugin.name === 'plugin-mcp' ||
                  plugin.name === 'plugin-schedules';
                const enabling =
                  plugin.requiresApproval && !plugin.approved;
                /* A changed space-local entry file needs approval again, even if the old pref was enabled. */
                const showingEnabled = plugin.enabled && !enabling;
                const actionLabel = pluginActionLabel(plugin);
                const modifiedNotice = pluginModifiedNotice(plugin);
                return (
                  <li key={plugin.key}>
                    <span className="space-plain-name">
                      {plugin.name}
                      {plugin.version === undefined ? null : (
                        <span className="status-quiet"> v{plugin.version}</span>
                      )}
                      <span className="status-quiet">
                        {' '}
                        · {plugin.origin} · {plugin.state}
                      </span>
                    </span>
                    <span className="space-plain-path">
                      {plugin.path === undefined ? '' : `${plugin.path} · `}
                      {plugin.error ??
                        plugin.description ??
                        (plugin.tools.length > 0
                          ? `Tools: ${plugin.tools.join(', ')}`
                          : 'No description')}
                    </span>
                    {modifiedNotice === undefined ? null : (
                      <p className="plugin-modified-note" role="status">
                        {modifiedNotice}
                      </p>
                    )}
                    <div className="plugin-row-actions">
                      <button
                        type="button"
                        className={
                          showingEnabled ? 'button-quiet' : 'button-primary'
                        }
                        aria-label={`${actionLabel} ${pluginRef}`}
                        onClick={() => {
                          void agent
                            .setPluginEnabled({
                              name: plugin.name,
                              key: plugin.key,
                              enabled: !showingEnabled,
                              ...(enabling ? {approve: true} : {}),
                            })
                            .then(async (nextList) => {
                              setPluginList(nextList);
                              setChannelsState(await agent.listChannels());
                              setGrantConfirm(undefined);
                            })
                            .catch((err: unknown) => {
                              setProblem(String((err as Error).message));
                            });
                        }}
                      >
                        {actionLabel}
                      </button>
                    </div>
                    <div className="plugin-row-bots">
                      <span className="status-quiet">
                        {botCount === 0
                          ? 'Enabled for 0 bots'
                          : `Enabled for ${String(botCount)} bot${botCount === 1 ? '' : 's'}`}
                        {showingEnabled && botCount === 0
                          ? ' — no bot can use its tools until it is enabled for one.'
                          : ''}
                      </span>
                      {showingEnabled && confirmTarget !== undefined ? (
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
                            ? Its tools become available on their next turn.
                          </span>
                          <button
                            type="button"
                            className="button-primary"
                            disabled={busy}
                            onClick={() => {
                              void grantPlugin(plugin.name, confirmTarget);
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
                      ) : showingEnabled ? (
                        <>
                          {mainBot !== undefined && !mainHas ? (
                            <button
                              type="button"
                              className="button-quiet"
                              disabled={busy}
                              aria-label={`Enable for ${mainBot.name}: ${pluginRef}`}
                              onClick={() => {
                                setGrantConfirm({key: plugin.key, target: 'main'});
                              }}
                            >
                              Enable for {mainBot.name}
                            </button>
                          ) : null}
                          {missingAny ? (
                            <button
                              type="button"
                              className="button-quiet"
                              disabled={busy}
                              aria-label={`Enable for all bots: ${pluginRef}`}
                              onClick={() => {
                                setGrantConfirm({key: plugin.key, target: 'all'});
                              }}
                            >
                              Enable for all bots
                            </button>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                    {plugin.name === 'plugin-web' ? (
                      <div className="plugin-search">
                        <label className="field">
                          <span>Search endpoint</span>
                          <input
                            className="field-input"
                            value={searchEndpoints[plugin.key] ?? ''}
                            spellCheck={false}
                            placeholder="https://your-searxng/search?q={query}&format=json"
                            aria-label={`Search endpoint for ${pluginRef}`}
                            aria-describedby={`search-help-${plugin.key}`}
                            onChange={(event) => {
                              const value = event.target.value;
                              setSearchEndpoints((prev) => ({
                                ...prev,
                                [plugin.key]: value,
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
                        <p className="group-note" id={`search-help-${plugin.key}`}>
                          Leave this empty and a search reads DuckDuckGo&rsquo;s
                          public HTML page, which answers this app with a bot
                          challenge rather than results — a search then says it
                          was blocked instead of that nothing matched. An
                          endpoint that answers JSON is what makes searching
                          work: a SearXNG instance at{' '}
                          <code>/search?q=&#123;query&#125;&amp;format=json</code>{' '}
                          needs no configuration beyond this field.
                        </p>
                        <button
                          type="button"
                          className="button-quiet"
                          disabled={busy}
                          aria-label={`Save search endpoint for ${pluginRef}`}
                          onClick={() => {
                            void saveSearchEndpoint(plugin);
                          }}
                        >
                          Save search endpoint
                        </button>
                      </div>
                    ) : null}
                    {isConfigurable ? (
                      <details className="plugin-config-disclosure">
                        <summary>Configure {plugin.name} JSON</summary>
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
                        <button
                          type="button"
                          className="button-quiet"
                          onClick={() => {
                            setProblem(undefined);
                            setSaved(undefined);
                            try {
                              const parsed = JSON.parse(
                                pluginConfigDrafts[plugin.key] ?? '{}',
                              ) as Record<string, unknown>;
                              void agent
                                .setPluginEnabled({
                                  name: plugin.name,
                                  key: plugin.key,
                                  enabled: plugin.enabled,
                                  config: parsed,
                                })
                                .then((nextList) => {
                                  setPluginList(nextList);
                                  setSaved(
                                    `Saved config for ${plugin.name}.`,
                                  );
                                })
                                .catch((err: unknown) => {
                                  setProblem(String((err as Error).message));
                                });
                            } catch {
                              setProblem(
                                `Configuration for ${plugin.name} must be valid JSON.`,
                              );
                            }
                          }}
                        >
                          Save config
                        </button>
                      </details>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          {pluginList?.plugins.some(
            (p) => p.name === 'plugin-discord' && p.enabled,
          ) ? (
            <div className="discord-panel">
              <h4>Discord bridge (deny-by-default pairing)</h4>
              <p className="group-note">
                Bot token is stored encrypted in your OS keychain (never in{' '}
                <code>settings.json</code>). Only listed Discord user IDs can
                reach your local bots.
              </p>
              {(() => {
                const discordAdapter = channelsState?.adapters.find(
                  (adapter) => adapter.type === 'discord',
                );
                if (discordAdapter === undefined) {
                  return null;
                }
                const status = discordAdapter.status;
                return (
                  <p className="status-quiet" role="status">
                    Bridge:{' '}
                    {status?.state ??
                      (discordAdapter.running ? 'running' : 'stopped')}
                    {status?.attempts !== undefined && status.attempts > 0
                      ? ` · attempt ${String(status.attempts)}`
                      : ''}
                    {status?.lastError === undefined
                      ? ''
                      : ` · ${status.lastError}`}
                  </p>
                );
              })()}
              <label className="field">
                <span>
                  Discord bot token{' '}
                  {channelsState?.discordTokenSaved ? (
                    <em className="status-quiet">(saved in keychain)</em>
                  ) : (
                    <em className="status-quiet">
                      (or set DISCORD_BOT_TOKEN env var)
                    </em>
                  )}
                </span>
                <input
                  type="password"
                  className="field-input"
                  value={discordToken}
                  placeholder="Paste Discord bot token to save in OS keychain"
                  onChange={(event) => {
                    setDiscordToken(event.target.value);
                  }}
                />
              </label>

              {(channelsState?.bindings ?? []).filter(
                (b) => b.channelType === 'discord',
              ).length > 0 ? (
                <ul className="space-plain">
                  {(channelsState?.bindings ?? [])
                    .filter((b) => b.channelType === 'discord')
                    .map((binding) => (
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
                          onClick={() => {
                            const next = (channelsState?.bindings ?? []).filter(
                              (b) => b.id !== binding.id,
                            );
                            void agent
                              .saveChannels({bindings: next})
                              .then(setChannelsState)
                              .catch((err: unknown) => {
                                setProblem(String((err as Error).message));
                              });
                          }}
                        >
                          Remove
                        </button>
                      </li>
                    ))}
                </ul>
              ) : null}

              <div className="field-row">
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
                  <span>Allowed Discord user IDs (comma-separated)</span>
                  <input
                    className="field-input"
                    value={discordSenderIds}
                    placeholder="e.g. 123456789012345678"
                    onChange={(event) => {
                      setDiscordSenderIds(event.target.value);
                    }}
                  />
                </label>
                <label className="field">
                  <span>Optional channel IDs</span>
                  <input
                    className="field-input"
                    value={discordChannelIds}
                    placeholder="Leave blank for any paired DM/channel"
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
                  onClick={() => {
                    setProblem(undefined);
                    setSaved(undefined);
                    const senders = discordSenderIds
                      .split(',')
                      .map((s) => s.trim())
                      .filter((s) => s.length > 0);
                    const chans = discordChannelIds
                      .split(',')
                      .map((s) => s.trim())
                      .filter((s) => s.length > 0);
                    const existing = channelsState?.bindings ?? [];
                    const nextBindings: ChannelBinding[] =
                      senders.length > 0
                        ? [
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
                          ]
                        : existing;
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
                        setSaved('Discord settings saved.');
                      })
                      .catch((err: unknown) => {
                        setProblem(String((err as Error).message));
                      });
                  }}
                >
                  Save Discord pairing
                </button>
              </div>
            </div>
          ) : null}

          <div className="sheet-actions">
            <button
              type="button"
              className="button-quiet"
              onClick={() => {
                void agent
                  .reloadPlugins()
                  .then(setPluginList)
                  .catch((err: unknown) => {
                    setProblem(String((err as Error).message));
                  });
              }}
            >
              Reload plugins
            </button>
            {pluginList === undefined ? null : (
              <span className="status-quiet">{pluginList.pluginsDir}</span>
            )}
          </div>
        </section>

        {saved === undefined ? null : (
          <p className="status-quiet" role="status">
            {saved}
          </p>
        )}

        {/*
         * The build, where somebody looks for it when they are about to describe a bug.
         * It was a chip in the header: the one place with no room, carrying the one fact
         * nobody reads while working.
         */}
        <p className="sheet-version">
          Moss Agent, core {agent.info?.coreVersion ?? 'unknown'}
        </p>
      </div>
    </dialog>
  );
}

/**
 * One number, saved when it changes.
 *
 * It keeps its own draft so a half-typed value is not written, and it shows the
 * default it is falling back to rather than an empty box — a blank field reads as
 * "zero" and means "unchanged".
 */
function NumberField({
  label,
  hint,
  value,
  fallback,
  min,
  max,
  onSave,
}: {
  label: string;
  hint: string;
  value: number | undefined;
  fallback: number;
  min: number;
  max: number;
  onSave: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value ?? fallback));
  useEffect(() => {
    setDraft(String(value ?? fallback));
  }, [value, fallback]);

  return (
    <label className="field">
      <span>{label}</span>
      <input
        className="field-input"
        type="number"
        min={min}
        max={max}
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
        }}
        onBlur={() => {
          const parsed = Number(draft);
          if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
            // Back to the stored value rather than a number the app would refuse.
            setDraft(String(value ?? fallback));
            return;
          }
          if (parsed !== value) {
            onSave(parsed);
          }
        }}
      />
      <span className="field-hint">{hint}</span>
    </label>
  );
}

/**
 * What is wrong, and who fixes it.
 *
 * Drawn in the order the report came in, which is worst first: somebody who opens this
 * card has a reason, and should not read three green lines before the sentence that
 * matters. The order is the report's rather than this component's because it is the
 * report that is tested — a card that re-sorted would be a second copy of the rule,
 * and the copy that drifts is the one nobody runs.
 */
function Setup({report}: {report: SetupReport}) {
  return (
    <div className="setup">
      <h3>This server</h3>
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

      {/*
       * Drawn whether or not anything answered. The command used to live inside the
       * matched-profile block, which is the block a fresh install cannot draw — so
       * the one window that needed a launch line had none.
       */}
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
}
