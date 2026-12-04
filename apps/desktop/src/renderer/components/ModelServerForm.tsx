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
 *
 * **The routing tiers are not here any more.** Which model answers which kind
 * of work is a power-user card of its own (`ModelRouting`), because a card
 * about where the endpoint is had grown a page of tier pickers under it. What
 * stays here is the one endpoint, the one price for the model in front of you,
 * and the advisor that says which command to run.
 */
import {useEffect, useRef, useState} from 'react';

import {MODEL_PROVIDER_IDS, MODEL_PROVIDERS, priceKey} from '@marimo/protocol';
import type {
  ModelProviderId,
  PublicSettings,
  SecretStorage,
} from '@marimo/protocol';

import {useModelServer} from '../hooks/useModelServer.js';
import {cannotCallTools, TOOLS_OFF_CARD} from '../model-copy.js';
import {describe} from '../describe.js';
import {formatTokens, formatTokenPrice, readTypedPrice} from '../money.js';
import {HardwareAdvisor} from './HardwareAdvisor.js';

export function ModelServerForm({
  settings,
  onSettings,
  onStatusChange,
  variant = 'compact',
  advisorActive = true,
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
   * How the source is chosen.
   *
   * The first run draws the providers as cards, because that step is the whole
   * question and a dropdown hides nine of the ten answers behind one click. The
   * Settings card keeps the compact list: there the provider is a field in a
   * block of fields, not the subject of the screen.
   */
  variant?: 'compact' | 'onboarding';
  /**
   * Whether the hardware advisor should read the machine.
   *
   * The Settings card is drawn folded, and its advisor probes the graphics
   * driver: a folded card owes nobody that, so the section says whether it is
   * open. The first run is always on screen and leaves this out.
   */
  advisorActive?: boolean;
}): React.JSX.Element {
  const editor = useModelServer(settings, onSettings);
  const status = settings.modelServerStatus;
  const autoTested = useRef(false);
  const ready = status.state === 'ready' && !editor.dirty;
  const local = editor.provider === 'local';
  const busy = editor.testing || editor.savingKey;
  const [formProblem, setFormProblem] = useState<string | null>(null);

  /*
   * The price the person types for the model this card is pointed at.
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
    const typed = readTypedPrice(priceDraft.input, priceDraft.output);
    if (typed.kind === 'forget') {
      await savePricing({[pricedKey]: null});
      return;
    }
    if (typed.kind === 'invalid') {
      setFormProblem(
        'Enter two prices in dollars per million tokens, or leave both empty.',
      );
      return;
    }
    await savePricing({[pricedKey]: typed.price});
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

      {/*
        Only when no picture row is set: with the two-server split, this chat
        endpoint may legitimately be text-only while :8081 reads the pictures,
        and a warning about the wrong server sends the person to fix it.
      */}
      {status.vision === false &&
        local &&
        settings.capabilities.vision === undefined && (
        <p className="settings-problem">
          This server does not report vision, so an attached picture may be
          refused. In llama.cpp, start it with <code>--mmproj</code> and a
          vision model.
        </p>
      )}

      {editor.problem !== null && (
        <p className="settings-problem">{editor.problem}</p>
      )}

      {/*
        The setup this machine can hold, with the commands that start it. It is
        the old card's one hardcoded command replaced by an answer computed from
        the card actually present, which is also why the vision note above is
        conditional: the recommended split puts pictures on a second server.
      */}
      {local && (
        <HardwareAdvisor
          settings={settings}
          variant={variant === 'onboarding' ? 'compact' : 'full'}
          active={advisorActive}
          onSettings={onSettings}
        />
      )}
    </div>
  );
}
