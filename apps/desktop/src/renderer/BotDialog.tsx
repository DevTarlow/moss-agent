import {useEffect, useRef, useState} from 'react';

import type {BotAccentColor, BotTemplate, PermissionPreset} from '@moss/core';

import type {Agent} from './useAgent';

const COLORS: readonly BotAccentColor[] = [
  'moss',
  'sky',
  'amber',
  'rose',
  'violet',
  'teal',
];

/**
 * Native modal dialog for creating a new specialist Bot.
 *
 * Uses `<dialog>` with `showModal()` and `closedby="any"` so focus trapping,
 * Escape dismissal, and focus restoration are handled by the browser platform.
 */
export function BotDialog({
  agent,
  onClose,
}: {
  agent: Agent;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [color, setColor] = useState<BotAccentColor>('sky');
  const [instructions, setInstructions] = useState('');
  const [permissionPreset, setPermissionPreset] =
    useState<PermissionPreset>('ask-writes');
  const [defaultSpaceId, setDefaultSpaceId] = useState('');
  const [samplingMode, setSamplingMode] = useState('');
  const [enabledPlugins, setEnabledPlugins] = useState<string[]>([
    'plugin-team',
  ]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });
  useEffect(() => {
    const node = dialogRef.current;
    if (node === null) {
      return;
    }
    node.showModal();
    const closed = (): void => {
      closeRef.current();
    };
    node.addEventListener('close', closed);

    // Fallback for engines without declarative `closedby="any"` support (e.g. WebKitGTK).
    const onBackdropClick = (event: MouseEvent): void => {
      if (event.target !== node) {
        return;
      }
      const rect = node.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) {
        node.close();
      }
    };
    const needsFallback = !('closedBy' in HTMLDialogElement.prototype);
    if (needsFallback) {
      node.addEventListener('click', onBackdropClick);
    }

    return () => {
      node.removeEventListener('close', closed);
      if (needsFallback) {
        node.removeEventListener('click', onBackdropClick);
      }
    };
  }, []);

  const applyTemplate = (tpl: BotTemplate): void => {
    setName(tpl.name);
    setRole(tpl.role);
    setColor(tpl.avatar.color);
    setInstructions(tpl.instructions);
    setPermissionPreset(tpl.permissionPreset);
    setSamplingMode(tpl.samplingMode ?? '');
    setEnabledPlugins(tpl.enabledPlugins);
  };

  const submit = async (): Promise<void> => {
    if (name.trim().length === 0) {
      setProblem('Give this bot a name.');
      return;
    }
    setBusy(true);
    setProblem(undefined);
    try {
      await agent.createBot({
        name: name.trim(),
        role: role.trim(),
        avatar: {
          glyph: name.trim().slice(0, 1).toUpperCase(),
          color,
        },
        instructions: instructions.trim(),
        permissionPreset,
        ...(defaultSpaceId.length === 0 ? {} : {defaultSpaceId}),
        ...(samplingMode.length === 0 ? {} : {samplingMode}),
        enabledPlugins,
      });
      onClose();
    } catch (error) {
      setProblem(String((error as Error).message));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      className="sheet-dialog"
      ref={dialogRef}
      aria-labelledby="new-bot-title"
      {...({closedby: 'any'} as Record<string, string>)}
    >
      <div className="sheet">
        <div className="sheet-head">
          <h2 id="new-bot-title">New specialist bot</h2>
          <button type="button" className="button-quiet" onClick={onClose}>
            Close
          </button>
        </div>

        {problem === undefined ? null : (
          <p className="status-bad" role="alert">
            {problem}
          </p>
        )}

        {agent.botTemplates.length > 0 ? (
          <section className="group">
            <h3>Start from a template</h3>
            <div className="template-grid">
              {agent.botTemplates.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className="template-card"
                  onClick={() => {
                    applyTemplate(tpl);
                  }}
                >
                  <span
                    className={`bot-dot bot-color-${tpl.avatar.color}`}
                    aria-hidden="true"
                  >
                    {tpl.avatar.glyph}
                  </span>
                  <span className="template-text">
                    <strong>{tpl.name}</strong>
                    <span>{tpl.role}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        <section className="group">
          <h3>Identity & permissions</h3>
          <div className="field-row">
            <label className="field">
              <span>Name</span>
              <input
                className="field-input"
                value={name}
                placeholder="Ada"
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
                placeholder="Code & Refactoring"
                onChange={(event) => {
                  setRole(event.target.value);
                }}
              />
            </label>
          </div>

          <div className="color-picker" role="group" aria-label="Accent color">
            {COLORS.map((swatch) => (
              <button
                key={swatch}
                type="button"
                className={
                  color === swatch
                    ? `color-swatch bot-color-${swatch} is-picked`
                    : `color-swatch bot-color-${swatch}`
                }
                aria-label={swatch}
                aria-pressed={color === swatch}
                onClick={() => {
                  setColor(swatch);
                }}
              />
            ))}
          </div>

          <div className="field-row">
            <label className="field">
              <span>Permissions</span>
              <select
                className="field-input"
                value={permissionPreset}
                onChange={(event) => {
                  setPermissionPreset(event.target.value as PermissionPreset);
                }}
              >
                <option value="read-only">Read-only (no edits)</option>
                <option value="ask-writes">Ask before edits (default)</option>
                <option value="workspace-auto">Auto-edit inside Space</option>
              </select>
            </label>
            <label className="field">
              <span>Default Space (optional)</span>
              <select
                className="field-input"
                value={defaultSpaceId}
                onChange={(event) => {
                  setDefaultSpaceId(event.target.value);
                }}
              >
                <option value="">Follow active Space</option>
                {agent.spaces.spaces.map((space) => (
                  <option key={space.id} value={space.id}>
                    {space.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="field">
            <span>Instructions</span>
            <textarea
              className="field-area"
              rows={5}
              value={instructions}
              placeholder="What this specialist focuses on, how it checks its work, and how it answers."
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
                void submit();
              }}
            >
              {busy ? 'Creating…' : 'Create bot'}
            </button>
          </div>
        </section>
      </div>
    </dialog>
  );
}
