/**
 * The model endpoint, probed rather than started.
 *
 * The default is still the person's server on this computer, and the app still
 * owns no chat engine: it downloads no weights, picks no port, spawns no
 * process and stops nothing. Settings can now also point a turn at a hosted
 * provider, and what this class does about that is read the key, ask the
 * provider what it serves, and hand the transport an address, a model and a
 * credential.
 *
 * Three rules shape the implementation:
 *
 * **The local address cannot leave the machine.** The settings schema already
 * refuses a non-loopback URL for `local`, so this class trusts the parsed
 * document rather than re-deciding. That is deliberate: two checks that can
 * disagree about what "local" means are worse than one, and the schema is the
 * one the window can show a sentence from. A hosted provider is the opposite
 * rule — https anywhere — and is reached only when the person chose it.
 *
 * **A turn probes a local server, and reads a hosted one.** A cached success
 * for a local server would send a request to a process the person has since
 * stopped, so `resolve()` probes per turn. A provider's address is stable, so a
 * hosted turn reads its settings and key instead, and probes only when the
 * model name is blank and must be discovered. `status()` is for the badge and
 * the card, where a few seconds of staleness is invisible and a probe on every
 * render is not.
 *
 * **No background traffic to somebody else's service.** The app's watcher calls
 * `poll()`, which refreshes a local server and returns the cached answer for a
 * hosted provider. The launch read, the Test button, and a turn with no model
 * named are the only remote status calls.
 *
 * **No process, no pid file, no idle timer.** The server's lifetime belongs to
 * the person and the provider's to the provider. Recall keeps the
 * `LocalModelService` for the engine it still owns, and that is the only child
 * process left.
 */
import {readdir, rm} from 'node:fs/promises';
import {join} from 'node:path';

import type {
  ActiveModelEndpoint,
  LeftOverModelId,
  ModelCard,
  ModelProviderId,
  ModelServerConfig,
  ModelServerSettings,
  ModelServerStatus,
  PricingSettings,
  StoredSettings,
  TierChoice,
  TokenPrice,
  TurnRoute,
} from '@marimo/protocol';
import {
  activeModelEndpoint,
  LEFT_OVER_MODEL_IDS,
  LOCAL_PROVIDER_ID,
  MAX_PRICE_PER_MILLION,
  MODEL_PROVIDERS,
  providerFailureKind,
  turnPrice,
} from '@marimo/protocol';

import type {SecretRead} from './secrets.js';

export type ResolvedModelEndpoint =
  | {
      ok: true;
      provider: ModelProviderId;
      baseUrl: string;
      model: string;
      contextTokens: number;
      /** Empty for the local endpoint, which takes no key. */
      apiKey: string;
      /**
       * How the pair was chosen, when a router chose it.
       *
       * Absent for the endpoint the person picked directly. The turn records it
       * beside the pair, so the reason travels with the answer.
       */
      route?: TurnRoute;
      /**
       * What this model's tokens cost, from the price list or the endpoint.
       *
       * Absent for the local endpoint, which has no bill, and for a model
       * neither source prices. The turn freezes it on its opening.
       */
      pricing?: TokenPrice;
    }
  | {ok: false; problem: string};

export interface ModelServerOptions {
  /** The directory old chat files live under (`model/` beside user data). */
  modelRoot: string;
  /** The settings, read per call so a change applies to the next turn. */
  readSettings: () => Promise<Pick<StoredSettings, 'modelServer' | 'pricing'>>;
  /**
   * One hosted provider's key, already decrypted by the process that owns the
   * keychain.
   *
   * Left undefined in a test that never reaches a hosted endpoint, and in a
   * process that has no key store at all — where a hosted provider is refused
   * with a sentence rather than dialled without a credential.
   */
  readKey?: (provider: ModelProviderId) => Promise<SecretRead>;
  /** Injected for tests, which must not dial or download. */
  fetchImpl?: typeof fetch;
  /** How long one local probe waits for an answer. */
  timeoutMs?: number;
  /** How long one hosted probe waits. Public APIs are slower than loopback. */
  hostedTimeoutMs?: number;
  /** How long the card's copy of a probe may stand. */
  cacheMs?: number;
  log?: (line: string) => void;
}

/** The default wait. Loopback refuses instantly when nothing is listening. */
const DEFAULT_TIMEOUT_MS = 3000;

