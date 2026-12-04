/**
 * Plugins, as the one Settings screen draws them.
 *
 * A plugin is a folder with a `marimo-plugin.json`; the card lists what is
 * there, switches one on, and asks for what its manifest says it needs. The app
 * never runs plugin code inside itself — each enabled plugin is a child process
 * the runtime starts and stops — so the card's job is the three decisions and
 * the configuration, not an editor.
 *
 * The three switches are separate on purpose: whether it runs, whether its tools
 * skip the approval card, and whether it may ask the assistant a question. They
 * are not one "trust" switch, because a plugin can be useful without either of
 * the last two.
 */
import {useCallback, useEffect, useState} from 'react';

import type {PluginView, PluginsState} from '@marimo/protocol';

import {describe} from '../describe.js';
import {SettingsSection} from './SettingsSection.js';

export function Plugins({
  opened,
  onToggle,
  encryptionAvailable,
}: {
  opened: ReadonlySet<string>;
  onToggle: (title: string, expanded: boolean) => void;
  encryptionAvailable: boolean;
}): React.JSX.Element {
  const [state, setState] = useState<PluginsState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      setState(await window.marimo.call('plugins.list', {}));
      setProblem(null);
    } catch (failure) {
      setProblem(describe(failure));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (
    key: string,
    action: () => Promise<PluginsState>,
  ): Promise<void> => {
    setBusy(key);
    setNote(null);
    try {
      setState(await action());
    } catch (failure) {
      setProblem(describe(failure));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsSection title="Plugins" opened={opened} onToggle={onToggle}>
      <p className="settings-muted">
        A plugin is a folder with a <code>marimo-plugin.json</code> in it, holding
        tools this app can call. It runs as its own process while the app is
        open, never inside the app, and it is stopped when you switch it off or
        quit. Its tools ask before they run unless you trust the plugin. The
        background job runner never starts one.
      </p>

      {problem !== null && <p className="settings-problem">{problem}</p>}
      {note !== null && <p className="settings-muted">{note}</p>}

      <div className="settings-row">
        <button
          type="button"
          className="button button-quiet button-small"
          disabled={state === null}
          onClick={() => {
            void window.marimo.call('plugins.openFolder', {name: 'plugins'});
          }}
        >
          Open the plugins folder
        </button>
        <span className="settings-muted">
          {state?.folder ?? 'Reading the folder…'}
        </span>
      </div>

      {state === null ? (
        <p className="settings-muted">Reading the plugins…</p>
      ) : state.plugins.length === 0 ? (
        <p className="settings-muted">
          No plugins are installed. Put a folder here with a{' '}
          <code>marimo-plugin.json</code>, then reopen Settings. A plugin made
          with the Discord example shows what a manifest looks like.
        </p>
      ) : (
        state.plugins.map((plugin) => (
          <PluginCard
            key={plugin.name}
            plugin={plugin}
            busy={busy}
            encryptionAvailable={encryptionAvailable}
            onToggleSwitch={(field, on) => {
              void run(`${plugin.name}:${field}`, async () => {
                if (field === 'enabled') {
                  return await window.marimo.call('plugins.setEnabled', {
                    name: plugin.name,
                    enabled: on,
                  });
                }
                if (field === 'trusted') {
                  return await window.marimo.call('plugins.setTrusted', {
                    name: plugin.name,
                    trusted: on,
                  });
                }
                return await window.marimo.call('plugins.setAllowTurns', {
                  name: plugin.name,
                  allowTurns: on,
                });
              });
            }}
            onConfig={async (values) => {
              await run(`${plugin.name}:config`, async () =>
                await window.marimo.call('plugins.setConfig', {
                  name: plugin.name,
                  values,
                }),
              );
            }}
            onSecret={async (key, value) => {
              await run(`${plugin.name}:secret:${key}`, async () =>
                await window.marimo.call('plugins.setSecret', {
                  name: plugin.name,
                  key,
                  value,
                }),
              );
            }}
            onAddConnector={async (connectorId) => {
              await run(`${plugin.name}:connector:${connectorId}`, async () =>
                await window.marimo.call('plugins.addConnector', {
                  name: plugin.name,
                  connectorId,
                }),
              );
              setNote(
                'Added to Connectors, switched off. Give it its secret there and switch it on.',
              );
            }}
            onOpenFolder={() => {
              void window.marimo.call('plugins.openFolder', {
                name: plugin.name,
              });
            }}
          />
        ))
      )}
    </SettingsSection>
  );
}

function PluginCard({
  plugin,
  busy,
  encryptionAvailable,
  onToggleSwitch,
  onConfig,
  onSecret,
  onAddConnector,
  onOpenFolder,
}: {
  plugin: PluginView;
  busy: string | null;
  encryptionAvailable: boolean;
  onToggleSwitch: (
    field: 'enabled' | 'trusted' | 'allowTurns',
    on: boolean,
  ) => void;
  onConfig: (
    values: Record<string, string | number | boolean>,
  ) => Promise<void>;
  onSecret: (key: string, value: string | null) => Promise<void>;
  onAddConnector: (connectorId: string) => Promise<void>;
  onOpenFolder: () => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const field of plugin.config) {
      if (!field.secret && field.value !== undefined) {
        initial[field.key] = String(field.value);
      }
    }
    return initial;
  });
  const disabled = busy !== null || plugin.problem !== undefined;
  const plain = plugin.config.filter((field) => !field.secret);
  const secrets = plugin.config.filter((field) => field.secret);

  return (
    <div className="settings-plugin" data-plugin={plugin.name}>
      <div className="settings-row">
        <h4 className="settings-group">
          {plugin.name} <em className="settings-why">v{plugin.version}</em>
        </h4>
        <button
          type="button"
          className="button button-quiet button-small"
          onClick={onOpenFolder}
        >
          Open folder
        </button>
      </div>
      {plugin.description !== undefined && (
        <p className="settings-muted">{plugin.description}</p>
      )}
      {plugin.problem !== undefined ? (
        <p className="settings-problem">{plugin.problem}</p>
      ) : (
        <p className="settings-why">
          {plugin.running
            ? 'Running.'
            : plugin.enabled
              ? 'Switched on; it starts when the first tool is called.'
              : 'Switched off.'}
        </p>
      )}

      <label className="settings-check">
        <input
          type="checkbox"
          checked={plugin.enabled}
          disabled={disabled}
          onChange={(event) => {
            onToggleSwitch('enabled', event.target.checked);
          }}
        />
        <span>
          Switch on
          <em className="settings-why">
            Runs its process and offers its tools. Off is the default: nothing
            runs until you say so.
          </em>
        </span>
      </label>

      <label className="settings-check">
        <input
          type="checkbox"
          checked={plugin.trusted}
          disabled={disabled || !plugin.enabled}
          onChange={(event) => {
            onToggleSwitch('trusted', event.target.checked);
          }}
        />
        <span>
          Trust it, so its tools do not ask
          <em className="settings-why">
            A plugin is code somebody else wrote. Unticked, every call shows an
            approval card; Full Access still removes it.
          </em>
        </span>
      </label>

      <label className="settings-check">
        <input
          type="checkbox"
          checked={plugin.allowTurns}
          disabled={disabled || !plugin.enabled}
          onChange={(event) => {
            onToggleSwitch('allowTurns', event.target.checked);
          }}
        />
        <span>
          Let it ask the assistant
          <em className="settings-why">
            Its own conversation, titled Plugin: {plugin.name}. Useful for a
            chat bridge; off unless you want it.
          </em>
        </span>
      </label>

      {plugin.tools.length > 0 && (
        <>
          <h4 className="settings-group">Tools</h4>
          {plugin.tools.map((tool) => (
            <p className="settings-why" key={tool.name}>
              <strong>{tool.name}</strong> — {tool.description}
              {tool.readOnly === true ? ' (reads only)' : ''}
            </p>
          ))}
        </>
      )}

      {plain.length > 0 && (
        <>
          <h4 className="settings-group">Settings</h4>
          {plain.map((field) => (
            <label className="settings-field" key={field.key}>
              <span>{field.label}</span>
              <input
                className="settings-input"
                value={draft[field.key] ?? ''}
                disabled={busy !== null}
                onChange={(event) => {
                  setDraft({...draft, [field.key]: event.target.value});
                }}
                onBlur={() => {
                  const value = draft[field.key] ?? '';
                  const stored =
                    field.value === undefined ? '' : String(field.value);
                  if (value === stored) {
                    return;
                  }
                  const numeric = typeof field.value === 'number';
                  void onConfig({
                    [field.key]: numeric && value.trim() !== '' ? Number(value) : value,
                  });
                }}
              />
              {field.description !== undefined && (
                <em className="settings-why">{field.description}</em>
              )}
            </label>
          ))}
        </>
      )}

      {secrets.length > 0 && (
        <>
          <h4 className="settings-group">Secrets</h4>
          {!encryptionAvailable && (
            <p className="settings-problem">
              This machine has no keychain, so a plugin secret cannot be stored.
              Start the app from a session with one.
            </p>
          )}
          {secrets.map((field) => (
            <SecretField
              key={field.key}
              label={field.label}
              description={field.description}
              stored={field.set === true}
              disabled={busy !== null || !encryptionAvailable}
              onSave={async (value) => {
                await onSecret(field.key, value);
              }}
              onForget={async () => {
                await onSecret(field.key, null);
              }}
            />
          ))}
        </>
      )}

      {plugin.connectors.length > 0 && (
        <>
          <h4 className="settings-group">Connectors it suggests</h4>
          <p className="settings-why">
            These are ordinary connectors; adding one puts it in the Connectors
            card, switched off, with its secret to fill in there.
          </p>
          {plugin.connectors.map((connector) => (
            <div className="settings-row" key={connector.id}>
              <div>
                <strong>{connector.name}</strong>
                <p className="settings-why">{connector.blurb}</p>
              </div>
              <button
                type="button"
                className="button button-quiet button-small"
                disabled={busy !== null}
                onClick={() => {
                  void onAddConnector(connector.id);
                }}
              >
                Add connector
              </button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function SecretField({
  label,
  description,
  stored,
  disabled,
  onSave,
  onForget,
}: {
  label: string;
  description?: string;
  stored: boolean;
  disabled: boolean;
  onSave: (value: string) => Promise<void>;
  onForget: () => Promise<void>;
}): React.JSX.Element {
  const [value, setValue] = useState('');

  return (
    <div className="settings-field">
      <span>
        {label} {stored ? '— stored' : '— not set'}
      </span>
      <div className="settings-row">
        <input
          className="settings-input"
          type="password"
          value={value}
          placeholder={stored ? 'Replace the stored value' : 'Paste it here'}
          disabled={disabled}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
        <button
          type="button"
          className="button button-quiet button-small"
          disabled={disabled || value.trim().length === 0}
          onClick={() => {
            const next = value;
            setValue('');
            void onSave(next);
          }}
        >
          Save
        </button>
        {stored && (
          <button
            type="button"
            className="button button-quiet button-small"
            disabled={disabled}
            onClick={() => {
              void onForget();
            }}
          >
            Forget
          </button>
        )}
      </div>
      {description !== undefined && (
        <em className="settings-why">{description}</em>
      )}
    </div>
  );
}
