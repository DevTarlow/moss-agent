/**
 * Settings → Advanced / Harness → Custom routing.
 *
 * Which model answers which kind of work, and the rules Auto reads to pick a
 * tier. It used to sit inside the Model server card, where it made the one
 * question that card asks — where does the model answer — look like a page of
 * tier pickers; it is a power-user card now, and the endpoint it routes from is
 * still the Model server card's.
 *
 * The same controls, `aria-label`s and merge rules moved here. Each save sends
 * only the row it changed, because the store merges tier by tier: a stale copy
 * of the other rows in this window must not overwrite a choice made in another.
 * Prices are drawn from the endpoint's listing or from **Price for this model**
 * on the Model server card, so there is still one place a price is typed.
 */
import {useState} from 'react';

import {
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDERS,
  MODEL_TIER_LABELS,
  MODEL_TIERS,
  priceKey,
} from '@marimo/protocol';
import type {
  ModelProviderId,
  ModelTier,
  PublicSettings,
  RoutingRuleKey,
  RoutingSettingsPatch,
} from '@marimo/protocol';

import {describe} from '../describe.js';
import {formatTokenPrice} from '../money.js';
import {SettingsSection} from './SettingsSection.js';

/**
 * The rows under the three tiers, in the order the classifier tries them.
 *
 * A separate list rather than `ROUTING_RULE_KEYS` alone because the words the
 * person reads are not the words the router uses: "planning" is a message with
 * code or a request to build, fix or review something, and "background" is a
 * helper bot or a memory review. The `shortQuestion` row is last because it is
 * the weakest signal and the one the other rows suppress.
 */
const ROUTING_RULE_ROWS: ReadonlyArray<{
  key: RoutingRuleKey;
  label: string;
  blurb: string;
}> = [
  {
    key: 'picture',
    label: 'A message with a picture',
    blurb: 'Vision is a property of the model, not of this setting.',
  },
  {
    key: 'planning',
    label: 'Code, or a request to build, fix or review',
    blurb: 'The work words and the code fence Auto already recognises.',
  },
  {
    key: 'longContext',
    label: 'A long conversation',
    blurb:
      'Estimated at four characters per token. Standard means no long-context rule.',
  },
  {
    key: 'shortQuestion',
    label: 'A short question in a Read Only chat',
    blurb: 'Quick is safe there because the chat cannot change anything.',
  },
  {
    key: 'background',
    label: 'A helper bot or a background look',
    blurb: 'A memory review, or a bot handing a piece of work to another bot.',
  },
];