/**
 * How long a hosted probe waits.
 *
 * The launch reads the status before it draws the window, so this bounds how
 * long a launch can wait on somebody else's service. A provider that takes
 * longer than this is one the card should call unreachable rather than freeze
 * the window for.
 */
const DEFAULT_HOSTED_TIMEOUT_MS = 8000;

/**
 * How long the badge may show the last probe.
 *
 * Longer than a turn, shorter than a person's patience when they have just
 * started the server and want the dot to change. `refresh()` ignores it.
 */
const DEFAULT_CACHE_MS = 8000;

interface Probe {
  status: ModelServerStatus;
  /** The endpoint a turn would use, when the probe was ready. */
  endpoint?: {
    provider: ModelProviderId;
    baseUrl: string;
    model: string;
    contextTokens: number;
    apiKey: string;
  };
}

interface ModelEntry {
  id: string;
  maxModelLen?: number;
  /** Dollars per million tokens, converted from the listing's per-token price. */
  inputPerMillion?: number;
  outputPerMillion?: number;
}

interface Props {
  nCtx?: number;
  chatTemplate?: string;
  tools?: boolean;
  vision?: boolean;
}

export class ModelServer {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly hostedTimeoutMs: number;
  private readonly cacheMs: number;
  private cached: {key: string; at: number; probe: Probe} | undefined;
  private inflight: {key: string; promise: Promise<Probe>} | undefined;

  constructor(private readonly options: ModelServerOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.hostedTimeoutMs =
      options.hostedTimeoutMs ?? DEFAULT_HOSTED_TIMEOUT_MS;
    this.cacheMs = options.cacheMs ?? DEFAULT_CACHE_MS;
  }

  /**
   * The endpoint a turn should use, or the sentence that stops it.
   *
   * A local server is probed every time: it can stop between two turns, and a
   * cached success would turn that into a request that hangs or fails with a
   * transport error rather than the sentence naming the address. A hosted
   * provider is read from settings — its address does not move — with the key
   * read every turn so a rotated key applies without a restart. The probe is
   * only reached there when the model name is blank.
   */
  async resolve(): Promise<ResolvedModelEndpoint> {
    const settings = await this.options.readSettings();
    const endpoint = activeModelEndpoint(settings.modelServer);

    if (endpoint.provider === LOCAL_PROVIDER_ID) {
      const probe = await this.probe(settings.modelServer);
      if (probe.endpoint === undefined) {
        return {
          ok: false,
          problem:
            probe.status.detail ?? nothingListening(probe.status.url),
        };
      }
      return {ok: true, ...probe.endpoint};
    }

    const key = await this.readKeyFor(endpoint);
    if (!key.ok) {
      return key;
    }

    if (endpoint.model.length === 0) {
      // The provider names the models it serves, and the first one is the only
      // honest answer to a blank field. A failed probe is a refusal rather than
      // a request with an empty `model`.
      const probe = await this.probe(settings.modelServer);
      if (probe.endpoint === undefined) {
        return {
          ok: false,
          problem:
            probe.status.detail ??
            `The provider at ${endpoint.url} did not name a model.`,
        };
      }
      return {
        ok: true,
        ...probe.endpoint,
        ...pricedField(settings.pricing, {
          provider: endpoint.provider,
          model: probe.endpoint.model,
          catalog: probe.status.catalog,
        }),
      };
    }

    /*
     * The window a provider listed is the better number, and the last probe is
     * where it lives. It is used only when the cache belongs to these same
     * settings, so a model name typed against one provider cannot borrow
     * another's window.
     */
    const cached =
      this.cached?.key === keyFor(settings.modelServer)
        ? this.cached.probe
        : undefined;
    const contextTokens =
      cached?.endpoint?.provider === endpoint.provider
        ? cached.endpoint.contextTokens
        : endpoint.contextTokens;

    return {
      ok: true,
      provider: endpoint.provider,
      baseUrl: endpoint.url,
      model: endpoint.model,
      contextTokens,
      apiKey: key.value,
      ...pricedField(settings.pricing, {
        provider: endpoint.provider,
        model: endpoint.model,
        catalog: cached?.status.catalog,
      }),
    };
  }

