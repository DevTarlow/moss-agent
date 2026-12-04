/**
 * The vision row: which endpoint looks at a picture.
 *
 * It is not a turn, which is why it is its own setting: the chat endpoint
 * answers questions, and a small vision model on a second port can look at a
 * screenshot without replacing it. The row is empty by default, and empty means
 * the model answering the turn.
 *
 * The address and the key are not typed here. The row borrows the provider
 * config from Settings → Model server, so there is exactly one place an address
 * lives and exactly one place **Test connection** proves it. This card chooses
 * *who*, never *where*.
 */
import {MODEL_PROVIDERS, MODEL_PROVIDER_IDS} from '@marimo/protocol';
import type {
  CapabilitiesPatch,
  StoredSettings,
  VisionChoice,
} from '@marimo/protocol';

import {SettingsSection} from './SettingsSection.js';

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
  const choice = settings.capabilities.vision;
  const patchRow = (next: VisionChoice | null): void => {
    onPatch({capabilities: {vision: next}});
  };

  return (
    <SettingsSection title="Reading pictures" opened={opened} onToggle={onToggle}>
      <p className="settings-note">
        Which model looks at an attached screenshot or photo. An address and a
        key still come from <strong>Model server</strong>; this only chooses
        which provider looks, and leaving it empty behaves exactly as it did
        before: the model answering the turn looks.
      </p>

      <div className="settings-field">
        <span>
          Reading pictures
          <em className="settings-why">
            Left empty, whoever answers the turn looks, which is what a local
            server with a vision projector already does.
          </em>
        </span>
        <div className="settings-row">
          <select
            className="settings-input"
            value={choice?.provider ?? ''}
            disabled={saving}
            aria-label="Picture reader provider"
            onChange={(event) => {
              const value = event.target.value;
              if (value === '') {
                patchRow(null);
                return;
              }
              patchRow({
                provider: value as VisionChoice['provider'],
                model: choice?.model ?? '',
              });
            }}
          >
            <option value="">The model answering the turn</option>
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
                patchRow({
                  provider: choice.provider,
                  model: event.target.value,
                });
              }}
            />
          )}
        </div>
      </div>
    </SettingsSection>
  );
}
