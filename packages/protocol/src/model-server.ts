/**
 * The model endpoint: where a turn is sent, and the rules about it.
 *
 * The default is still an OpenAI-compatible server the person runs on their own
 * computer — llama.cpp on `127.0.0.1:8080`, or anything else that speaks the
 * dialect — so the model is whatever that server loaded rather than a name
 * baked into the build. Settings can now choose a hosted provider instead, with
 * an API key, which is why this file carries a catalogue of endpoints rather
 * than one address.
 *
 * **Two address rules, not one.**
 *
 * - The local endpoint is loopback-only: `localhost`, a `127.*` literal and
 *   `[::1]`. A public host there would make the promise — "nothing you type is
 *   sent to a model service" — false, so the schema refuses it at the door.
 * - A hosted endpoint is any `https` host. Plain `http` is allowed only on
 *   loopback, because a bearer token sent over the open internet in the clear is
 *   a mistake the app can prevent without asking. The generic
 *   `openai_completions` entry follows the same rule, so a self-hosted server on
 *   the LAN is not reachable in this build.
 *
 * **Each endpoint keeps its own settings.** The `configs` record means switching
 * from the local server to a provider and back does not cost the address or
 * model of the one left behind. `active` is the only choice, and every config is
 * filled by the store so the block is always complete.
 *
 * **The key is not here.** The settings document holds whether each key is
 * stored encrypted or readable (the consent the headless runner needs); the key
 * itself is one file per provider under `secrets/`, written and read by the
 * process that owns the keychain.
 */
import {z} from 'zod';

import {secretStorageSchema} from './mcp.js';
import {
  LOCAL_PROVIDER_ID,
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDERS,
  OPENAI_COMPLETIONS_PROVIDER_ID,
  modelProviderIdSchema,
} from './providers.js';
import type {ModelProviderId} from './providers.js';

/**
 * The part of the URL parser this module reads.
 *
 * Declared rather than imported: this package has no DOM or Node types by
 * design, because the sandboxed renderer imports it too, and `URL` is a global
 * in both places. Naming only the fields the address rules use keeps the
 * dependency to the parser rather than to a platform.
 */
interface UrlParts {
  protocol: string;
  username: string;
  password: string;
  hostname: string;
  host: string;
  pathname: string;
  search: string;
  hash: string;
}

const Url = (globalThis as unknown as {URL: new (input: string) => UrlParts})
  .URL;

/** Where a server started with `llama-server --port 8080` answers by default. */
export const DEFAULT_MODEL_SERVER_URL = 'http://127.0.0.1:8080/v1';

/**
 * The window a server is assumed to have when it cannot report one.
 *
 * 32K is what the app was pinned at before, so a machine that upgrades sees the
 * same budget until it points at a server whose `/props` says otherwise. A
 * server that reports its window always wins over this, and a hosted provider
 * that lists a context length does too.
 */
export const DEFAULT_MODEL_SERVER_CONTEXT = 32_768;

/**
 * The tokens the harness keeps back from the server's window.
 *
 * The reply, the tool schemas and the instruction share the same window; a
 * harness allowed to fill all of it would leave no room to answer in. Capped by
 * a quarter of the window so a small context (a 4K model) still gets a usable
 * prompt rather than a negative budget.
 */
export const MODEL_SERVER_RESERVE_TOKENS = 8192;

/**
 * What the address is, or why it cannot be used.
 *
 * One reader for the schema and for the window that shows a field: a second
 * normaliser in the renderer would be a second set of rules, and the one that
 * disagreed would be the one that let an address through.
 */
export type ModelAddressRead =
  {ok: true; url: string} | {ok: false; problem: string};

/** The reason a string is not an address, before the endpoint's host rule. */
type AddressFailure =
  | 'empty'
  | 'invalid'
  | 'scheme'
  | 'credentials'
  | 'query'
  | 'unspecified'
  | 'completions';

interface ParsedAddress {
  protocol: string;
  hostname: string;
  /** The protocol-relative normal form, before the host policy is applied. */
  url: string;
}