  /**
   * One chosen pair, resolved — what a routed turn needs and `resolve()` is not.
   *
   * `resolve()` answers for the endpoint in settings. A router asks about a pair
   * a tier named, which may be a different model on the same endpoint or a
   * different provider, and it asks *before* the turn is written so a dead
   * candidate is skipped rather than recorded as the one that ran.
   *
   * `verify` is the difference between a route and a resume. A route asks the
   * endpoint what it serves (`/models`), because that is what lets a turn fail
   * over before it starts; a resume keeps the pair the pending turn froze and
   * only needs the address and the key, like any hosted turn. The local
   * endpoint probes either way: its process can stop between two turns.
   */
  async resolvePair(
    pair: TierChoice,
    options: {verify?: boolean} = {},
  ): Promise<ResolvedModelEndpoint> {
    const settings = await this.options.readSettings();
    const base = settings.modelServer.configs[pair.provider];
    const endpoint: ActiveModelEndpoint = {
      provider: pair.provider,
      ...base,
      // A blank model is "whatever the endpoint serves", so the config answers.
      model: pair.model.length > 0 ? pair.model : base.model,
    };

    if (endpoint.provider === LOCAL_PROVIDER_ID) {
      /*
       * A local server serves one model, so its probe is the authority and the
       * tier's model is a hint rather than a request. Naming a second local
       * model in a tier is not an error; it is the same server answering.
       */
      const probe = await this.probeEndpoint(endpoint);
      if (probe.endpoint === undefined) {
        return {
          ok: false,
          problem: probe.status.detail ?? nothingListening(probe.status.url),
        };
      }
      return {ok: true, ...probe.endpoint};
    }

    const key = await this.readKeyFor(endpoint);
    if (!key.ok) {
      return key;
    }

    if (options.verify === true) {
      const probe = await this.probeEndpoint(endpoint);
      if (probe.endpoint === undefined) {
        return {
          ok: false,
          problem:
            probe.status.detail ??
            `The provider at ${endpoint.url} did not answer.`,
        };
      }
      /*
       * A named model the provider does not list is refused before a turn sends
       * words to it. An empty list is not evidence — some gateways answer 404 to
       * `/models` and the probe has already refused that — so the check is only
       * made when the endpoint actually listed something.
       */
      if (
        pair.model.length > 0 &&
        probe.status.models.length > 0 &&
        !probe.status.models.includes(pair.model)
      ) {
        return {
          ok: false,
          problem:
            `${MODEL_PROVIDERS[endpoint.provider].label} does not list ` +
            `${pair.model}. Check the model name in Settings → Model server.`,
        };
      }
      return {
        ok: true,
        ...probe.endpoint,
        ...pricedField(settings.pricing, {
          provider: endpoint.provider,
          model: probe.endpoint.model,
          catalog: probe.status.catalog,
        }),
      };
    }

    /*
     * No probe: the address and the model are settings, and the key was just
     * read. The window comes from the last probe of this endpoint when it
     * described this model, and from the config otherwise — the same fallback a
     * hosted turn has always used.
     */
    const cached =
      this.cached?.key === keyFor(settings.modelServer)
        ? this.cached.probe
        : undefined;
    const listed = cached?.status.catalog?.find(
      (entry) => entry.id === endpoint.model,
    );
    const model = endpoint.model;
    if (model.length === 0) {
      const probe = await this.probeEndpoint(endpoint);
      if (probe.endpoint === undefined) {
        return {
          ok: false,
          problem:
            probe.status.detail ??
            `The provider at ${endpoint.url} did not name a model.`,
        };
      }
      return {ok: true, ...probe.endpoint};
    }
    return {
      ok: true,
      provider: endpoint.provider,
      baseUrl: endpoint.url,
      model,
      contextTokens: listed?.contextTokens ?? endpoint.contextTokens,
      apiKey: key.value,
      ...pricedField(settings.pricing, {
        provider: endpoint.provider,
        model,
        catalog: cached?.status.catalog,
      }),
    };
  }

  /** The card's copy of the situation, cached for a few seconds. */
  async status(): Promise<ModelServerStatus> {
    const settings = await this.options.readSettings();
    const key = keyFor(settings.modelServer);
    if (
      this.cached !== undefined &&
      this.cached.key === key &&
      Date.now() - this.cached.at < this.cacheMs
    ) {
      return this.cached.probe.status;
    }
    return (await this.probe(settings.modelServer)).status;
  }

