/**
 * What the model server says about itself.
 *
 * Two reads, and neither is optional for this app. `GET /models` names the model
 * the server actually loaded, which is the name a turn records; `GET /props` gives
 * the context window and the template's capabilities, which is what decides
 * whether tool calls can work at all.
 *
 * `/props` is an engine endpoint at the server's *root*, not under `/v1`. Asking
 * `<url>/props` is a 404 on the only server this app is tested against, and the
 * window would then report an unknown window and an unknown template with nothing
 * to explain why. That is what `endpointOrigin` is for.
 *
 * A failed `/props` is not a failed probe: the model list alone answers the
 * question a person is asking when they press Test connection.
 */
import {endpointOrigin, normaliseEndpoint} from '../endpoint.js';

/** How long the whole probe may take before it is reported as not there. */
const PROBE_TIMEOUT_MS = 4000;

/**
 * The window to assume when the server does not report one.
 *
 * The reference setup runs at 32K, and a fallback that guessed high would let a
 * conversation grow past what the model can hold before anything tried to
 * compact it. A fallback that guessed low only costs an earlier summary.
 */
export const DEFAULT_CONTEXT_TOKENS = 32768;

/**
 * The sampling the server will use when a request does not say.
 *
 * Read because it is the difference between a model that answers and one that repeats
 * itself: llama.cpp's own default is `min_p 0.05`, and for the model this app is tuned
 * for that default is a repetition loop. The app can only offer the advice if it can
 * see the number.
 */
export interface SamplingDefaults {
  temperature?: number;
  topP?: number;
  minP?: number;
}

export interface ModelStatus {
  url: string;
  ok: boolean;
  /** The model the server reports, when it names one. */
  model?: string;
  /** The window the server reports, or the fallback this app was given. */
  contextTokens?: number;
  /** Which of the two answered, because they can disagree. */
  contextSource?: 'server' | 'settings';
  /**
   * Whether the loaded template can render tool calls at all.
   *
   * Absent when `/props` did not answer. False is a warning rather than a
   * refusal: a person may still want to chat, and the app has no business
   * overriding a server it did not start. But a green dot over a bot that cannot
   * touch a file is the failure this field exists to prevent.
   */
  tools?: boolean;
  /**
   * What the server would sample with if a request said nothing.
   *
   * Absent when `/props` did not answer or did not carry them, which is a different
   * fact from "the defaults are fine".
   */
  sampling?: SamplingDefaults;
  checkedAt: string;
  error?: string;
}

interface ModelsBody {
  data?: Array<{id?: string}>;
  /** Some builds of the server answer in the Ollama shape instead. */
  models?: Array<{model?: string; name?: string}>;
}

interface PropsBody {
  n_ctx?: number;
  default_generation_settings?: {
    n_ctx?: number;
    params?: {temperature?: number; top_p?: number; min_p?: number};
  };
  chat_template_caps?: {
    supports_tools?: boolean;
    supports_tool_calls?: boolean;
  };
}

function modelFrom(body: ModelsBody): string | undefined {
  const first = body.data?.[0];
  if (typeof first?.id === 'string' && first.id.length > 0) {
    return first.id;
  }
  const other = body.models?.[0];
  const named = other?.model ?? other?.name;
  return typeof named === 'string' && named.length > 0 ? named : undefined;
}

async function getJson(
  url: string,
  signal: AbortSignal,
  apiKey?: string,
): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (apiKey !== undefined && apiKey.length > 0) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const response = await fetch(url, {signal, headers, redirect: 'error'});
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}.`);
  }
  return response.json();
}

export async function probeModel(
  address: string,
  options: {fallbackTokens: number; apiKey?: string},
): Promise<ModelStatus> {
  const url = normaliseEndpoint(address);
  const checkedAt = new Date().toISOString();
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);

  let model: string | undefined;
  try {
    model = modelFrom(
      (await getJson(`${url}/models`, signal, options.apiKey)) as ModelsBody,
    );
  } catch (error) {
    return {
      url,
      ok: false,
      checkedAt,
      /*
       * The reason, and only the reason. Advice lives where it is read — the setup
       * check has a sentence and a fix, and the first-run panel says what to run — so a
       * message that carried its own instructions was printed twice, in two voices,
       * one of them under the heading it repeated.
       */
      error: describe(error),
    };
  }

  const status: ModelStatus = {
    url,
    ok: true,
    checkedAt,
    contextTokens: options.fallbackTokens,
    contextSource: 'settings',
    ...(model === undefined ? {} : {model}),
  };

  try {
    const props = (await getJson(
      `${endpointOrigin(url)}/props`,
      signal,
      options.apiKey,
    )) as PropsBody;
    const window =
      props.default_generation_settings?.n_ctx ?? props.n_ctx ?? undefined;
    if (typeof window === 'number' && window > 0) {
      status.contextTokens = window;
      status.contextSource = 'server';
    }
    const caps = props.chat_template_caps;
    if (caps !== undefined) {
      status.tools = caps.supports_tools ?? caps.supports_tool_calls ?? true;
    }
    const sampling = samplingFrom(props.default_generation_settings?.params);
    if (sampling !== undefined) {
      status.sampling = sampling;
    }
  } catch {
    // Named separately: this server's model list answered, so it is there. It
    // simply does not report a window, which the fallback covers.
  }

  return status;
}

/**
 * The three numbers worth naming, or undefined when the server sent none.
 *
 * A server that reports `temperature` only is still worth reading: the comparison the
 * person is shown is about `min_p`, and a partial answer is not a reason to drop the
 * rest. `top_p` is spelled `top_p` on the wire and `topP` in this app because the
 * schema is ours and the wire is not.
 */
function samplingFrom(params: unknown): SamplingDefaults | undefined {
  if (typeof params !== 'object' || params === null) {
    return undefined;
  }
  const record = params as Record<string, unknown>;
  const number = (key: string): number | undefined =>
    typeof record[key] === 'number' ? (record[key] as number) : undefined;
  const temperature = number('temperature');
  const topP = number('top_p');
  const minP = number('min_p');
  if (temperature === undefined && topP === undefined && minP === undefined) {
    return undefined;
  }
  return {
    ...(temperature === undefined ? {} : {temperature}),
    ...(topP === undefined ? {} : {topP}),
    ...(minP === undefined ? {} : {minP}),
  };
}

/**
 * Why a probe failed, with the cause when there is one.
 *
 * `fetch` reports a refused connection as `fetch failed` and puts the port in `cause`,
 * so the message alone leaves a person with nothing to check. `fetch failed: connect
 * ECONNREFUSED 127.0.0.1:9` names the thing that is not listening.
 */
function describe(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const cause = (error as {cause?: unknown}).cause;
  const inner = cause instanceof Error ? cause.message : undefined;
  return inner === undefined ? error.message : `${error.message}: ${inner}`;
}