/**
 * The address a person typed, before deciding whether this endpoint may use it.
 *
 * The scheme default is the one difference between the two kinds of endpoint: a
 * pasted `localhost:8080` means http, and a pasted `api.openai.com/v1` means
 * https. Everything after that is the same normalisation, so the two readers
 * cannot disagree about what a trailing slash or a path ending in
 * `/chat/completions` means.
 */
function parseModelAddress(
  value: string,
  defaultScheme: 'http' | 'https',
):
  | {ok: true; parsed: ParsedAddress}
  | {ok: false; failure: AddressFailure; trimmed: string} {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return {ok: false, failure: 'empty', trimmed};
  }

  /*
   * A bare IPv6 literal has no brackets, and the URL parser refuses one. The
   * unspecified address is the one that deserves the bind sentence even in
   * that shape: `::` names every interface, and "not an address a browser
   * could reach" would leave the person guessing which rule refused it.
   */
  if (isBareUnspecifiedHost(trimmed)) {
    return {ok: false, failure: 'unspecified', trimmed};
  }

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)
    ? trimmed
    : `${defaultScheme}://${trimmed}`;

  let url: UrlParts;
  try {
    url = new Url(withScheme);
  } catch {
    return {ok: false, failure: 'invalid', trimmed};
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return {ok: false, failure: 'scheme', trimmed};
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return {ok: false, failure: 'credentials', trimmed};
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    return {ok: false, failure: 'query', trimmed};
  }
  /*
   * `0.0.0.0` and `::` are bind addresses, not destinations: they name every
   * interface on the machine. A request to one happens to reach this computer
   * on some systems and fails on others, so the one answer is a sentence rather
   * than a connection whose meaning depends on the platform.
   */
  if (isUnspecifiedHost(url.hostname)) {
    return {ok: false, failure: 'unspecified', trimmed};
  }

  let path = url.pathname.replace(/\/+$/u, '');
  if (path.length === 0) {
    path = '/v1';
  }
  if (/\/chat\/completions$/u.test(path)) {
    return {ok: false, failure: 'completions', trimmed};
  }

  return {
    ok: true,
    parsed: {
      protocol: url.protocol,
      hostname: url.hostname,
      url: `${url.protocol}//${url.host}${path}`,
    },
  };
}

/** The sentence for a failure that does not depend on the endpoint's host rule. */
function failureParagraph(
  failure: AddressFailure,
  trimmed: string,
  hosted: boolean,
): string {
  switch (failure) {
    case 'empty':
      return hosted
        ? 'Enter the address of the provider, for example https://api.openai.com/v1.'
        : 'Enter the address of your model server, for example http://127.0.0.1:8080/v1.';
    case 'invalid':
      return `“${trimmed}” is not an address a browser could reach.`;
    case 'scheme':
      return 'The address has to start with http:// or https://.';
    case 'credentials':
      return hosted
        ? 'Remove the username or password from the address. Put the key in the API key field instead.'
        : 'Remove the username or password from the address. This build sends no key.';
    case 'query':
      return 'Use a plain address: remove the query string and the fragment.';
    case 'unspecified':
      return `“${trimmed}” names every interface rather than one address. Use localhost, 127.0.0.1 or ::1 for a server on this computer.`;
    case 'completions':
      return 'Use the base address ending at /v1, not the chat completions path.';
  }
}

/**
 * The local endpoint's reader.
 *
 * Loopback only. The check is syntactic rather than a DNS lookup: `localhost`,
 * a `127.*` literal and `[::1]` are the whole allowed set, which is also the
 * only set a person starting llama.cpp on their own machine needs.
 */
export function readModelServerUrl(value: string): ModelAddressRead {
  const read = parseModelAddress(value, 'http');
  if (!read.ok) {
    return {
      ok: false,
      problem: failureParagraph(read.failure, read.trimmed, false),
    };
  }
  if (!isLoopbackHost(read.parsed.hostname)) {
    return {
      ok: false,
      problem:
        'Use a server on this computer: localhost, 127.0.0.1 or ::1. ' +
        'Marimo Bot does not talk to a model service in the local setup.',
    };
  }
  return {ok: true, url: read.parsed.url};
}

