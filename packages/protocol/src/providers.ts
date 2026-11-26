/**
 * The model endpoints this build can answer from, and the fields that differ
 * between them.
 *
 * The default is still a server the person runs on this computer: no account,
 * no key, and a conversation that never leaves the machine. Settings → Model
 * server can instead point a turn at a hosted provider, which is why this file
 * is a catalogue again. Every endpoint here speaks the OpenAI
 * chat-completions dialect, so one transport serves them all and switching is a
 * base URL, a key and a model id rather than a second client.
 *
 * Three facts belong to an endpoint rather than to a preference, so they travel
 * with the id and the transport stays free of `if (provider === ...)`:
 *
 * - `requiresApiKey` — whether the card should refuse a test with no key. A
 *   local server, and the generic `openai_completions` entry, may take none.
 * - `streamUsage` — whether `stream_options.include_usage` may be sent. Gemini's
 *   compatibility layer answers an unsupported field with an error rather than
 *   ignoring it, so a client that always asked for usage would fail every turn
 *   there. Anthropic's compatibility layer and the generic entry are treated the
 *   same way: a quiet token count is a much smaller loss than a broken turn.
 * - `defaultBaseUrl` — the address the picker starts from. For the two editable
 *   entries (`local` and `openai_completions`) it is only a default; for the
 *   named providers it is the address the provider documents.
 *
 * The old ids stay readable. `llamacpp` and `opencode_go` were offered by a
 * previous build and can still appear in a frozen harness version or a turn
 * record; a schema that stopped knowing them would make those files unreadable.
 * Nothing offers them now.
 */
import {z} from 'zod';

/** The local endpoint: the only provider a fresh install starts on. */
export const LOCAL_PROVIDER_ID = 'local';

/** The generic OpenAI-compatible entry, where the base URL is the user's. */
export const OPENAI_COMPLETIONS_PROVIDER_ID = 'openai_completions';

/**
 * Every endpoint Settings can choose, in the order the picker draws it.
 *
 * `local` is first because it is the default and the one that keeps the
 * privacy promise without an account. The rest are alphabetical after it. A
 * test holds this order, because a menu that reorders between builds is a menu
 * somebody has to re-read every time.
 */
export const MODEL_PROVIDER_IDS = [
  LOCAL_PROVIDER_ID,
  'openai',
  'anthropic',
  'gemini',
  'deepseek',
  'openrouter',
  'groq',
  'mistral',
  'xai',
  OPENAI_COMPLETIONS_PROVIDER_ID,
] as const;

export const modelProviderIdSchema = z.enum(MODEL_PROVIDER_IDS);
export type ModelProviderId = z.infer<typeof modelProviderIdSchema>;

/**
 * Ids a document may still name and this build does not offer.
 *
 * `llamacpp` was the old name for a local server, before the local endpoint had
 * an id of its own; `opencode_go` was a hosted provider a previous build showed.
 * Both remain parseable so yesterday's turn and harness files still load.
 */
export const HISTORICAL_PROVIDER_IDS = ['llamacpp', 'opencode_go'] as const;
export type HistoricalProviderId = (typeof HISTORICAL_PROVIDER_IDS)[number];

/** Every id a stored document may carry. */
export const PROVIDER_IDS = [
  ...MODEL_PROVIDER_IDS,
  ...HISTORICAL_PROVIDER_IDS,
] as const;

export const providerIdSchema = z.enum(PROVIDER_IDS);
export type ProviderId = z.infer<typeof providerIdSchema>;

/** Everything about an endpoint that is not a user choice. */
export interface ModelProviderDescriptor {
  id: ModelProviderId;
  /** What the picker shows. */
  label: string;
  /** One line under the picker: where the requests actually go. */
  blurb: string;
  /**
   * The address the config starts at.
   *
   * Blank only for `openai_completions`, which is a question the person answers
   * rather than a provider with one known address.
   */
  defaultBaseUrl: string;
  /** False for a server on this machine that usually takes no key. */
  requiresApiKey: boolean;
  /** The placeholder for an empty key field. */
  keyPlaceholder: string;
  /** Where the key comes from, or what an optional one is for. */
  keyHelp: string;
  /** Whether `stream_options.include_usage` may be sent to this endpoint. */
  streamUsage: boolean;
}

/**
 * The catalogue.
 *
 * `local` is first because it is the default. The order of the rest is the order
 * a person is most likely to look for them, not a recommendation: the card's
 * copy still says the local server is the one that keeps everything here.
 */
