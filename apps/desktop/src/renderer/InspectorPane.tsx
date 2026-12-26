import {useEffect, useRef, useState} from 'react';
import type {KeyboardEvent as ReactKeyboardEvent} from 'react';

import type {
  BotProfile,
  PermissionPreset,
  PluginSummary,
  SamplingMode,
  Settings,
} from '@moss/core';

import {FilesPane} from './FilesPane';
import type {Agent} from './useAgent';

type InspectorTab = 'files' | 'bot' | 'activity';

/**
 * Right-hand tabbed inspector: `Files` (Space tree), `Bot` / `Room` (white-box
 * profile & memory editor), and `Activity` (checkpoints & delegated handoffs).
 */
export function InspectorPane({
  agent,
  refreshKey = 0,
  onMentionFile,
}: {
  agent: Agent;
  refreshKey?: number;
  onMentionFile?: (relativePath: string) => void;
}) {
  const [tab, setTab] = useState<InspectorTab>('files');
  const tabRefs = useRef<
    Partial<Record<InspectorTab, HTMLButtonElement | null>>
  >({});
  const activeSession = agent.sessions.find((s) => s.id === agent.selectedId);
  const isRoom = activeSession?.kind === 'room';
  const activeBot = agent.bots.find((bot) => bot.id === agent.shownBotId);

  const tabs: readonly InspectorTab[] = ['files', 'bot', 'activity'];

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const idx = tabs.indexOf(tab);
      const next =
        event.key === 'ArrowRight'
          ? (idx + 1) % tabs.length
          : (idx - 1 + tabs.length) % tabs.length;
      const nextTab = tabs[next] ?? 'files';
      setTab(nextTab);
      tabRefs.current[nextTab]?.focus();
    }
  };

  return (
    <div className="inspector">
      <div
        className="inspector-tabs"
        role="tablist"
        aria-label="Workspace inspector"
        onKeyDown={onTabKeyDown}
      >
        <button
          ref={(el) => {
            tabRefs.current.files = el;
          }}
          type="button"
          role="tab"
          id="tab-files"
          aria-selected={tab === 'files'}
          aria-controls="panel-files"
          tabIndex={tab === 'files' ? 0 : -1}
          className={
            tab === 'files' ? 'inspector-tab is-active' : 'inspector-tab'
          }
          onClick={() => {
            setTab('files');
          }}
        >
          Files
        </button>
        <button
          ref={(el) => {
            tabRefs.current.bot = el;
          }}
          type="button"
          role="tab"
          id="tab-bot"
          aria-selected={tab === 'bot'}
          aria-controls="panel-bot"
          tabIndex={tab === 'bot' ? 0 : -1}
          className={
            tab === 'bot' ? 'inspector-tab is-active' : 'inspector-tab'
          }
          onClick={() => {
            setTab('bot');
          }}
        >
          {isRoom ? 'Room' : (activeBot?.name ?? 'Bot')}
        </button>
        <button
          ref={(el) => {
            tabRefs.current.activity = el;
          }}
          type="button"
          role="tab"
          id="tab-activity"
          aria-selected={tab === 'activity'}
          aria-controls="panel-activity"
          tabIndex={tab === 'activity' ? 0 : -1}
          className={
            tab === 'activity' ? 'inspector-tab is-active' : 'inspector-tab'
          }
          onClick={() => {
            setTab('activity');
          }}
        >
          Activity
        </button>
      </div>

      {tab === 'files' ? (
        <div
          id="panel-files"
          role="tabpanel"
          aria-labelledby="tab-files"
          className="inspector-panel"
        >
          <FilesPane agent={agent} onMentionFile={onMentionFile} />
        </div>
      ) : tab === 'activity' ? (
        <div
          id="panel-activity"
          role="tabpanel"
          aria-labelledby="tab-activity"
          className="inspector-panel inspector-scroll"
        >
          <ActivityPanel agent={agent} />
        </div>
      ) : (
        <div
          id="panel-bot"
          role="tabpanel"
          aria-labelledby="tab-bot"
          className="inspector-panel inspector-scroll"
        >
          {isRoom && activeSession !== undefined ? (
            <RoomPanel
              key={activeSession.id}
              agent={agent}
              sessionId={activeSession.id}
              memberBotIds={activeSession.memberBotIds ?? []}
              leadBotId={activeSession.leadBotId}
            />
          ) : activeBot === undefined ? (
            <p className="empty">Loading bot profile…</p>
          ) : (
            <BotPanel
              key={activeBot.id}
              agent={agent}
              bot={activeBot}
              refreshKey={refreshKey}
            />
          )}
        </div>
      )}
    </div>
  );
}

