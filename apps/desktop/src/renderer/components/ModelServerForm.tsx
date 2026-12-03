/**
 * The model endpoint's fields, shared by Settings and the first run.
 *
 * One component for the two places that configure the same endpoint, because the
 * two screens asking slightly different questions — pressing Test in Settings
 * and pressing Continue in the first run — is exactly how a second validation
 * rule gets invented. The hook owns the write, the key and the probe; this owns
 * the labels, the status line and the help.
 *
 * The source is a picker rather than a free-form address alone: the app can
 * offer the local server it has always used, the providers it knows the address
 * of, and one generic OpenAI-compatible entry for everything else. The local
 * server's help is unchanged; a hosted provider's help says that the provider
 * receives the conversation, because that is the trade the person is making.
 *
 * **A key is never shown.** The field is a password box with an empty draft; the
 * payload only says whether one is stored. That is invariant 8 at the one place
 * this build could break it.
 */
import {useEffect, useRef, useState} from 'react';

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
  SecretStorage,
} from '@marimo/protocol';

import {useModelServer} from '../hooks/useModelServer.js';
import {cannotCallTools, TOOLS_OFF_CARD} from '../model-copy.js';
import {describe} from '../describe.js';
import {formatTokens, formatTokenPrice} from '../money.js';

/**
 * The llama.cpp invocation the guide is built and tested against.
 *
 * An array rather than one long line so the breaks are explicit: the card
 * preserves them, and a command wrapped by the source's indentation would not
 * paste back into a shell. Shown only for the local endpoint; a hosted provider
 * has no command to run.
 */
const TESTED_SERVER_COMMAND = [
  'llama-server \\',
  '  -m gemma-4-12B-it-qat-UD-Q4_K_XL.gguf \\',
  '  --mmproj mmproj-F16.gguf \\',
  '  -c 16384 -fa on -ngl 99 \\',
  '  --parallel 1 -ub 1120 \\',
  '  -ctk q8_0 -ctv q8_0 \\',
  '  --jinja --host 127.0.0.1 --port 8080',
].join('\n');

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
    blurb:
      'A memory review, or a bot handing a piece of work to another bot.',
  },
];

