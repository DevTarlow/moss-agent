import {useEffect, useState} from 'react';
import type {KeyboardEvent as ReactKeyboardEvent} from 'react';

import type {BotProfile, PermissionPreset, Settings} from '@moss/core';

import {FilesPane} from './FilesPane';
import type {Agent} from './useAgent';

type InspectorTab = 'files' | 'bot';

/**
 * Right-hand tabbed inspector: `Files` (Space tree) and `Bot` (white-box editor
 * for the active Bot's role, instructions, permissions, endpoint, and private memory).
 */
export function InspectorPane({agent}: {agent: Agent}) {
  const [tab, setTab] = useState<InspectorTab>('files');
  const activeBot = agent.bots.find((bot) => bot.id === agent.shownBotId);

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      setTab((prev) => (prev === 'files' ? 'bot' : 'files'));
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
          {activeBot?.name ?? 'Bot'}
        </button>
      </div>

      {tab === 'files' ? (
        <div
          id="panel-files"
          role="tabpanel"
          aria-labelledby="tab-files"
          className="inspector-panel"
        >
          <FilesPane agent={agent} />
        </div>
      ) : (
        <div
          id="panel-bot"
          role="tabpanel"
          aria-labelledby="tab-bot"
          className="inspector-panel inspector-scroll"
        >
          {activeBot === undefined ? (
            <p className="empty">Loading bot profile…</p>
          ) : (
            <BotPanel key={activeBot.id} agent={agent} bot={activeBot} />
          )}
        </div>
      )}
    </div>
  );
}

function BotPanel({agent, bot}: {agent: Agent; bot: BotProfile}) {
  const [name, setName] = useState(bot.name);
  const [role, setRole] = useState(bot.role);
  const [instructions, setInstructions] = useState(bot.instructions);
  const [preset, setPreset] = useState<PermissionPreset>(bot.permissionPreset);
  const [endpointId, setEndpointId] = useState(bot.endpointId ?? '');
  const [samplingMode, setSamplingMode] = useState(bot.samplingMode ?? '');
  const [memDraft, setMemDraft] = useState('');
  const [memPath, setMemPath] = useState('');
  const [settingsDoc, setSettingsDoc] = useState<Settings>();
  const [savedNote, setSavedNote] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([agent.getBotMemory(bot.id), agent.settings()]).then(
      ([mem, doc]) => {
        if (cancelled) return;
        setMemDraft(mem.text);
        setMemPath(mem.path);
        setSettingsDoc(doc);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [agent.getBotMemory, agent.settings, bot.id]);

  const saveProfile = async (): Promise<void> => {
    setBusy(true);
    setSavedNote(undefined);
    try {
      await agent.updateBot(bot.id, {
        name,
        role,
        instructions,
        permissionPreset: preset,
        endpointId,
        samplingMode,
      });
      setSavedNote('Bot profile saved.');
    } finally {
      setBusy(false);
    }
  };

  const saveMemory = async (): Promise<void> => {
    setBusy(true);
    setSavedNote(undefined);
    try {
      const stored = await agent.setBotMemory(bot.id, memDraft);
      setMemDraft(stored.text);
      setSavedNote('Bot memory saved.');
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
          <option value="thinking">Thinking</option>
          <option value="creative">Creative</option>
          <option value="direct">Direct</option>
        </select>
      </label>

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
    </div>
  );
}