function RoomPanel({
  agent,
  sessionId,
  memberBotIds,
  leadBotId,
}: {
  agent: Agent;
  sessionId: string;
  memberBotIds: readonly string[];
  leadBotId?: string;
}) {
  const [memDraft, setMemDraft] = useState('');
  const [memPath, setMemPath] = useState('');
  const [saved, setSaved] = useState<string>();
  const [errorNote, setErrorNote] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void agent.getRoomMemory(sessionId).then(
      (res) => {
        if (!cancelled) {
          setMemDraft(res.text);
          setMemPath(res.path);
        }
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [agent.getRoomMemory, sessionId]);

  return (
    <div className="bot-inspector">
      <h3 className="inspector-heading">Members</h3>
      <ul className="space-plain">
        {memberBotIds.map((id) => {
          const bot = agent.bots.find((b) => b.id === id);
          return (
            <li key={id}>
              <span className="space-plain-name">
                {bot?.name ?? id}
                {id === leadBotId ? (
                  <span className="status-quiet"> · lead</span>
                ) : null}
              </span>
              {bot !== undefined && bot.role.length > 0 ? (
                <span className="space-plain-path">{bot.role}</span>
              ) : null}
            </li>
          );
        })}
      </ul>

      <div className="bot-memory-section">
        <label className="field">
          <span>Shared room memory</span>
          <textarea
            className="field-area"
            rows={6}
            value={memDraft}
            placeholder="Shared notes visible to every bot in this room."
            spellCheck={false}
            onChange={(event) => {
              setMemDraft(event.target.value);
            }}
          />
        </label>
        <div className="sheet-actions">
          <button
            type="button"
            className="button-quiet"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setSaved(undefined);
              setErrorNote(undefined);
              void agent
                .setRoomMemory(sessionId, memDraft)
                .then((res) => {
                  setMemDraft(res.text);
                  setSaved('Room memory saved.');
                })
                .catch((error: unknown) => {
                  setErrorNote(
                    error instanceof Error ? error.message : String(error),
                  );
                })
                .finally(() => {
                  setBusy(false);
                });
            }}
          >
            Save room memory
          </button>
        </div>
        {memPath.length > 0 ? (
          <p className="status-quiet bot-mem-path" title={memPath}>
            {memPath}
          </p>
        ) : null}
        {saved === undefined ? null : (
          <p className="status-quiet" role="status">
            {saved}
          </p>
        )}
        {errorNote === undefined ? null : (
          <p className="status-bad" role="alert">
            {errorNote}
          </p>
        )}
      </div>
    </div>
  );
}

