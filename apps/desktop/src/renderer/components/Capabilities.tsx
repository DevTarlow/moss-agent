/**
 * Capabilities: who looks at a picture, and who draws one.
 *
 * Two rows, and the card exists because they are not turns: the chat endpoint
 * answers questions and this one draws, and a person may well want the small
 * model on this computer to do the first and a hosted one the second. Both rows
 * are empty by default, and empty means different things — the chat model reads
 * pictures, and nothing draws them.
 *
 * The address and the key are not typed here. A capability borrows the provider
 * config from Settings → Model server, so there is exactly one place an address
 * lives and exactly one place **Test connection** proves it. This card chooses
 * *who*, never *where*.
 */
import {MODEL_PROVIDERS, MODEL_PROVIDER_IDS} from '@marimo/protocol';
import type {CapabilitiesPatch, StoredSettings, TierChoice} from '@marimo/protocol';

import {SettingsSection} from './SettingsSection.js';

type Row = 'vision' | 'image';

export function Capabilities({
  opened,
  onToggle,
  settings,
  saving,
  onPatch,
}: {
  opened: ReadonlySet<string>;
  onToggle: (title: string, expanded: boolean) => void;
  settings: StoredSettings;
  saving: boolean;
  onPatch: (patch: {capabilities: CapabilitiesPatch}) => void;
}): React.JSX.Element {
  const patchRow = (row: Row, next: TierChoice | null): void => {
    onPatch({capabilities: {[row]: next}});
  };

  const rows: Array<{
    row: Row;
    title: string;
    why: string;
    absent: string;
  }> = [
    {
      row: 'vision',
      title: 'Reading pictures',
      why:
        'Which model looks at an attached screenshot or photo. Left empty, ' +
        'whoever answers the turn looks, which is what a local server with a ' +
        'vision projector already does.',
      absent: 'The model answering the turn',
    },
    {
      row: 'image',
      title: 'Drawing pictures',
      why:
        'Which endpoint draws when a bot is asked for an image. Left empty, ' +
        'there is no picture tool at all, so a bot never offers one it cannot ' +
        'carry out.',
      absent: 'Not set up — no picture tool',
    },
  ];

  return (
    <SettingsSection title="Capabilities" opened={opened} onToggle={onToggle}>
      <p className="settings-note">
        These are the jobs that are not conversations. An address and a key still
        come from <strong>Model server</strong>; this chooses which provider does
        which job, and an install that sets neither behaves exactly as it did
        before.
      </p>

      {rows.map(({row, title, why, absent}) => {
        const choice = settings.capabilities[row];
        return (
          <div key={row} className="settings-field">
            <span>
              {title}
              <em className="settings-why">{why}</em>
            </span>
            <div className="settings-row">
              <select
                className="settings-input"
                value={choice?.provider ?? ''}
                disabled={saving}
                aria-label={`${title} provider`}
                onChange={(event) => {
                  const value = event.target.value;
                  if (value === '') {
                    patchRow(row, null);
                    return;
                  }
                  patchRow(row, {
                    provider: value as TierChoice['provider'],
                    model: choice?.model ?? '',
                  });
                }}
              >
                <option value="">{absent}</option>
                {MODEL_PROVIDER_IDS.map((id) => (
                  <option key={id} value={id}>
                    {MODEL_PROVIDERS[id].label}
                  </option>
                ))}
              </select>
              {choice !== undefined && (
                <input
                  type="text"
                  className="settings-input"
                  placeholder="Model name — blank uses the endpoint's first"
                  value={choice.model}
                  disabled={saving}
                  onChange={(event) => {
                    patchRow(row, {
                      provider: choice.provider,
                      model: event.target.value,
                    });
                  }}
                />
              )}
            </div>
          </div>
        );
      })}
    </SettingsSection>
  );
}