  /** A fresh probe, whatever the cache says. The card's button uses this. */
  async refresh(): Promise<ModelServerStatus> {
    const settings = await this.options.readSettings();
    this.cached = undefined;
    return (await this.probe(settings.modelServer)).status;
  }

  /**
   * The watcher's read.
   *
   * A local server is looked at again, because its coming and going is the
   * thing the badge exists to show. A hosted provider is not: the app would be
   * making a request to somebody else's service every twenty seconds for a
   * status nobody asked to refresh, so the cached answer stands until a launch,
   * a Test, or a settings change produces a new one.
   */
  async poll(): Promise<ModelServerStatus> {
    const settings = await this.options.readSettings();
    const endpoint = activeModelEndpoint(settings.modelServer);
    if (
      endpoint.provider !== LOCAL_PROVIDER_ID &&
      this.cached !== undefined &&
      this.cached.key === keyFor(settings.modelServer)
    ) {
      return this.cached.probe.status;
    }
    return await this.refresh();
  }

  /** Forgets a cached answer, after a settings or key write. */
  invalidate(): void {
    this.cached = undefined;
  }

  /**
   * Deletes one old chat download and answers the new situation.
   *
   * The id is an enum and the path is joined under the model root, so a window
   * cannot ask for a path of its own. The `rm` is force-and-recursive because
   * these are the app's own directories; a missing one is already removed. It
   * never touches `recall/`: that is a separate directory and a separate model
   * this build still uses.
   */
  async removeLeftOver(id: LeftOverModelId): Promise<ModelServerStatus> {
    try {
      await rm(join(this.options.modelRoot, id), {
        recursive: true,
        force: true,
      });
    } catch (failure) {
      throw new Error(
        `Could not remove ${id}: ${describe(failure)}. Close anything using ` +
          'those files and try again.',
      );
    }
    return await this.refresh();
  }

  /** Stops nothing: there is no process here. Kept for the service's shutdown. */
  dispose(): void {
    this.cached = undefined;
    this.inflight = undefined;
  }

  private async probe(settings: ModelServerSettings): Promise<Probe> {
    const key = keyFor(settings);
    if (this.inflight !== undefined && this.inflight.key === key) {
      return await this.inflight.promise;
    }
    const promise = this.probeNow(settings);
    this.inflight = {key, promise};
    try {
      const probe = await promise;
      if (this.inflight?.promise === promise) {
        this.inflight = undefined;
      }
      this.cached = {key, at: Date.now(), probe};
      return probe;
    } catch (failure) {
      if (this.inflight?.promise === promise) {
        this.inflight = undefined;
      }
      throw failure;
    }
  }

  private async probeNow(settings: ModelServerSettings): Promise<Probe> {
    const endpoint = activeModelEndpoint(settings);
    const leftOver = await this.leftOver();
    return endpoint.provider === LOCAL_PROVIDER_ID
      ? await this.probeLocal(endpoint, leftOver)
      : await this.probeHosted(endpoint, leftOver);
  }

  /**
   * One endpoint, probed without touching the badge's cache.
   *
   * A routed candidate is not the endpoint the card is about, and letting its
   * probe overwrite the cached status would make the badge describe whichever
   * tier happened to be checked last.
   */
  private async probeEndpoint(endpoint: ActiveModelEndpoint): Promise<Probe> {
    const leftOver = await this.leftOver();
    return endpoint.provider === LOCAL_PROVIDER_ID
      ? await this.probeLocal(endpoint, leftOver)
      : await this.probeHosted(endpoint, leftOver);
  }