export function ModelServerForm({
  settings,
  onSettings,
  onStatusChange,
  showRouting = true,
  variant = 'compact',
}: {
  settings: PublicSettings;
  /** The write's own answer, so this form and the window cannot disagree. */
  onSettings: (next: PublicSettings) => void;
  /**
   * Reports whether the form is saved, reachable and busy.
   *
   * The first run's Continue button reads this rather than keeping a second
   * copy of the same three facts; the Settings card does not need it.
   */
  onStatusChange?: (state: {
    dirty: boolean;
    ready: boolean;
    testing: boolean;
  }) => void;
  /**
   * The routing block is a Settings question, not a first-run one.
   *
   * The first run's job is to get one endpoint answering; asking which model is
   * the cheap one before there is an ordinary one is a question with no answer
   * yet. Settings draws the block, so the first run turns it off.
   */
  showRouting?: boolean;
  /**
   * How the source is chosen.
   *
   * The first run draws the providers as cards, because that step is the whole
   * question and a dropdown hides nine of the ten answers behind one click. The
   * Settings card keeps the compact list: there the provider is a field in a
   * block of fields, not the subject of the screen.
   */
  variant?: 'compact' | 'onboarding';
}): React.JSX.Element {
  const editor = useModelServer(settings, onSettings);
  const status = settings.modelServerStatus;
  const autoTested = useRef(false);
  const ready = status.state === 'ready' && !editor.dirty;
  const local = editor.provider === 'local';
  const busy = editor.testing || editor.savingKey;
  const routing = settings.routing;
  const [formProblem, setFormProblem] = useState<string | null>(null);

  /**
   * Writes one part of the routing block.
   *
   * The store merges tier by tier and price by price, so a row sends only its
   * own tier: a stale copy of the others in this window cannot overwrite a
   * choice made in another one.
   */
  const saveRouting = async (patch: RoutingSettingsPatch): Promise<void> => {
    setFormProblem(null);
    try {
      const {settings: updated} = await window.marimo.call('settings.set', {
        patch: {routing: patch},
      });
      onSettings(updated);
    } catch (failure) {
      setFormProblem(describe(failure));
    }
  };

  /*
   * The price the app knows for a tier's model, and the one the person types
   * for the model this card is pointed at. Separately kept from the routing
   * block: one save must not send the other's fields back.
   */
  const pricedModel =
    editor.model.trim().length > 0
      ? editor.model.trim()
      : status.provider === editor.provider
        ? (status.model ?? '')
        : '';
  const pricedKey =
    pricedModel.length > 0 ? priceKey(editor.provider, pricedModel) : '';
  const typedPrice = pricedKey.length > 0 ? settings.pricing[pricedKey] : undefined;
  const [priceDraft, setPriceDraft] = useState({input: '', output: ''});

  useEffect(() => {
    setPriceDraft({
      input: typedPrice === undefined ? '' : String(typedPrice.inputPerMillion),
      output: typedPrice === undefined ? '' : String(typedPrice.outputPerMillion),
    });
  }, [typedPrice]);

  const savePricing = async (
    patch: Record<
      string,
      {inputPerMillion: number; outputPerMillion: number} | null
    >,
  ): Promise<void> => {
    setFormProblem(null);
    try {
      const {settings: updated} = await window.marimo.call('settings.set', {
        patch: {pricing: patch},
      });
      onSettings(updated);
    } catch (failure) {
      setFormProblem(describe(failure));
    }
  };

  const saveTypedPrice = async (): Promise<void> => {
    if (pricedKey.length === 0) {
      return;
    }
    if (priceDraft.input.trim() === '' && priceDraft.output.trim() === '') {
      await savePricing({[pricedKey]: null});
      return;
    }
    const input = Number(priceDraft.input);
    const output = Number(priceDraft.output);
    if (
      !Number.isFinite(input) ||
      !Number.isFinite(output) ||
      input < 0 ||
      output < 0
    ) {
      setFormProblem(
        'Enter two prices in dollars per million tokens, or leave both empty.',
      );
      return;
    }
    await savePricing({
      [pricedKey]: {inputPerMillion: input, outputPerMillion: output},
    });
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

  useEffect(() => {
    onStatusChange?.({
      dirty: editor.dirty,
      ready,
      testing: editor.testing,
    });
  }, [editor.dirty, editor.testing, ready, onStatusChange]);

  /*
   * The status in the payload was read at launch. A person who opened this step
   * and then started llama.cpp should not have to press Test to find out it
   * worked, so the first render probes once. Later renders do not: the watcher
   * and the button are the ways to look again.
   */
  useEffect(() => {
    if (autoTested.current) {
      return;
    }
    autoTested.current = true;
    void editor.test();
  }, [editor]);

  const summary =
    status.state === 'ready'
      ? `Connected. ${status.model === undefined ? 'The endpoint named no model.' : `The model is ${status.model}.`}`
      : (status.detail ??
        'The model endpoint is not answering. Check it, then test again.');

  const keyStateText =
    editor.keyState === 'set'
      ? `A key for ${editor.descriptor.label} is stored on this computer. It is never sent back to this window.`
      : editor.keyState === 'unreadable'
        ? `${editor.keyReason ?? 'The stored key cannot be read by this process.'} Re-enter it below.`
        : editor.descriptor.requiresApiKey
          ? `No ${editor.descriptor.label} key yet. The endpoint cannot answer until there is one.`
          : `${editor.descriptor.label} may take no key. Anything typed here is sent as one when it is set.`;

  return (
    <div className="model-server-form" data-model-server-form="">
      {variant === 'onboarding' ? (
        <div className="settings-field">
          <span>Where the model runs</span>
          <div
            className="provider-cards"
            role="radiogroup"
            aria-label="Where the model runs"
          >
            {MODEL_PROVIDER_IDS.map((id) => (
              <button
                key={id}
                type="button"
                className="provider-card"
                role="radio"
                aria-checked={editor.provider === id}
                disabled={busy}
                onClick={() => {
                  void editor.setProvider(id);
                }}
              >
                <span className="provider-card-label">
                  {MODEL_PROVIDERS[id].label}
                </span>
                <span className="provider-card-blurb">
                  {MODEL_PROVIDERS[id].blurb}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <label className="settings-field">
          <span>Source</span>
          <select
            className="settings-input"
            value={editor.provider}
            aria-label="Model source"
            disabled={busy}
            onChange={(event) => {
              const next = MODEL_PROVIDER_IDS.find(
                (id) => id === event.target.value,
              );
              if (next !== undefined) {
                void editor.setProvider(next as ModelProviderId);
              }
            }}
          >
            {MODEL_PROVIDER_IDS.map((id) => (
              <option key={id} value={id}>
                {MODEL_PROVIDERS[id].label}
              </option>
            ))}
          </select>
          <em className="settings-why">{editor.descriptor.blurb}</em>
        </label>
      )}

      <div className="settings-field">
        <span>{local ? 'Address' : 'Base URL'}</span>
        <div className="settings-row">
          <input
            className="settings-input"
            type="text"
            value={editor.url}
            spellCheck={false}
            aria-label={local ? 'Model server address' : 'Provider base URL'}
            placeholder={
              local
                ? 'http://127.0.0.1:8080/v1'
                : editor.descriptor.defaultBaseUrl || 'https://...'
            }
            onChange={(event) => {
              editor.setUrl(event.target.value);
            }}
            onBlur={() => {
              void editor.save();
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.currentTarget.blur();
              }
            }}
          />
          <button
            type="button"
            className="button button-primary button-small"
            disabled={busy}
            onClick={() => {
              void editor.test();
            }}
          >
            {editor.testing ? 'Checking…' : 'Test connection'}
          </button>
        </div>
        <em className="settings-why">
          {local
            ? 'An OpenAI-compatible server on this computer. Only localhost, ' +
              '127.0.0.1 and ::1 are accepted. The default is llama.cpp’s port 8080.'
            : 'A provider is reached over https. Plain http is accepted only ' +
              'for localhost, 127.0.0.1 and ::1, so the key is never sent over ' +
              'the network in the clear.'}
        </em>
      </div>

      {!local && (
        <div className="settings-field">
          <span>API key</span>
          <p className="settings-muted">{keyStateText}</p>
          <div className="settings-row">
            <input
              className="settings-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={editor.apiKeyDraft}
              aria-label={`${editor.descriptor.label} API key`}
              placeholder={editor.descriptor.keyPlaceholder || 'API key'}
              disabled={busy}
              onChange={(event) => {
                editor.setApiKeyDraft(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  void editor.saveKey();
                }
              }}
            />
            <button
              type="button"
              className="button button-primary button-small"
              disabled={
                busy || editor.apiKeyDraft.trim().length === 0
              }
              onClick={() => {
                void editor.saveKey();
              }}
            >
              {editor.savingKey ? 'Saving…' : 'Save key'}
            </button>
            {editor.keyState !== 'absent' && (
              <button
                type="button"
                className="button button-quiet button-small"
                disabled={busy}
                onClick={() => {
                  void editor.clearKey();
                }}
              >
                Clear key
              </button>
            )}
          </div>
          <em className="settings-why">{editor.descriptor.keyHelp}</em>

          {/*
            The runner has no keychain, so an encrypted key is one it cannot
            read. Saying so before the switch is the difference between a job
            that refuses on the night it was needed and a person who knows to
            let the runner read it.
          */}
          <label className="settings-check">
            <input
              type="checkbox"
              checked={editor.keyStorage === 'plaintext'}
              disabled={busy}
              onChange={(event) => {
                void editor.setKeyStorage(
                  (event.target.checked
                    ? 'plaintext'
                    : 'keychain') as SecretStorage,
                );
              }}
            />
            <span>
              Let the background runner read this key
              <em className="settings-why">
                {settings.encryptionAvailable
                  ? 'On, the key is stored readable instead of encrypted — which ' +
                    'is what a scheduled job needs, because the runner has no ' +
                    'keychain to unlock it. Anything that can read the file can ' +
                    'then read the key, so leave it off unless jobs have to use ' +
                    'this provider while the app is closed. Save the key again ' +
                    'after changing this.'
                  : 'This machine has no keychain, so a key can only be stored ' +
                    'readable here. Tick this before saving it, or the store ' +
                    'will refuse to write one.'}
              </em>
            </span>
          </label>

          <p className="settings-muted">
            The provider receives what you type in a conversation. Pictures and
            tool calls depend on the provider and the model you choose; this
            build only checks that the endpoint answers and names a model.
          </p>
        </div>
      )}

      <div className="settings-field">
        <span>Model</span>
        <input
          className="settings-input"
          type="text"
          list="model-server-models"
          value={editor.model}
          spellCheck={false}
          aria-label="Model name"
          placeholder="The model the endpoint reports"
          onChange={(event) => {
            editor.setModel(event.target.value);
          }}
          onBlur={() => {
            void editor.save();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.currentTarget.blur();
            }
          }}
        />
        <datalist id="model-server-models">
          {status.models.map((model) => (
            <option value={model} key={model} />
          ))}
        </datalist>
        {status.state === 'ready' &&
          status.models.length > 0 &&
          status.models.length <= 6 && (
            <div
              className="model-chips"
              role="group"
              aria-label="Models the endpoint reports"
            >
              {status.models.map((model) => {
                const card = status.catalog?.find(
                  (entry) => entry.id === model,
                );
                const chosen =
                  editor.model.length > 0
                    ? editor.model === model
                    : status.model === model;
                return (
                  <button
                    key={model}
                    type="button"
                    className="model-chip"
                    aria-pressed={chosen}
                    disabled={busy}
                    onClick={() => {
                      void editor.chooseModel(model);
                    }}
                  >
                    <span>{model}</span>
                    {card?.contextTokens !== undefined && (
                      <em>{formatTokens(card.contextTokens)} tokens</em>
                    )}
                    {card?.inputPerMillion !== undefined &&
                      card.outputPerMillion !== undefined && (
                        <em>
                          {formatTokenPrice({
                            inputPerMillion: card.inputPerMillion,
                            outputPerMillion: card.outputPerMillion,
                          })}
                        </em>
                      )}
                  </button>
                );
              })}
            </div>
          )}
        <em className="settings-why">
          Leave this blank to use the first model the endpoint reports. A server
          or provider that lists several models can be pointed at one by name.
        </em>
      </div>

      {pricedKey.length > 0 && (
        <div className="settings-field">
          <span>Price for this model</span>
          <div className="price-fields">
            <label className="settings-field">
              <span>Input, USD per 1M</span>
              <input
                className="settings-input"
                type="number"
                min={0}
                step={0.01}
                value={priceDraft.input}
                aria-label="Input price, dollars per million tokens"
                placeholder="From the endpoint"
                onChange={(event) => {
                  setPriceDraft((current) => ({
                    ...current,
                    input: event.target.value,
                  }));
                }}
              />
            </label>
            <label className="settings-field">
              <span>Output, USD per 1M</span>
              <input
                className="settings-input"
                type="number"
                min={0}
                step={0.01}
                value={priceDraft.output}
                aria-label="Output price, dollars per million tokens"
                placeholder="From the endpoint"
                onChange={(event) => {
                  setPriceDraft((current) => ({
                    ...current,
                    output: event.target.value,
                  }));
                }}
              />
            </label>
            <button
              type="button"
              className="button button-quiet"
              disabled={busy}
              onClick={() => {
                void saveTypedPrice();
              }}
            >
              Save price
            </button>
            {typedPrice !== undefined && (
              <button
                type="button"
                className="button button-quiet"
                disabled={busy}
                onClick={() => {
                  void savePricing({[pricedKey]: null});
                }}
              >
                Use the endpoint’s
              </button>
            )}
          </div>
          <em className="settings-why">
            Dollars per million tokens, used by the Usage card. A price typed
            here is used before the endpoint’s own. Leave both empty to follow
            the endpoint.
          </em>
        </div>
      )}

      <div className="settings-field">
        <span>Context window</span>
        <input
          className="settings-input"
          type="number"
          min={2048}
          max={1_048_576}
          step={1024}
          value={editor.context}
          aria-label="Context window in tokens"
          onChange={(event) => {
            editor.setContext(event.target.value);
          }}
          onBlur={() => {
            void editor.save();
          }}
        />
        <em className="settings-why">
          Used only when the endpoint does not report its own. The harness keeps
          a quarter of it back for the reply and the tool schemas.
          {status.contextTokens === undefined
            ? ''
            : ` This turn would get ${String(status.contextTokens)} tokens${
                status.contextSource === 'server'
                  ? ' from the endpoint'
                  : ' from this setting'
              }.`}
        </em>
      </div>

      {showRouting && (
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
      )}

      {formProblem !== null && (
        <p className="settings-problem">{formProblem}</p>
      )}

      <div
        className={`model-server-status is-${status.state}`}
        data-model-server-state={status.state}
      >
        <span className="model-server-dot" aria-hidden="true" />
        <span>{summary}</span>
      </div>

      {status.models.length > 1 && (
        <p className="settings-muted">
          The endpoint reports {status.models.length} models:{' '}
          {status.models.join(', ')}.
        </p>
      )}

      {cannotCallTools(status) && (
        <p className="settings-problem">{TOOLS_OFF_CARD}</p>
      )}

      {status.vision === false && local && (
        <p className="settings-problem">
          This server does not report vision, so an attached picture may be
          refused. In llama.cpp, start it with <code>--mmproj</code> and a
          vision model.
        </p>
      )}

      {editor.problem !== null && (
        <p className="settings-problem">{editor.problem}</p>
      )}

      {local && (
        <>
          <p className="settings-muted">
            Pictures reach the server only if it was started with an image
            projector; in llama.cpp that is <code>--mmproj</code>. Without one,
            an attached picture gets the server’s own complaint rather than an
            answer.
          </p>

          <p className="settings-muted">
            The configuration this build is tested against, with Gemma 4 12B and
            its projector (about 10 GB of memory):
          </p>

          <pre className="model-server-command">
            <code>{TESTED_SERVER_COMMAND}</code>
          </pre>
        </>
      )}
    </div>
  );
}
