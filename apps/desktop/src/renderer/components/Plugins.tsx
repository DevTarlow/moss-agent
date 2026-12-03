/**
 * The plugin folders this install can see, and the one switch that runs them.
 *
 * A plugin is data plus commands: enabling one consents to run the commands its
 * manifest declares. The card shows those commands verbatim, because "a plugin
 * may run something" is not a sentence somebody can decide on. It never offers
 * to install or update one — the folder is the install.
 */
import {useState} from 'react';

import type {PluginInfo} from '@marimo/protocol';

import {describe} from '../describe.js';
import {SettingsSection} from './SettingsSection.js';

export function Plugins({
  plugins,
  enabled,
  opened,
  onToggle,
  onChange,
}: {
  plugins: PluginInfo[];
  /** The names in `settings.plugins.enabled`. */
  enabled: readonly string[];
  opened: ReadonlySet<string>;
  onToggle: (title: string, expanded: boolean) => void;
  onChange: () => void;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [probe, setProbe] = useState<string | null>(null);

  const toggle = async (name: string, on: boolean): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const next = on
        ? [...enabled.filter((entry) => entry !== name), name]
        : enabled.filter((entry) => entry !== name);
      await window.marimo.call('settings.set', {
        patch: {plugins: {enabled: next}},
      });
      onChange();
    } catch (failure) {
      setProblem(describe(failure));
    } finally {
      setBusy(false);
    }
  };

  const openFolder = async (): Promise<void> => {
    try {
      const {opened: openedFolder} = await window.marimo.call(
        'plugins.openFolder',
        {},
      );
      setProbe(
        openedFolder
          ? 'Opened the plugins folder.'
          : 'The file manager did not open the folder.',
      );
    } catch (failure) {
      setProblem(describe(failure));
    }
  };

  return (
    <SettingsSection title="Plugins" opened={opened} onToggle={onToggle}>
      <p className="settings-muted">
        A plugin is a folder under this app’s data folder, with a{' '}
        <code>plugin.json</code>. Enabling one lets it offer connector presets
        and read-only skills, answer lifecycle hooks, and keep memory if you
        choose it. This app never downloads or updates a plugin.
      </p>

      <div className="computer-actions">
        <button
          type="button"
          className="button button-quiet"
          onClick={() => {
            void openFolder();
          }}
        >
          Open plugins folder
        </button>
        <button
          type="button"
          className="button button-quiet"
          onClick={onChange}
        >
          Reload
        </button>
      </div>
      {probe !== null && <p className="settings-muted">{probe}</p>}

      {plugins.length === 0 && (
        <p className="settings-muted">
          No plugin folders yet. A plugin you add stays off until you switch it
          on here.
        </p>
      )}

      {plugins.map((plugin) => (
        <div className="plugin-row" key={plugin.path} data-plugin={plugin.id}>
          <label className="settings-check">
            <input
              type="checkbox"
              checked={enabled.includes(plugin.id)}
              disabled={busy || plugin.problems.length > 0}
              aria-label={`Enable ${plugin.title}`}
              onChange={(event) => {
                void toggle(plugin.id, event.target.checked);
              }}
            />
            <span>
              <span className="settings-tool">
                {plugin.title}
                {plugin.version.length > 0 ? ` · ${plugin.version}` : ''}
              </span>
            </span>
          </label>
          {plugin.description.length > 0 && (
            <p className="settings-muted">{plugin.description}</p>
          )}
          {plugin.author !== undefined && (
            <p className="settings-muted">By {plugin.author}.</p>
          )}
          {plugin.problems.length > 0 && (
            <p className="settings-problem">{plugin.problems.join(' ')}</p>
          )}
          {plugin.contributions.connectors.length > 0 && (
            <p className="settings-muted">
              Connectors: {plugin.contributions.connectors.map((connector) => connector.name).join(', ')} — add one in the Connectors card.
            </p>
          )}
          {plugin.contributions.skills.length > 0 && (
            <p className="settings-muted">
              Read-only skills: {plugin.contributions.skills.join(', ')}.
            </p>
          )}
          {plugin.contributions.hooks.length > 0 && (
            <p className="settings-muted">
              Runs these commands:{' '}
              {plugin.contributions.hooks
                .map((hook) => `${hook.event} ${hook.command}`)
                .join('; ')}
              .
            </p>
          )}
          {plugin.contributions.memory !== undefined && (
            <p className="settings-muted">
              Runs this command for memory: {plugin.contributions.memory}.
              Choose the plugin in Memory to use it.
            </p>
          )}
        </div>
      ))}

      {problem !== null && <p className="settings-problem">{problem}</p>}
    </SettingsSection>
  );
}
