/**
 * Settings → Advanced / Harness → Memory provider.
 *
 * One plugin at a time can keep memory for every bot, replacing the app's
 * markdown files until the person switches back. It is a power-user card of its
 * own now rather than a select at the top of the Memory card: what a bot
 * remembers is an everyday question, and asking a plugin to keep it is not.
 *
 * The card is absent when no plugin offers a store, because a heading over a
 * picker with one option in it reads as a feature this build lacks. It is drawn
 * when a provider is still named even though its folder is gone, so the person
 * can see why the app's own files are in use again.
 */
import {useState} from 'react';

import {describe} from '../describe.js';
import {SettingsSection} from './SettingsSection.js';

export function MemoryProvider({
  opened,
  onToggle,
  memoryProvider,
  providers,
  onChange,
}: {
  opened: ReadonlySet<string>;
  onToggle: (title: string, expanded: boolean) => void;
  /** The stored choice, or empty for the app's own markdown files. */
  memoryProvider: string;
  /** Enabled plugins that offer a memory store. */
  providers: Array<{id: string; title: string}>;
  onChange?: () => void;
}): React.JSX.Element | null {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (providers.length === 0 && memoryProvider.length === 0) {
    return null;
  }

  const providerOn = providers.some(
    (provider) => provider.id === memoryProvider,
  );
  const activeProvider = providerOn ? memoryProvider : '';

  const choose = async (next: string): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await window.marimo.call('settings.set', {
        patch: {memoryProvider: next},
      });
      onChange?.();
    } catch (failure) {
      setProblem(describe(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      title="Memory provider"
      opened={opened}
      onToggle={onToggle}
    >
      <div className="settings-field">
        <span>Where memory is kept</span>
        <select
          className="settings-input"
          value={activeProvider}
          disabled={busy}
          aria-label="Where memory is kept"
          onChange={(event) => {
            void choose(event.target.value);
          }}
        >
          <option value="">This app’s files</option>
          {providers.map((provider) => (
            <option value={provider.id} key={provider.id}>
              {provider.title}
            </option>
          ))}
        </select>
        <em className="settings-why">
          A plugin provider replaces the app’s files for every bot. Switching
          back leaves those files exactly as they were, and a provider that is
          switched off falls back to them.
        </em>
      </div>

      {activeProvider.length > 0 && (
        <p className="settings-muted">
          Memory is provided by “{activeProvider}”. The Memory card shows only
          what it reports; a provider does not have to keep the app’s markdown
          shape.
        </p>
      )}
      {memoryProvider.length > 0 && !providerOn && (
        <p className="settings-muted">
          The chosen provider “{memoryProvider}” is switched off or gone, so the
          app’s own files are in use.
        </p>
      )}

      {problem !== null && <p className="settings-problem">{problem}</p>}
    </SettingsSection>
  );
}