export const MODEL_PROVIDERS: Record<ModelProviderId, ModelProviderDescriptor> =
  {
    local: {
      id: 'local',
      label: 'This computer',
      blurb:
        'An OpenAI-compatible server you run here. Nothing you type leaves this computer.',
      defaultBaseUrl: 'http://127.0.0.1:8080/v1',
      requiresApiKey: false,
      keyPlaceholder: '',
      keyHelp: '',
      streamUsage: true,
    },
    openai: {
      id: 'openai',
      label: 'OpenAI',
      blurb: "OpenAI's own API, over the public internet.",
      defaultBaseUrl: 'https://api.openai.com/v1',
      requiresApiKey: true,
      keyPlaceholder: 'sk-...',
      keyHelp: 'From platform.openai.com/api-keys.',
      streamUsage: true,
    },
    anthropic: {
      id: 'anthropic',
      label: 'Anthropic',
      blurb: "Anthropic through its OpenAI-compatible endpoint.",
      defaultBaseUrl: 'https://api.anthropic.com/v1',
      requiresApiKey: true,
      keyPlaceholder: 'sk-ant-...',
      keyHelp: 'From console.anthropic.com/settings/keys.',
      streamUsage: false,
    },
    gemini: {
      id: 'gemini',
      label: 'Google Gemini',
      blurb: "Gemini through Google's OpenAI-compatible endpoint.",
      defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      requiresApiKey: true,
      keyPlaceholder: 'AIza...',
      keyHelp: 'From aistudio.google.com/apikey.',
      streamUsage: false,
    },
    deepseek: {
      id: 'deepseek',
      label: 'DeepSeek',
      blurb: "DeepSeek's own API.",
      defaultBaseUrl: 'https://api.deepseek.com/v1',
      requiresApiKey: true,
      keyPlaceholder: 'sk-...',
      keyHelp: 'From platform.deepseek.com/api_keys.',
      streamUsage: true,
    },
    openrouter: {
      id: 'openrouter',
      label: 'OpenRouter',
      blurb: "One key for many vendors' models, routed by OpenRouter.",
      defaultBaseUrl: 'https://openrouter.ai/api/v1',
      requiresApiKey: true,
      keyPlaceholder: 'sk-or-...',
      keyHelp: 'From openrouter.ai/keys.',
      streamUsage: true,
    },
    groq: {
      id: 'groq',
      label: 'Groq',
      blurb: "Groq's OpenAI-compatible API.",
      defaultBaseUrl: 'https://api.groq.com/openai/v1',
      requiresApiKey: true,
      keyPlaceholder: 'gsk_...',
      keyHelp: 'From console.groq.com/keys.',
      streamUsage: true,
    },
    mistral: {
      id: 'mistral',
      label: 'Mistral',
      blurb: "Mistral's own API.",
      defaultBaseUrl: 'https://api.mistral.ai/v1',
      requiresApiKey: true,
      keyPlaceholder: 'API key',
      keyHelp: 'From console.mistral.ai/api-keys.',
      streamUsage: true,
    },
    xai: {
      id: 'xai',
      label: 'xAI',
      blurb: "xAI's own API.",
      defaultBaseUrl: 'https://api.x.ai/v1',
      requiresApiKey: true,
      keyPlaceholder: 'xai-...',
      keyHelp: 'From console.x.ai.',
      streamUsage: true,
    },
    openai_completions: {
      id: OPENAI_COMPLETIONS_PROVIDER_ID,
      label: 'OpenAI-compatible (openai-completions)',
      blurb:
        'Any server that speaks the OpenAI chat-completions API: a gateway, a ' +
        'proxy, or a server on your own network.',
      defaultBaseUrl: '',
      requiresApiKey: false,
      keyPlaceholder: 'optional',
      keyHelp:
        'Sent as a Bearer token when set. Leave it empty for a server that ' +
        'takes none.',
      streamUsage: false,
    },
  };

export function modelProvider(id: ModelProviderId): ModelProviderDescriptor {
  return MODEL_PROVIDERS[id];
}

/** Whether an id is one Settings can choose, rather than history. */
export function isModelProviderId(id: ProviderId): id is ModelProviderId {
  return (MODEL_PROVIDER_IDS as readonly string[]).includes(id);
}

/**
 * Whether a turn may ask this endpoint for streamed token usage.
 *
 * A historical id, or one this build has never heard of, gets `true`: it reached
 * the turn from an old document rather than from Settings, and the transport's
 * generic assumption is the one that keeps working for a llama.cpp log.
 */
export function streamUsageFor(id: ProviderId): boolean {
  return isModelProviderId(id) ? MODEL_PROVIDERS[id].streamUsage : true;
}

/**
 * What a turn answers with.
 *
 * A pair rather than a model id alone, because a model id means nothing apart
 * from the endpoint that serves it. A hosted id is recorded here now, so a turn
 * says which provider answered rather than pretending every answer came from
 * `local`.
 */
export const agentModelSchema = z.object({
  provider: providerIdSchema,
  model: z.string().trim().min(1),
});

export type AgentModel = z.infer<typeof agentModelSchema>;