export function ModelRouting({
  settings,
  opened,
  onToggle,
  onSettings,
}: {
  settings: PublicSettings;
  opened: ReadonlySet<string>;
  onToggle: (title: string, expanded: boolean) => void;
  /** The write's own answer, so this card and the window cannot disagree. */
  onSettings: (next: PublicSettings) => void;
}): React.JSX.Element {
  const routing = settings.routing;
  const status = settings.modelServerStatus;
  const [problem, setProblem] = useState<string | null>(null);

  const saveRouting = async (patch: RoutingSettingsPatch): Promise<void> => {
    setProblem(null);
    try {
      const {settings: updated} = await window.marimo.call('settings.set', {
        patch: {routing: patch},
      });
      onSettings(updated);
    } catch (failure) {
      setProblem(describe(failure));
    }
  };

  /** The price the app knows for a tier's model, from either source. */
  const priceOf = (tier: ModelTier): string | undefined => {
    const choice = routing.tiers[tier];
    if (choice === undefined) {
      return undefined;
    }
    const typed = settings.pricing[priceKey(choice.provider, choice.model)];
    if (typed !== undefined) {
      return formatTokenPrice(typed);
    }
    if (status.provider !== choice.provider) {
      return undefined;
    }
    const wanted =
      choice.model.length > 0 ? choice.model : (status.model ?? '');
    const card = status.catalog?.find((entry) => entry.id === wanted);
    return card?.inputPerMillion === undefined ||
      card.outputPerMillion === undefined
      ? undefined
      : formatTokenPrice({
          inputPerMillion: card.inputPerMillion,
          outputPerMillion: card.outputPerMillion,
        });
  };

  return (
    <SettingsSection title="Custom routing" opened={opened} onToggle={onToggle}>
      <p className="settings-note">
        Which model answers which kind of work. With this off, the endpoint on
        the Model server card answers every turn. The price beside a model comes
        from the endpoint or from <strong>Price for this model</strong> on that
        card; nothing here is chosen because it is cheaper.
      </p>

      <div className="model-routing" data-model-routing="">
        <label className="settings-check">
          <input
            type="checkbox"
            checked={routing.enabled}
            aria-label="Choose a model for each kind of work"
            onChange={(event) => {
              void saveRouting({enabled: event.target.checked});
            }}
          />
          <span>
            <span className="settings-tool">
              Choose a model for each kind of work
            </span>
          </span>
        </label>
        <em className="settings-why">
          With this off, the endpoint above answers every turn. With it on, a
          chat can ask for Quick, Standard or Deep, and Auto picks one from the
          message. Nothing here is chosen by price; the price beside a model is
          there so two can be compared.
        </em>

        {routing.enabled && (
          <div className="model-routing-tiers">
            {MODEL_TIERS.map((tier) => {
              const choice = routing.tiers[tier];
              const provider = choice?.provider ?? 'local';
              const price = priceOf(tier);
              return (
                <div className="model-routing-row" key={tier} data-tier={tier}>
                  <span className="model-routing-name">
                    {MODEL_TIER_LABELS[tier]}
                  </span>
                  <select
                    className="settings-input"
                    aria-label={`${MODEL_TIER_LABELS[tier]} provider`}
                    value={provider}
                    onChange={(event) => {
                      void saveRouting({
                        tiers: {
                          [tier]: {
                            provider: event.target.value as ModelProviderId,
                            model: choice?.model ?? '',
                          },
                        },
                      });
                    }}
                  >
                    {MODEL_PROVIDER_IDS.map((id) => (
                      <option value={id} key={id}>
                        {MODEL_PROVIDERS[id].label}
                      </option>
                    ))}
                  </select>
                  <input
                    key={`${tier}:${provider}`}
                    className="settings-input"
                    type="text"
                    spellCheck={false}
                    aria-label={`${MODEL_TIER_LABELS[tier]} model`}
                    defaultValue={choice?.model ?? ''}
                    placeholder={
                      tier === 'standard'
                        ? 'The endpoint’s own model'
                        : 'Same as Standard'
                    }
                    onBlur={(event) => {
                      const model = event.target.value.trim();
                      if (model === (choice?.model ?? '')) {
                        return;
                      }
                      void saveRouting({
                        tiers: {[tier]: {provider, model}},
                      });
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.currentTarget.blur();
                      }
                    }}
                  />
                  <span className="model-routing-price">{price ?? ''}</span>
                  {tier !== 'standard' && choice !== undefined && (
                    <button
                      type="button"
                      className="button button-quiet"
                      onClick={() => {
                        void saveRouting({tiers: {[tier]: null}});
                      }}
                    >
                      Use Standard
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {routing.enabled && (
          <div className="model-routing-rules">
            <h4 className="model-routing-heading">When Auto chooses</h4>
            <p className="settings-why">
              Auto reads the message and the conversation, never a second model.
              A rule set to Standard means Auto does not treat that kind of work
              specially.
            </p>
            {ROUTING_RULE_ROWS.map((row) => (
              <div className="model-routing-rule" key={row.key}>
                <div className="model-routing-rule-text">
                  <span className="model-routing-name">{row.label}</span>
                  <em className="settings-why">{row.blurb}</em>
                </div>
                <select
                  className="settings-input"
                  aria-label={`${row.label} tier`}
                  value={routing.rules[row.key]}
                  onChange={(event) => {
                    void saveRouting({
                      rules: {
                        [row.key]: event.target.value as ModelTier,
                      },
                    });
                  }}
                >
                  {MODEL_TIERS.map((tier) => (
                    <option value={tier} key={tier}>
                      {MODEL_TIER_LABELS[tier]}
                    </option>
                  ))}
                </select>
                {row.key === 'longContext' && (
                  <label className="model-routing-threshold">
                    <span>Over</span>
                    <input
                      key={String(routing.longContextTokens)}
                      className="settings-input"
                      type="number"
                      min={1_000}
                      max={1_000_000}
                      step={1_000}
                      defaultValue={routing.longContextTokens}
                      aria-label="Long-context threshold in tokens"
                      onBlur={(event) => {
                        const value = Number(event.target.value);
                        if (
                          Number.isFinite(value) &&
                          value >= 1_000 &&
                          value <= 1_000_000 &&
                          value !== routing.longContextTokens
                        ) {
                          void saveRouting({longContextTokens: value});
                        } else {
                          event.target.value = String(
                            routing.longContextTokens,
                          );
                        }
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.currentTarget.blur();
                        }
                      }}
                    />
                    <span>tokens</span>
                  </label>
                )}
              </div>
            ))}
            <p className="settings-muted">
              A tier with no model falls back to Standard, and a chat’s own
              chooser wins over every rule.
            </p>
          </div>
        )}
      </div>

      {problem !== null && <p className="settings-problem">{problem}</p>}
    </SettingsSection>
  );
}