/**
 * Whether an address stays on this computer.
 *
 * Exported for the one caller that is not an address schema: the Model server
 * card's helper that points the generic OpenAI-compatible entry at a second
 * loopback server for pictures. The helper must not repoint somebody's real
 * provider, and "is this host this computer" is the same question the local
 * endpoint's rule already asks — a second pattern here could answer it
 * differently, which is exactly the drift the one predicate exists to stop.
 *
 * A blank string is not an address, so it is not loopback; a caller offering to
 * fill an unused entry checks for blank first.
 */
export function modelAddressIsLoopback(value: string): boolean {
  try {
    return isLoopbackHost(new Url(value.trim()).hostname);
  } catch {
    return false;
  }
}

/**
 * A hosted provider's reader.
 *
 * `https` on any host; `http` only when the host is this computer. The second
 * half is what keeps a key from being sent in the clear to a gateway somebody
 * typed by accident, and it is why a self-hosted server on the LAN is refused
 * in this build.
 */
export function readHostedModelServerUrl(value: string): ModelAddressRead {
  /*
   * A pasted loopback address usually means a local server, and a local server
   * usually does not have a certificate. Choosing https for every scheme-less
   * string would turn `127.0.0.1:11434/v1` into a TLS failure the person cannot
   * see the cause of; choosing http only where loopback was already allowed is
   * safe, because the address rules refuse it anywhere else.
   */
  const read = parseModelAddress(value, schemeForHosted(value));
  if (!read.ok) {
    return {
      ok: false,
      problem: failureParagraph(read.failure, read.trimmed, true),
    };
  }
  if (
    read.parsed.protocol === 'http:' &&
    !isLoopbackHost(read.parsed.hostname)
  ) {
    return {
      ok: false,
      problem:
        'Use https:// for a provider off this computer. Plain http is ' +
        'accepted only for localhost, 127.0.0.1 and ::1, so a key is never ' +
        'sent over the network in the clear.',
    };
  }
  return {ok: true, url: read.parsed.url};
}

/**
 * The address for one endpoint, by the rules that endpoint has.
 *
 * A blank `openai_completions` address is a real state: the person has chosen
 * the generic entry and not typed where it points yet. It is allowed to be
 * stored so the choice survives, and the probe refuses it with a sentence
 * rather than letting the whole block fall back to the local default.
 */
export function readModelEndpointUrl(
  value: string,
  provider: ModelProviderId,
): ModelAddressRead {
  if (provider === LOCAL_PROVIDER_ID) {
    return readModelServerUrl(value);
  }
  if (
    provider === OPENAI_COMPLETIONS_PROVIDER_ID &&
    value.trim().length === 0
  ) {
    return {ok: true, url: ''};
  }
  return readHostedModelServerUrl(value);
}

/**
 * The scheme a hosted address gets when the person did not type one.
 *
 * `http` only when the parsed host is one the hosted rule already allows plain
 * http for. Everything else gets `https`, so a pasted `api.openai.com/v1` is not
 * sent in the clear.
 */
function schemeForHosted(value: string): 'http' | 'https' {
  const trimmed = value.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  /*
   * The same host test the two rules use, rather than a second pattern beside
   * it: `llama.localhost` is a loopback name here, and a regex that listed only
   * bare `localhost` read a scheme-less one as https and produced a TLS failure
   * on an address plain http was already accepted for.
   */
  try {
    return isLoopbackHost(new Url(withScheme).hostname) ? 'http' : 'https';
  } catch {
    return 'https';
  }
}

/** Whether a hostname is a bind address — every interface rather than one. */
function isUnspecifiedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, '');
  return (
    host === '0.0.0.0' ||
    host === '::' ||
    host === '[::]' ||
    host === '0:0:0:0:0:0:0:0' ||
    host === '[0:0:0:0:0:0:0:0]'
  );
}

/**
 * The unspecified IPv6 address written without the brackets a URL requires.
 *
 * Checked before the parser rather than after: `http://::` is not a URL, so the
 * failure would otherwise be `invalid`, and the one address that is never a
 * destination would be answered as a typo.
 */