export function ActivityPanel({agent}: {agent: Agent}) {
  const [driftConfirm, setDriftConfirm] = useState<{
    checkpointId: string;
    message: string;
  }>();
  const [errorNote, setErrorNote] = useState<string>();
  const handoffs = agent.events.filter((e) => e.type === 'bot.handoff');
  const checkpoints = agent.events.filter(
    (e) => e.type === 'checkpoint.created',
  );
  const reverted = new Set(
    agent.events
      .filter((e) => e.type === 'checkpoint.reverted')
      .map((e) => e.checkpointId),
  );

  return (
    <div className="bot-inspector">
      <h3 className="inspector-heading">Delegated tasks</h3>
      {handoffs.length === 0 ? (
        <p className="status-quiet">No delegated tasks in this thread yet.</p>
      ) : (
        <ul className="space-plain">
          {handoffs.map((h) => (
            <li key={h.id}>
              <span className="space-plain-name">
                {h.toBotName} · {h.status}
              </span>
              <span className="space-plain-path">{h.task}</span>
              <button
                type="button"
                className="button-quiet"
                onClick={() => {
                  void agent.open(h.childSessionId);
                }}
              >
                Open
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="bot-memory-section">
        <h3 className="inspector-heading">File checkpoints</h3>
        {errorNote === undefined ? null : (
          <p className="status-bad" role="alert">
            {errorNote}
          </p>
        )}
        {checkpoints.length === 0 ? (
          <p className="status-quiet">No file checkpoints recorded yet.</p>
        ) : (
          <ul className="space-plain">
            {[...checkpoints].reverse().map((c) => {
              const undone = reverted.has(c.checkpointId);
              const confirming = driftConfirm?.checkpointId === c.checkpointId;
              return (
                <li key={c.id}>
                  <span className="space-plain-name">{c.tool}</span>
                  <span className="space-plain-path">{c.paths.join(', ')}</span>
                  {undone ? (
                    <span className="status-quiet">undone</span>
                  ) : (
                    <button
                      type="button"
                      className="button-quiet"
                      onClick={() => {
                        setErrorNote(undefined);
                        void agent
                          .undoCheckpoint(c.checkpointId)
                          .then((res) => {
                            if (!res.ok && res.drifted === true) {
                              setDriftConfirm({
                                checkpointId: c.checkpointId,
                                message:
                                  res.message ??
                                  'This file changed since the edit. Undo anyway?',
                              });
                            } else if (!res.ok && res.message !== undefined) {
                              setErrorNote(res.message);
                            }
                          })
                          .catch((error: unknown) => {
                            setErrorNote(
                              error instanceof Error
                                ? error.message
                                : String(error),
                            );
                          });
                      }}
                    >
                      Undo
                    </button>
                  )}
                  {confirming && driftConfirm !== undefined ? (
                    <div className="card" role="alert">
                      <p className="card-question">{driftConfirm.message}</p>
                      <div className="card-actions">
                        <button
                          type="button"
                          className="button-primary"
                          onClick={() => {
                            const targetId = driftConfirm.checkpointId;
                            setDriftConfirm(undefined);
                            void agent
                              .undoCheckpoint(targetId, true)
                              .then((res) => {
                                if (!res.ok && res.message !== undefined) {
                                  setErrorNote(res.message);
                                }
                              })
                              .catch((error: unknown) => {
                                setErrorNote(
                                  error instanceof Error
                                    ? error.message
                                    : String(error),
                                );
                              });
                          }}
                        >
                          Undo anyway
                        </button>
                        <button
                          type="button"
                          className="button-quiet"
                          onClick={() => {
                            setDriftConfirm(undefined);
                          }}
                        >
                          Keep current file
                        </button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

function BotPanel({
  agent,
  bot,
  refreshKey,
}: {
  agent: Agent;
  bot: BotProfile;
  refreshKey: number;
}) {
  const [name, setName] = useState(bot.name);
  const [role, setRole] = useState(bot.role);
  const [instructions, setInstructions] = useState(bot.instructions);
  const [preset, setPreset] = useState<PermissionPreset>(bot.permissionPreset);
  const [endpointId, setEndpointId] = useState(bot.endpointId ?? '');
  const [samplingMode, setSamplingMode] = useState(bot.samplingMode ?? '');
  const [profileModes, setProfileModes] = useState<
    Readonly<Record<string, SamplingMode>>
  >({});
  const [enabledPlugins, setEnabledPlugins] = useState<string[]>(
    bot.enabledPlugins ?? [],
  );
  const [availablePlugins, setAvailablePlugins] = useState<PluginSummary[]>([]);
  const [memDraft, setMemDraft] = useState('');
  const [memPath, setMemPath] = useState('');
  const [settingsDoc, setSettingsDoc] = useState<Settings>();
  const [savedNote, setSavedNote] = useState<string>();
  const [errorNote, setErrorNote] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      agent.getBotMemory(bot.id),
      agent.settings(),
      agent.listPlugins(),
      agent.setupReport().catch(() => undefined),
    ]).then(
      ([mem, doc, plugs, report]) => {
        if (cancelled) return;
        setMemDraft(mem.text);
        setMemPath(mem.path);
        setSettingsDoc(doc);
        setProfileModes(report?.profile?.modes ?? {});
        setAvailablePlugins(
          plugs.plugins.filter(
            (p) =>
              p.enabled &&
              p.name !== 'plugin-discord' &&
              p.name !== 'plugin-schedules',
          ),
        );
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [
    agent.getBotMemory,
    agent.settings,
    agent.listPlugins,
    agent.setupReport,
    bot.id,
    refreshKey,
  ]);

  const saveProfile = async (): Promise<void> => {
    setBusy(true);
    setSavedNote(undefined);
    setErrorNote(undefined);
    try {
      await agent.updateBot(bot.id, {
        name,
        role,
        instructions,
        permissionPreset: preset,
        endpointId,
        samplingMode,
        enabledPlugins,
      });
      setSavedNote('Bot profile saved.');
    } catch (error) {
      setErrorNote(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const saveMemory = async (): Promise<void> => {
    setBusy(true);
    setSavedNote(undefined);
    setErrorNote(undefined);
    try {
      const stored = await agent.setBotMemory(bot.id, memDraft);
      setMemDraft(stored.text);
      setSavedNote('Bot memory saved.');
    } catch (error) {
      setErrorNote(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const endpoints = settingsDoc?.endpoints ?? [];

  return (
    <div className="bot-inspector">
      <div className="bot-inspector-head">
        <span
          className={`bot-dot bot-color-${bot.avatar.color}`}
          aria-hidden="true"
        >
          {bot.avatar.glyph}
        </span>
        <div>
          <strong className="bot-inspector-name">{bot.name}</strong>
          <span className="bot-inspector-role">
            {bot.isMain ? 'Main coordinator' : 'Specialist'}
          </span>
        </div>
      </div>

      <label className="field">
        <span>Name</span>
        <input
          className="field-input"
          value={name}
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
      </label>

      <label className="field">
        <span>Role</span>
        <input
          className="field-input"
          value={role}
          onChange={(event) => {
            setRole(event.target.value);
          }}
        />
      </label>

      <label className="field">
        <span>Permissions</span>
        <select
          className="field-input"
          value={preset}
          onChange={(event) => {
            setPreset(event.target.value as PermissionPreset);
          }}
        >
          <option value="read-only">Read-only</option>
          <option value="ask-writes">Ask before edits</option>
          <option value="workspace-auto">Auto-edit inside Space</option>
        </select>
      </label>

      {endpoints.length > 0 ? (
        <label className="field">
          <span>Model endpoint</span>
          <select
            className="field-input"
            value={endpointId}
            onChange={(event) => {
              setEndpointId(event.target.value);
            }}
          >
            <option value="">Default endpoint</option>
            {endpoints.map((ep) => (
              <option key={ep.id} value={ep.id}>
                {ep.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {Object.keys(profileModes).length > 0 || samplingMode.length > 0 ? (
        <label className="field">
          <span>Sampling mode</span>
          <select
            className="field-input"
            value={samplingMode}
            onChange={(event) => {
              setSamplingMode(event.target.value);
            }}
          >
            <option value="">Inherit default</option>
            {Object.entries(profileModes).map(([key, entry]) => (
              <option key={key} value={key}>
                {entry.label}
              </option>
            ))}
            {samplingMode.length > 0 &&
            !Object.prototype.hasOwnProperty.call(
              profileModes,
              samplingMode,
            ) ? (
              <option value={samplingMode}>{samplingMode}</option>
            ) : null}
          </select>
        </label>
      ) : null}

      <label className="field">
        <span>Instructions</span>
        <textarea
          className="field-area"
          rows={5}
          value={instructions}
          onChange={(event) => {
            setInstructions(event.target.value);
          }}
        />
      </label>

      {availablePlugins.length > 0 ? (
        <fieldset className="field-fieldset">
          <legend>Enabled capability plugins</legend>
          <div className="plugin-toggle-list">
            {availablePlugins.map((plug) => {
              const checked = enabledPlugins.includes(plug.name);
              return (
                <label className="plugin-toggle-item" key={plug.name}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(event) => {
                      const on = event.target.checked;
                      setEnabledPlugins((prev) =>
                        on
                          ? prev.includes(plug.name)
                            ? prev
                            : [...prev, plug.name]
                          : prev.filter((n) => n !== plug.name),
                      );
                    }}
                  />
                  <span>{plug.name}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
      ) : null}

      <div className="sheet-actions">
        <button
          type="button"
          className="button-primary"
          disabled={busy || name.trim().length === 0}
          onClick={() => {
            void saveProfile();
          }}
        >
          Save bot
        </button>
        {bot.id === 'moss' ? null : (
          <button
            type="button"
            className="button-quiet"
            disabled={busy}
            onClick={() => {
              void agent.removeBot(bot.id);
            }}
          >
            Delete
          </button>
        )}
      </div>

      <div className="bot-memory-section">
        <label className="field">
          <span>Private memory</span>
          <textarea
            className="field-area"
            rows={5}
            value={memDraft}
            placeholder="Working notes private to this bot."
            spellCheck={false}
            onChange={(event) => {
              setMemDraft(event.target.value);
            }}
          />
        </label>
        <div className="sheet-actions">
          <button
            type="button"
            className="button-quiet"
            disabled={busy}
            onClick={() => {
              void saveMemory();
            }}
          >
            Save memory
          </button>
        </div>
        {memPath.length > 0 ? (
          <p className="status-quiet bot-mem-path" title={memPath}>
            {memPath}
          </p>
        ) : null}
      </div>

      {savedNote === undefined ? null : (
        <p className="status-quiet" role="status">
          {savedNote}
        </p>
      )}
      {errorNote === undefined ? null : (
        <p className="status-bad" role="alert">
          {errorNote}
        </p>
      )}
    </div>
  );
}
