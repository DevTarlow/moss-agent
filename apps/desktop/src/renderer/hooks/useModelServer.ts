/**
 * The model endpoint as a form: where it runs, how to reach it, which model, and
 * a test.
 *
 * The app owns no model and starts no server. What is left is one of two answers
 * — a server on this computer, or a hosted provider with a key — plus the
 * question "is it answering?". The main process owns the probe and the key; this
 * hook owns the edit, the write and the key's save/clear. The card and the
 * first-run step draw the same state.
 *
 * **A test saves first.** The address field loses focus when the button is
 * pressed, and a probe of the *stored* address beside a field showing a new one
 * would be a button that tested something nobody could see. The address is
 * normalised and validated with the protocol's own reader, so the sentence about
 * a plain-http provider arrives before a settings write does.
 *
 * **A key is written and never read back.** The draft lives here only while the
 * person is typing it; the payload carries the state, and the card can say
 * whether one is stored without ever being able to show it.
 */
import {useCallback, useEffect, useState} from 'react';

import {
  activeModelEndpoint,
  MODEL_PROVIDERS,
  readModelEndpointUrl,
} from '@marimo/protocol';
import type {
  ModelKeyState,
  ModelProviderDescriptor,
  ModelProviderId,
  ModelServerStatus,
  PublicSettings,
  SecretStorage,
} from '@marimo/protocol';

import {describe} from '../describe.js';

export interface ModelServerEditor {
  /** The endpoint the form is editing. */
  provider: ModelProviderId;
  descriptor: ModelProviderDescriptor;
  /**
   * Changes the endpoint. Saves the current fields first, so a half-typed
   * address is not lost by the switch.
   */
  setProvider: (next: ModelProviderId) => Promise<void>;
  url: string;
  setUrl: (value: string) => void;
  model: string;
  setModel: (value: string) => void;
  /**
   * Picks one of the models the endpoint reported, and saves it.
   *
   * Separate from `setModel` + `save` because a click writes the value it was
   * given: `save` reads this hook's state, which has not re-rendered yet.
   */
  chooseModel: (value: string) => Promise<void>;
  context: string;
  setContext: (value: string) => void;
  /** The key's stored form, which is a preference and saves immediately. */
  keyStorage: SecretStorage;
  setKeyStorage: (value: SecretStorage) => Promise<void>;
  /** Whether the active endpoint's key is stored, and whether it is readable. */
  keyState: ModelKeyState;
  keyReason?: string;
  /** The value being typed. It is never populated from the stored key. */
  apiKeyDraft: string;
  setApiKeyDraft: (value: string) => void;
  /** Whether the fields differ from what is stored. The key draft does not count. */
  dirty: boolean;
  /** A probe is in flight. */
  testing: boolean;
  /** A key write is in flight. */
  savingKey: boolean;
  /** A refused address, a failed probe or a failed write, in words. */
  problem: string | null;
  /** Writes the fields, answering whether they are now stored. */
  save: () => Promise<boolean>;
  /** Saves when needed, then probes, answering whether the endpoint is ready. */
  test: () => Promise<boolean>;
  /** Stores the draft as the active endpoint's key. */
  saveKey: () => Promise<void>;
  /** Removes the active endpoint's key. */
  clearKey: () => Promise<void>;
}

const CONTEXT_MIN = 2048;
const CONTEXT_MAX = 1_048_576;