function isBareUnspecifiedHost(value: string): boolean {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '')
    .replace(/\/+$/u, '');
  return host === '::' || host === '0:0:0:0:0:0:0:0';
}

/**
 * Whether a hostname names this computer.
 *
 * Loopback literals and `localhost` only. A hostname such as `my-desktop` could
 * resolve to the machine itself, but it could just as easily resolve to another
 * one, and the point of this check is that the promise does not depend on what
 * a name happens to point at today.
 */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, '');
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }
  // WHATWG URL keeps the brackets on an IPv6 hostname.
  if (host === '[::1]' || host === '::1' || host === '[0:0:0:0:0:0:0:1]') {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (ipv4 === null) {
    return false;
  }
  return (
    Number(ipv4[1]) === 127 &&
    [2, 3, 4].every((index) => {
      const part = Number(ipv4[index]);
      return part >= 0 && part <= 255;
    })
  );
}

/**
 * The local address schema.
 *
 * `superRefine` for the sentence and `transform` for the normal form: the
 * settings document stores the address a request will use, so a pasted
 * `localhost:8080/` becomes `http://localhost:8080/v1` once and every caller
 * afterwards reads the same string.
 */
export const modelServerUrlSchema = z
  .string()
  .superRefine((value, context) => {
    const read = readModelServerUrl(value);
    if (!read.ok) {
      context.addIssue({code: 'custom', message: read.problem});
    }
  })
  .transform((value) => {
    const read = readModelServerUrl(value);
    return read.ok ? read.url : value;
  });

/** The hosted address schema, with the same normalisation and its own rule. */
export const hostedModelServerUrlSchema = z
  .string()
  .superRefine((value, context) => {
    const read = readHostedModelServerUrl(value);
    if (!read.ok) {
      context.addIssue({code: 'custom', message: read.problem});
    }
  })
  .transform((value) => {
    const read = readHostedModelServerUrl(value);
    return read.ok ? read.url : value;
  });

/** One endpoint's preferences. The key itself is never in this document. */
export const modelServerConfigSchema = z.object({
  /**
   * The base address requests go to, normalised by the endpoint's rule.
   *
   * Blank only for `openai_completions`, which is a question the person answers
   * rather than a provider with one known address.
   */
  url: z.string(),
  /**
   * The model a request names.
   *
   * Blank is a real answer rather than a missing one: the server or provider
   * reports what it has, and a person with one loaded model should not have to
   * type its file name. The probe fills it from `/v1/models`.
   */
  model: z.string().trim().max(200).default(''),
  contextTokens: z
    .number()
    .int()
    .min(2048)
    .max(1_048_576)
    .default(DEFAULT_MODEL_SERVER_CONTEXT),
  /**
   * How the key is stored on disk.
   *
   * `keychain` is the default and the only thing the app writes unless it is
   * asked otherwise. `plaintext` is the per-endpoint consent that lets the
   * headless runner read it, because the runner has no `app` object and
   * therefore no keychain. The local endpoint has no key and ignores this.
   */
  keyStorage: secretStorageSchema.default('keychain'),
});

export type ModelServerConfig = z.infer<typeof modelServerConfigSchema>;

/**
 * The model server block: which endpoint answers, and what each one holds.
 *
 * A record rather than one flat set of fields, because every endpoint keeps its
 * own address and model: trying a provider and coming back must not cost the
 * local address somebody typed. `active` is the only choice; the rest is memory.
 */
export const modelServerSettingsSchema = z
  .object({
    active: modelProviderIdSchema.default(LOCAL_PROVIDER_ID),
    configs: z.record(modelProviderIdSchema, modelServerConfigSchema),
  })
  .superRefine((value, context) => {
    for (const provider of MODEL_PROVIDER_IDS) {
      const read = readModelEndpointUrl(value.configs[provider].url, provider);
      if (!read.ok) {
        context.addIssue({
          code: 'custom',
          path: ['configs', provider, 'url'],
          message: read.problem,
        });
      }
    }
  })
  .transform((value) => ({
    ...value,
    configs: Object.fromEntries(
      MODEL_PROVIDER_IDS.map((provider) => {
        const config = value.configs[provider];
        const read = readModelEndpointUrl(config.url, provider);
        return [provider, {...config, url: read.ok ? read.url : config.url}];
      }),
    ) as Record<ModelProviderId, ModelServerConfig>,
  }));