  /** The current local path, unchanged: `/models`, then `/props`. */
  private async probeLocal(
    endpoint: ModelServerConfig & {provider: ModelProviderId},
    leftOver: LeftOverModelId[],
  ): Promise<Probe> {
    const {url} = endpoint;
    let response: Response;
    try {
      response = await this.fetchImpl(`${url}/models`, {
        method: 'GET',
        headers: {Accept: 'application/json'},
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (failure) {
      this.options.log?.(
        `[marimo] the model server at ${url} did not answer: ${describe(failure)}`,
      );
      return {
        status: {
          state: 'off',
          provider: LOCAL_PROVIDER_ID,
          url,
          models: [],
          detail: nothingListening(url),
          leftOver,
        },
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        status: failed(
          LOCAL_PROVIDER_ID,
          url,
          leftOver,
          `The server at ${url} asks for an API key. This build sends none: ` +
            'start it without one.',
        ),
      };
    }

    if (!response.ok) {
      return {
        status: failed(
          LOCAL_PROVIDER_ID,
          url,
          leftOver,
          response.status === 404
            ? `${url} answered, but not like an OpenAI-compatible server: ` +
              'GET /models returned 404. Check the address, including /v1.'
            : `${url} answered ${String(response.status)} on GET /models. ` +
              'Check the address in Settings → Model server.',
        ),
      };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return {
        status: failed(
          LOCAL_PROVIDER_ID,
          url,
          leftOver,
          `${url} answered with something that is not OpenAI-compatible ` +
            'JSON. Check that the address is the server’s API base, ending in /v1.',
        ),
      };
    }

    const entries = readModels(body);
    if (entries.length === 0 && endpoint.model.length === 0) {
      return {
        status: failed(
          LOCAL_PROVIDER_ID,
          url,
          leftOver,
          `The server at ${url} reports no models. Start it with a model ` +
            'loaded, then try again.',
        ),
      };
    }

    const chosen =
      endpoint.model.length > 0
        ? entries.find((entry) => entry.id === endpoint.model)
        : entries[0];
    const model = endpoint.model.length > 0 ? endpoint.model : entries[0]?.id;
    if (model === undefined || model.length === 0) {
      return {
        status: failed(
          LOCAL_PROVIDER_ID,
          url,
          leftOver,
          `The server at ${url} reports no models. Start it with a model ` +
            'loaded, then try again.',
        ),
      };
    }

    const props = await this.props(url);
    const reported = props.nCtx ?? chosen?.maxModelLen;
    const contextTokens =
      reported !== undefined && reported > 0
        ? reported
        : endpoint.contextTokens;

    return {
      status: {
        state: 'ready',
        provider: LOCAL_PROVIDER_ID,
        url,
        model,
        models: entries.map((entry) => entry.id),
        ...catalogField(entries),
        contextTokens,
        contextSource: reported === undefined ? 'settings' : 'server',
        ...(props.tools === undefined
          ? props.chatTemplate === undefined
            ? {}
            : {tools: templateLooksToolCapable(props.chatTemplate)}
          : {tools: props.tools}),
        ...(props.vision === undefined ? {} : {vision: props.vision}),
        leftOver,
      },
      endpoint: {
        provider: LOCAL_PROVIDER_ID,
        baseUrl: url,
        model,
        contextTokens,
        apiKey: '',
      },
    };
  }

  /**
   * A hosted provider, asked what it serves.
   *
   * No `/props`: that endpoint is llama.cpp's, and a provider's root is not the
   * model server this build knows how to read. The model list is the source for
   * the model name and, when a provider reports one, the window. A provider
   * that lists no models is not fatal when the person typed a model name — some
   * gateways do not expose a list — but a blank name and an empty list is a
   * refusal with the fix.
   */
  private async probeHosted(
    endpoint: ModelServerConfig & {provider: ModelProviderId},
    leftOver: LeftOverModelId[],
  ): Promise<Probe> {
    const descriptor = MODEL_PROVIDERS[endpoint.provider];
    const key = await this.readKeyFor(endpoint);
    if (!key.ok) {
      return {
        status: failed(
          endpoint.provider,
          endpoint.url,
          leftOver,
          key.problem,
        ),
      };
    }

    if (endpoint.url.trim().length === 0) {
      return {
        status: failed(
          endpoint.provider,
          endpoint.url,
          leftOver,
          'Add the address of the OpenAI-compatible endpoint in Settings → ' +
            'Model server.',
        ),
      };
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${endpoint.url}/models`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(key.value.length > 0
            ? {Authorization: `Bearer ${key.value}`}
            : {}),
        },
        signal: AbortSignal.timeout(this.hostedTimeoutMs),
        redirect: 'error',
      });
    } catch (failure) {
      this.options.log?.(
        `[marimo] ${descriptor.label} at ${endpoint.url} did not answer: ` +
          describe(failure),
      );
      return {
        status: failed(
          endpoint.provider,
          endpoint.url,
          leftOver,
          `Could not reach ${descriptor.label} at ${endpoint.url}: ` +
            `${describe(failure)}. Check the connection and the address.`,
        ),
      };
    }

    if (!response.ok) {
      /*
       * A provider's refusal is not always about the key. A 403 can be a bad
       * key or an account that cannot use this model, a 402 is payment, and
       * OpenAI's exhausted quota arrives as a 429. The body is what separates
       * them, and the sentence the card shows has to name the right fix.
       */
      const detail = await readErrorText(response);
      const failure = providerFailureKind(response.status, detail);
      return {
        status: failed(
          endpoint.provider,
          endpoint.url,
          leftOver,
          failure === 'billing'
            ? `${descriptor.label} says the account is out of credit or over ` +
              `its quota (${String(response.status)}). Add credit with the ` +
              'provider, or choose another endpoint in Settings → Model server.'
            : failure === 'auth'
              ? response.status === 403
                ? `${descriptor.label} refused the key or the account (403). ` +
                  'Check the key in Settings → Model server, and that the ' +
                  'account can use this model.'
                : `${descriptor.label} refused the API key ` +
                  `(${String(response.status)}). Re-enter it in Settings → ` +
                  'Model server.'
              : response.status === 404
                ? `${descriptor.label} answered, but not like an ` +
                  `OpenAI-compatible provider: GET /models returned 404. Check ` +
                  'the address, including /v1.'
                : response.status === 429
                  ? `${descriptor.label} is limiting requests (429) on GET ` +
                    '/models. Wait a minute, then test again.'
                  : `${descriptor.label} answered ${String(response.status)} on ` +
                    'GET /models. Check the address in Settings → Model server.',
        ),
      };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return {
        status: failed(
          endpoint.provider,
          endpoint.url,
          leftOver,
          `${descriptor.label} answered with something that is not ` +
            'OpenAI-compatible JSON. Check the base address, including /v1.',
        ),
      };
    }

    const entries = readModels(body);
    const model =
      endpoint.model.length > 0 ? endpoint.model : entries[0]?.id ?? '';
    if (model.length === 0) {
      return {
        status: failed(
          endpoint.provider,
          endpoint.url,
          leftOver,
          `${descriptor.label} reported no models. Type the model name the ` +
            'provider uses in Settings → Model server.',
        ),
      };
    }

    const chosen = entries.find((entry) => entry.id === model);
    const reported = chosen?.maxModelLen;
    const contextTokens =
      reported !== undefined && reported > 0
        ? reported
        : endpoint.contextTokens;

    return {
      status: {
        state: 'ready',
        provider: endpoint.provider,
        url: endpoint.url,
        model,
        models: entries.map((entry) => entry.id),
        ...catalogField(entries),
        contextTokens,
        contextSource: reported === undefined ? 'settings' : 'server',
        leftOver,
      },
      endpoint: {
        provider: endpoint.provider,
        baseUrl: endpoint.url,
        model,
        contextTokens,
        apiKey: key.value,
      },
    };
  }

  /**
   * One hosted provider's key, or the sentence that says why there is not one.
   *
   * The three-valued read is preserved rather than flattened: "no key yet" and
   * "a key this process cannot decrypt" are fixed in different places, and only
   * the second one names the store's own reason.
   */
  private async readKeyFor(
    endpoint: ModelServerConfig & {provider: ModelProviderId},
  ): Promise<{ok: true; value: string} | {ok: false; problem: string}> {
    const descriptor = MODEL_PROVIDERS[endpoint.provider];
    if (endpoint.provider === LOCAL_PROVIDER_ID) {
      return {ok: true, value: ''};
    }
    if (this.options.readKey === undefined) {
      return {
        ok: false,
        problem:
          `${descriptor.label} needs a key, and this process has no key store ` +
          'to read one from.',
      };
    }

    let read: SecretRead;
    try {
      read = await this.options.readKey(endpoint.provider);
    } catch (failure) {
      return {
        ok: false,
        problem:
          `Could not read the ${descriptor.label} API key: ` +
          `${describe(failure)}. Re-enter it in Settings → Model server.`,
      };
    }
    if (read.state === 'unreadable') {
      return {
        ok: false,
        problem: `${read.reason} Re-enter it in Settings → Model server.`,
      };
    }
    if (read.state === 'absent' || read.value.trim().length === 0) {
      return descriptor.requiresApiKey
        ? {
            ok: false,
            problem: `${descriptor.label} needs an API key. Add one in ` +
              'Settings → Model server.',
          }
        : {ok: true, value: ''};
    }
    return {ok: true, value: read.value};
  }

  /**
   * `/props`, when the local server has it.
   *
   * llama.cpp answers it with the generation settings and the chat template in
   * use; other compatible servers do not answer it at all. A failure is not a
   * failed probe — the server already proved it answers `/models` — so this
   * quietly falls back to the settings' window and an unknown tool template.
   * Hosted providers never reach this: `/props` is an engine endpoint.
   */
  private async props(url: string): Promise<Props> {
    /*
     * `/props` is an engine endpoint at the server's root, not under `/v1`:
     * llama.cpp answers `http://host:8080/props` while its OpenAI API is
     * `http://host:8080/v1`. Asking `${url}/props` would be a 404 on the one
     * server this build is tested against, and the probe would silently fall
     * back to the settings window and an unknown template.
     */
    const propsUrl = rootOf(url);
    let response: Response;
    try {
      response = await this.fetchImpl(`${propsUrl}/props`, {
        method: 'GET',
        headers: {Accept: 'application/json'},
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch {
      return {};
    }
    if (!response.ok) {
      return {};
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return {};
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return {};
    }
    const record = body as Record<string, unknown>;
    const nested = asRecord(record['default_generation_settings']);
    const nCtx =
      positiveNumber(nested['n_ctx']) ??
      positiveNumber(record['n_ctx']) ??
      positiveNumber(record['context_length']);
    const chatTemplate =
      typeof record['chat_template'] === 'string'
        ? record['chat_template']
        : typeof nested['chat_template'] === 'string'
          ? nested['chat_template']
          : undefined;
    /*
     * llama.cpp reports what its template can do beside the template; a model
     * listing reports its own modalities. Both are more reliable than scanning
     * the template text, which is only the fallback for a server that reports
     * neither.
     */
    const caps = asRecord(record['chat_template_caps']);
    const saidTools =
      caps['supports_tools'] === true || caps['supports_tool_calls'] === true
        ? true
        : caps['supports_tools'] === false && caps['supports_tool_calls'] === false
          ? false
          : undefined;
    const modalities = asRecord(record['modalities']);
    const vision = typeof modalities['vision'] === 'boolean' ? modalities['vision'] : undefined;
    return {
      ...(nCtx === undefined ? {} : {nCtx}),
      ...(chatTemplate === undefined ? {} : {chatTemplate}),
      ...(saidTools === undefined ? {} : {tools: saidTools}),
      ...(vision === undefined ? {} : {vision}),
    };
  }

  /** Which old chat directories are still under the model root. */
  private async leftOver(): Promise<LeftOverModelId[]> {
    let names: string[];
    try {
      names = (
        await readdir(this.options.modelRoot, {withFileTypes: true})
      )
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      // No model directory yet is no leftovers, not a failed read.
      return [];
    }
    return LEFT_OVER_MODEL_IDS.filter((id) => names.includes(id));
  }
}

/** The server's origin, so an engine endpoint outside `/v1` can be reached. */
function rootOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url.replace(/\/+$/u, '');
  }
}

/** What a probe was about, so a settings change cannot reuse it. */
function keyFor(settings: ModelServerSettings): string {
  const endpoint = activeModelEndpoint(settings);
  // The window and the storage choice are part of the key: changing either must
  // not serve a status that still reports the old one.
  return [
    endpoint.provider,
    endpoint.url,
    endpoint.model,
    String(endpoint.contextTokens),
    endpoint.keyStorage,
  ].join('\u0000');
}

function failed(
  provider: ModelProviderId,
  url: string,
  leftOver: LeftOverModelId[],
  detail: string,
): ModelServerStatus {
  return {state: 'failed', provider, url, models: [], detail, leftOver};
}

function nothingListening(url: string): string {
  return `Nothing is answering at ${url}. Start your model server, then try again.`;
}

/**
 * A tool-capable template names the tools block or renders a tool call.
 *
 * A heuristic rather than a guarantee: a template can be tool-capable in a
 * dialect that spells neither, and the warning it feeds is advisory. What it
 * catches is the common failure — a model started with a chat-only template,
 * where every tool call comes back as prose.
 */
function templateLooksToolCapable(template: string): boolean {
  return /\btools?\b|\btool_calls\b/u.test(template);
}

function readModels(body: unknown): ModelEntry[] {
  const record = asRecord(body);
  const data = Array.isArray(record['data']) ? record['data'] : [];
  const entries: ModelEntry[] = [];
  for (const entry of data) {
    const model = asRecord(entry);
    const id = model['id'];
    if (typeof id !== 'string' || id.length === 0) {
      continue;
    }
    const maxModelLen =
      positiveNumber(model['max_model_len']) ??
      positiveNumber(model['context_length']);
    /*
     * OpenRouter publishes its prices in the listing, as dollars per token
     * written as a decimal string. Direct providers publish none, and a listing
     * that says "-1" or "free" is saying "unknown", not "negative" — so anything
     * that is not a finite non-negative number is omitted rather than coerced.
     */
    const pricing = asRecord(model['pricing']);
    const inputPerMillion = perMillion(pricing['prompt']);
    const outputPerMillion = perMillion(pricing['completion']);
    entries.push({
      id,
      ...(maxModelLen === undefined ? {} : {maxModelLen}),
      ...(inputPerMillion === undefined ? {} : {inputPerMillion}),
      ...(outputPerMillion === undefined ? {} : {outputPerMillion}),
    });
  }
  return entries;
}

/**
 * The catalogue a status carries, when the listing carried more than names.
 *
 * A list of bare ids would repeat `models` and teach a reader nothing, so it is
 * absent in that case: the card checks `catalog` for a window or a price and
 * draws nothing when there is nothing to say.
 */
function catalogField(entries: ModelEntry[]): {catalog?: ModelCard[]} {
  const described = entries.filter(
    (entry) =>
      entry.maxModelLen !== undefined ||
      entry.inputPerMillion !== undefined ||
      entry.outputPerMillion !== undefined,
  );
  if (described.length === 0) {
    return {};
  }
  return {
    catalog: entries.map((entry) => ({
      id: entry.id,
      ...(entry.maxModelLen === undefined
        ? {}
        : {contextTokens: entry.maxModelLen}),
      ...(entry.inputPerMillion === undefined
        ? {}
        : {inputPerMillion: entry.inputPerMillion}),
      ...(entry.outputPerMillion === undefined
        ? {}
        : {outputPerMillion: entry.outputPerMillion}),
    })),
  };
}

/**
 * A per-token price from a listing, as dollars per million tokens.
 *
 * The listing's unit is per token; every card and every sum in the app is per
 * million, so the conversion happens once here rather than at each reader.
 * Rounded to six decimals because a float times a million is otherwise a price
 * with a tail of binary noise.
 */
function perMillion(value: unknown): number | undefined {
  const raw = typeof value === 'string' ? Number(value) : value;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return undefined;
  }
  const price = Math.round(raw * 1_000_000 * 1_000_000) / 1_000_000;
  /*
   * The listing is per token and the app is per million, so a figure that lands
   * above the price schema's ceiling is a listing in the wrong unit (or a
   * mistyped decimal), not a model nobody can afford. Passing it on would make
   * `turn.started` fail validation and lose the whole turn, so it is "no price"
   * instead — the same answer the app gives any unpriced model.
   */
  return price > MAX_PRICE_PER_MILLION ? undefined : price;
}

/**
 * The `pricing` field a resolved endpoint carries, when there is a price.
 *
 * A local endpoint never gets one: there is no bill to attach to the tokens, and
 * a stored zero would make every local turn claim it was free at a price nobody
 * set. A hosted model that neither the person nor the listing priced carries
 * none, which is what keeps the Usage card saying "not priced" rather than a
 * number it invented.
 */
function pricedField(
  pricing: PricingSettings,
  options: {
    provider: ModelProviderId;
    model: string;
    catalog?: readonly ModelCard[];
  },
): {pricing?: TokenPrice} {
  const price = turnPrice({...options, pricing});
  return price === undefined ? {} : {pricing: price};
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

function describe(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

/** A failed response's own words, capped so a status sentence stays a sentence. */
async function readErrorText(response: Response): Promise<string> {
  try {
    return (await response.text()).trim().slice(0, 500);
  } catch {
    return response.statusText;
  }
}