export function useModelServer(
  settings: PublicSettings,
  onSettings: (next: PublicSettings) => void,
): ModelServerEditor {
  const endpoint = activeModelEndpoint(settings.modelServer);
  const descriptor = MODEL_PROVIDERS[endpoint.provider];

  const [url, setUrl] = useState(endpoint.url);
  const [model, setModel] = useState(endpoint.model);
  const [context, setContext] = useState(String(endpoint.contextTokens));
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [testing, setTesting] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  /*
   * A write from this form, from another window, or a switch of endpoint
   * replaces the fields. Keyed by the stored values rather than by the whole
   * payload: a status event arrives through the same `onSettings` and must not
   * pull the text out from under somebody halfway through typing an address.
   */
  useEffect(() => {
    setUrl(endpoint.url);
    setModel(endpoint.model);
    setContext(String(endpoint.contextTokens));
    setApiKeyDraft('');
  }, [endpoint.provider, endpoint.url, endpoint.model, endpoint.contextTokens]);

  const dirty =
    url !== endpoint.url ||
    model !== endpoint.model ||
    context !== String(endpoint.contextTokens);

  /** The fields as a patch, or the sentence that refuses them. */
  const read = useCallback(():
    | {
        ok: true;
        provider: ModelProviderId;
        config: {url: string; model: string; contextTokens: number};
      }
    | {ok: false; problem: string} => {
    const address = readModelEndpointUrl(url, endpoint.provider);
    if (!address.ok) {
      return {ok: false, problem: address.problem};
    }
    const contextTokens = Number(context);
    if (
      !Number.isInteger(contextTokens) ||
      contextTokens < CONTEXT_MIN ||
      contextTokens > CONTEXT_MAX
    ) {
      return {
        ok: false,
        problem:
          'The context window has to be a whole number between 2,048 and ' +
          '1,048,576 tokens.',
      };
    }
    return {
      ok: true,
      provider: endpoint.provider,
      config: {url: address.url, model: model.trim(), contextTokens},
    };
  }, [context, endpoint.provider, model, url]);

  /** One settings write, with this hook's own error sentence. */
  const writeConfig = useCallback(
    async (provider: ModelProviderId, config: {
      url: string;
      model: string;
      contextTokens: number;
    }): Promise<PublicSettings | undefined> => {
      try {
        const {settings: saved} = await window.marimo.call('settings.set', {
          patch: {modelServer: {configs: {[provider]: config}}},
        });
        onSettings(saved);
        return saved;
      } catch (failure) {
        setProblem(describe(failure));
        return undefined;
      }
    },
    [onSettings],
  );

  const save = useCallback(async (): Promise<boolean> => {
    if (!dirty) {
      return true;
    }
    const fields = read();
    if (!fields.ok) {
      setProblem(fields.problem);
      return false;
    }
    setProblem(null);
    const saved = await writeConfig(fields.provider, fields.config);
    return saved !== undefined;
  }, [dirty, read, writeConfig]);

  const setProvider = useCallback(
    async (next: ModelProviderId): Promise<void> => {
      if (next === endpoint.provider) {
        return;
      }
      setProblem(null);
      if (dirty) {
        const fields = read();
        if (!fields.ok) {
          setProblem(fields.problem);
          return;
        }
        if (
          (await writeConfig(fields.provider, fields.config)) === undefined
        ) {
          return;
        }
      }
      try {
        const {settings: saved} = await window.marimo.call('settings.set', {
          patch: {modelServer: {active: next}},
        });
        onSettings(saved);
      } catch (failure) {
        setProblem(describe(failure));
      }
    },
    [dirty, endpoint.provider, onSettings, read, writeConfig],
  );

  const setKeyStorage = useCallback(
    async (value: SecretStorage): Promise<void> => {
      setProblem(null);
      try {
        const {settings: saved} = await window.marimo.call('settings.set', {
          patch: {
            modelServer: {configs: {[endpoint.provider]: {keyStorage: value}}},
          },
        });
        onSettings(saved);
      } catch (failure) {
        setProblem(describe(failure));
      }
    },
    [endpoint.provider, onSettings],
  );

  const saveKey = useCallback(async (): Promise<void> => {
    if (apiKeyDraft.trim().length === 0) {
      return;
    }
    setSavingKey(true);
    setProblem(null);
    try {
      const {settings: saved} = await window.marimo.call('modelServer.setKey', {
        key: apiKeyDraft,
      });
      setApiKeyDraft('');
      onSettings(saved);
    } catch (failure) {
      setProblem(describe(failure));
    } finally {
      setSavingKey(false);
    }
  }, [apiKeyDraft, onSettings]);

  const clearKey = useCallback(async (): Promise<void> => {
    setSavingKey(true);
    setProblem(null);
    try {
      const {settings: saved} = await window.marimo.call('modelServer.setKey', {
        key: '',
      });
      onSettings(saved);
    } catch (failure) {
      setProblem(describe(failure));
    } finally {
      setSavingKey(false);
    }
  }, [onSettings]);

  const test = useCallback(async (): Promise<boolean> => {
    setTesting(true);
    setProblem(null);
    try {
      let current = settings;
      if (dirty) {
        const fields = read();
        if (!fields.ok) {
          setProblem(fields.problem);
          return false;
        }
        const saved = await writeConfig(fields.provider, fields.config);
        if (saved === undefined) {
          return false;
        }
        current = saved;
      }
      /*
       * A blank custom address is a real state the form lets somebody save, but
       * it is not something to send a request to. Say so before the probe does.
       */
      if (url.trim().length === 0) {
        setProblem(
          'Enter the address of the OpenAI-compatible endpoint, then test again.',
        );
        return false;
      }
      const status = await window.marimo.call('modelServer.test', {});
      onSettings(withStatus(current, status));
      if (status.state !== 'ready') {
        setProblem(status.detail ?? 'The model endpoint did not answer.');
        return false;
      }
      return true;
    } catch (failure) {
      setProblem(describe(failure));
      return false;
    } finally {
      setTesting(false);
    }
  }, [dirty, onSettings, read, settings, url, writeConfig]);

  const chooseModel = useCallback(
    async (value: string): Promise<void> => {
      setModel(value);
      try {
        const {settings: saved} = await window.marimo.call('settings.set', {
          patch: {modelServer: {configs: {[endpoint.provider]: {model: value}}}},
        });
        onSettings(saved);
      } catch (failure) {
        setProblem(describe(failure));
      }
    },
    [endpoint.provider, onSettings],
  );

  return {
    provider: endpoint.provider,
    descriptor,
    setProvider,
    url,
    setUrl,
    model,
    setModel,
    chooseModel,
    context,
    setContext,
    keyStorage: endpoint.keyStorage,
    setKeyStorage,
    keyState: settings.modelKeyState,
    ...(settings.modelKeyReason === undefined
      ? {}
      : {keyReason: settings.modelKeyReason}),
    apiKeyDraft,
    setApiKeyDraft,
    dirty,
    testing,
    savingKey,
    problem,
    save,
    test,
    saveKey,
    clearKey,
  };
}

/**
 * The settings payload with one new probe result.
 *
 * `modelReady` and `modelProblem` are derived from the status in the main
 * process too; this is the same derivation for the window, so a test result
 * takes effect without a second `settings.get`.
 */
function withStatus(
  settings: PublicSettings,
  status: ModelServerStatus,
): PublicSettings {
  const ready = status.state === 'ready';
  const next: PublicSettings = {
    ...settings,
    modelServerStatus: status,
    modelReady: ready,
  };
  if (ready) {
    delete next.modelProblem;
  } else {
    next.modelProblem =
      status.detail ??
      'The model endpoint is not answering. Open Settings → Model server.';
  }
  return next;
}