export type ModelServerSettings = z.infer<typeof modelServerSettingsSchema>;

/** A patch of one endpoint's fields: any subset, merged over what is stored. */
export const modelServerConfigPatchSchema = z.object({
  url: z.string().optional(),
  model: z.string().trim().max(200).optional(),
  contextTokens: z.number().int().min(2048).max(1_048_576).optional(),
  keyStorage: secretStorageSchema.optional(),
});

/**
 * A patch of the block.
 *
 * `configs` is a partial record, so choosing a provider sends one entry rather
 * than all ten, and a stale window's copy of the others cannot win. The URL of
 * any entry that carries one is checked here, against that entry's own endpoint,
 * so the IPC refusal is a sentence rather than a whole-block parse error.
 */
export const modelServerPatchSchema = z
  .object({
    active: modelProviderIdSchema.optional(),
    configs: z
      .partialRecord(modelProviderIdSchema, modelServerConfigPatchSchema)
      .optional(),
  })
  .superRefine((value, context) => {
    const configs = value.configs;
    if (configs === undefined) {
      return;
    }
    for (const provider of MODEL_PROVIDER_IDS) {
      const config = configs[provider];
      if (config?.url === undefined) {
        continue;
      }
      const read = readModelEndpointUrl(config.url, provider);
      if (!read.ok) {
        context.addIssue({
          code: 'custom',
          path: ['configs', provider, 'url'],
          message: read.problem,
        });
      }
    }
  });

export type ModelServerPatch = z.infer<typeof modelServerPatchSchema>;

export function defaultModelServerSettings(): ModelServerSettings {
  return {
    active: LOCAL_PROVIDER_ID,
    configs: Object.fromEntries(
      MODEL_PROVIDER_IDS.map((provider) => [
        provider,
        {
          url: MODEL_PROVIDERS[provider].defaultBaseUrl,
          model: '',
          contextTokens: DEFAULT_MODEL_SERVER_CONTEXT,
          keyStorage: 'keychain',
        } satisfies ModelServerConfig,
      ]),
    ) as Record<ModelProviderId, ModelServerConfig>,
  };
}

/** One endpoint's stored settings, plus the id that says which rule applies. */
export interface ActiveModelEndpoint extends ModelServerConfig {
  provider: ModelProviderId;
}

/** The endpoint a turn will use, from the one choice the block holds. */
export function activeModelEndpoint(
  settings: ModelServerSettings,
): ActiveModelEndpoint {
  return {provider: settings.active, ...settings.configs[settings.active]};
}

/** Whether the server answered, and how. */
export type ModelServerState = 'off' | 'ready' | 'failed';

/**
 * One model an endpoint listed, with what the listing said about it.
 *
 * A window and a price are facts the endpoint can volunteer and this app must
 * not invent: llama.cpp reports the context it loaded, OpenRouter reports what
 * a token costs, and most providers report neither. Absent means the endpoint
 * said nothing, which is a state the card can describe; zero would be a claim
 * that a model is free.
 */
export interface ModelCard {
  id: string;
  /** The context the listing reported for this model, when it reported one. */
  contextTokens?: number;
  /** Dollars per million input tokens, from the listing. */
  inputPerMillion?: number;
  /** Dollars per million output tokens, from the listing. */
  outputPerMillion?: number;
}

/**
 * The model situation, as the card and the badge draw it.
 *
 * `state` is about the endpoint, not a process this app owns: `off` is nothing
 * answering, `ready` is an endpoint that named a model, and `failed` is an
 * endpoint that answered but not with something this app can use. The
 * distinction matters because the fixes differ — start the server, check the
 * address, add a key, or start the server with a model loaded.
 */
export interface ModelServerStatus {
  state: ModelServerState;
  /** Which endpoint this status is about. */
  provider: ModelProviderId;
  /** The normalised address that was probed. */
  url: string;
  /** The model a request will name, when the endpoint named one. */
  model?: string;
  /** Every model the endpoint reported, in its own order. */
  models: string[];
  /**
   * What the listing said about those models, when it said anything.
   *
   * Absent when the endpoint reported only names, so a reader cannot mistake an
   * empty card for a free model. The routing card and the price list read this;
   * the badge and the composer do not.
   */
  catalog?: ModelCard[];
  /** The window a turn will be given. */
  contextTokens?: number;
  /** Whether that number came from the endpoint or from the settings. */
  contextSource?: 'server' | 'settings';
  /**
   * Whether the local server's chat template looks tool-capable.
   *
   * Absent when the endpoint does not report a template (every hosted provider,
   * and a local server without `/props`), `false` when it reports one with no
   * tools block. A false here is a warning rather than a refusal: the turn can
   * still run, it will just get prose where a tool call was wanted.
   */
  tools?: boolean;
  /**
   * Whether the endpoint says it can read pictures.
   *
   * Absent when the endpoint does not report its modalities — which is every
   * hosted provider. `false` is a warning: a picture sent to it will be the
   * endpoint's error rather than an answer.
   */
  vision?: boolean;
  /** The sentence a person reads when the state is not `ready`. */
  detail?: string;
  /**
   * Old downloaded chat files still on disk.
   *
   * They are not models this build can run. The card lists them so the person
   * can reclaim the space; removing one is an explicit action, never a
   * migration that deletes files on its own.
   */
  leftOver: LeftOverModelId[];
}

/** The models an older build installed, kept so their files can be removed. */
export const RETIRED_MODEL_IDS = [
  'lfm3-1.7b',
  'lfm3-vl-2b',
  'lfm3-audio-2b',
  'lfm3-omni-2b',
] as const;
export const retiredModelIdSchema = z.enum(RETIRED_MODEL_IDS);
export type RetiredModelId = z.infer<typeof retiredModelIdSchema>;

export const RETIRED_MODEL_LABELS: Record<RetiredModelId, string> = {
  'lfm3-1.7b': 'LFM3 1.7B',
  'lfm3-vl-2b': 'LFM3 VL 2B',
  'lfm3-audio-2b': 'LFM3 Audio 2B',
  'lfm3-omni-2b': 'LFM3 Omni 2B',
};

/**
 * Every old chat download the cleanup list can remove.
 *
 * `engine` is the chat engine the app used to unpack at `model/engine`. It is
 * not recall's engine: that one lives at `model/recall/engine` and is what the
 * search feature still runs. Keeping the two apart is why the removal can be a
 * plain `rm` of the named path.
 */
export const LEFT_OVER_MODEL_IDS = [
  'engine',
  'qwen2.5-vl-7b',
  ...RETIRED_MODEL_IDS,
] as const;
export const leftOverModelIdSchema = z.enum(LEFT_OVER_MODEL_IDS);
export type LeftOverModelId = z.infer<typeof leftOverModelIdSchema>;

export const LEFT_OVER_MODEL_LABELS: Record<LeftOverModelId, string> = {
  engine: 'The old llama.cpp engine',
  'qwen2.5-vl-7b': 'Qwen2.5 VL 7B',
  ...RETIRED_MODEL_LABELS,
};

/**
 * The prompt budget a harness gets for a server window.
 *
 * The reserve is capped at a quarter of the window rather than applied whole:
 * an 8K server would otherwise be told to compact at 0 tokens, and a 4K one at
 * less than that. The floor keeps the harness able to hold a short conversation
 * even on a server someone started with a tiny context.
 */
export function workContextTokens(contextTokens: number): number {
  const reserve = Math.min(
    MODEL_SERVER_RESERVE_TOKENS,
    Math.floor(contextTokens / 4),
  );
  return Math.max(1024, contextTokens - reserve);
}
