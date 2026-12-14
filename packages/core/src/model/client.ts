/**
 * The OpenAI-compatible chat client.
 *
 * One request, streamed. The wire format is llama.cpp's, which is the OpenAI
 * one, so there is no translation layer here and nothing to keep in step: the
 * messages this file sends are the messages the log holds.
 *
 * Two things are specific to a small local model rather than to the format:
 *
 * - **Reasoning comes back on its own channel.** The template emits it as
 *   `reasoning_content`, and it has to be replayed on a later request or the turn
 *   gets worse — the model is being asked to continue a conversation whose
 *   private half has been deleted. `reasoning_content` travels with the message
 *   it belongs to.
 * - **A stream can go quiet.** A server that stops sending without closing the
 *   connection would hold a turn open forever, and the turn's own clock is too
 *   long to be the only guard. The idle clock below aborts the read, not the turn.
 */
import type {ChatMessage} from './messages.js';

export interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: {name: string; arguments: string};
}

export interface OpenAiTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/**
 * The sampling a request asks for, in this app's spelling.
 *
 * Absent fields are absent on the wire: a server told `temperature` and nothing else
 * keeps its own `min_p`, which is what a model the app has no profile for gets. The
 * wire names are OpenAI's, so `topP` travels as `top_p`.
 */
export interface Sampling {
  temperature?: number;
  topP?: number;
  minP?: number;
  topK?: number;
  repeatPenalty?: number;
}

export interface ChatRequest {
  url: string;
  /** Blank means the server's first loaded model. */
  model?: string;
  /** Optional Bearer token for authenticated endpoints; never logged. */
  apiKey?: string;
  messages: ChatMessage[];
  tools?: OpenAiTool[];
  signal: AbortSignal;
  /** Injected by tests; the app uses the platform's. */
  fetchImpl?: typeof fetch;
  /**
   * What to sample with, when the app has an opinion about this model.
   *
   * Left out entirely for a model it does not recognise, because inheriting the
   * server's own defaults is the only defensible answer there.
   */
  sampling?: Sampling;
  /** No bytes for this long is a stalled stream rather than a slow answer. */
  idleTimeoutMs?: number;
  /**
   * Ask for token usage on the last chunk.
   *
   * llama.cpp accepts it and answers a trailing chunk that carries the counts.
   * A provider that rejects the field would fail the whole request, which is why
   * it is a flag rather than an assumption — phase 5 reads it.
   */
  streamUsage?: boolean;
}

/**
 * The sampling fields a request carries, or nothing.
 *
 * Only what was given: an explicit `undefined` would serialise away anyway, but a
 * `0` would not, which is why `min_p 0` has to be sent deliberately rather than
 * dropped by a truthiness test.
 */
function samplingBody(sampling: Sampling | undefined): Record<string, number> {
  if (sampling === undefined) {
    return {};
  }
  const body: Record<string, number> = {};
  if (sampling.temperature !== undefined) {
    body.temperature = sampling.temperature;
  }
  if (sampling.topP !== undefined) {
    body.top_p = sampling.topP;
  }
  if (sampling.minP !== undefined) {
    body.min_p = sampling.minP;
  }
  if (sampling.topK !== undefined) {
    body.top_k = sampling.topK;
  }
  if (sampling.repeatPenalty !== undefined) {
    body.repeat_penalty = sampling.repeatPenalty;
  }
  return body;
}

export type ChatChunk =
  | {type: 'text'; text: string}
  | {type: 'reasoning'; text: string}
  | {type: 'tool_calls'; calls: OpenAiToolCall[]}
  | {type: 'usage'; promptTokens: number; completionTokens: number};

export class ModelServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelServerError';
  }
}

const DEFAULT_IDLE_MS = 90_000;

interface StreamDelta {
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    function?: {name?: string; arguments?: string};
  }>;
}

interface StreamChunk {
  choices?: Array<{delta?: StreamDelta; finish_reason?: string | null}>;
  usage?: {prompt_tokens?: number; completion_tokens?: number};
}

export async function* chatStream(
  request: ChatRequest,
): AsyncGenerator<ChatChunk> {
  const fetchImpl = request.fetchImpl ?? fetch;
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort();
  };
  request.signal.addEventListener('abort', abort, {once: true});

  let idle: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = (): void => {
    if (idle !== undefined) {
      clearTimeout(idle);
    }
    idle = setTimeout(() => {
      controller.abort();
    }, request.idleTimeoutMs ?? DEFAULT_IDLE_MS);
  };

  try {
    resetIdle();
    /*
     * A refused connection is the ordinary way this fails — the server is not running,
     * or it moved — and `fetch` reports it as `TypeError: fetch failed`, which names
     * nothing to check and no action. What it becomes here is a sentence with the address
     * in it and the thing to do about it, because this string lands in the transcript,
     * in the conversation file, and in the text a later compaction sends back to the
     * model.
     */
    const headers: Record<string, string> = {'Content-Type': 'application/json'};
    if (request.apiKey !== undefined && request.apiKey.length > 0) {
      headers.Authorization = `Bearer ${request.apiKey}`;
    }
    const response = await fetchImpl(`${request.url}/chat/completions`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        ...(request.model === undefined || request.model.length === 0
          ? {}
          : {model: request.model}),
        messages: request.messages,
        ...(request.tools === undefined || request.tools.length === 0
          ? {}
          : {
              tools: request.tools,
              tool_choice: 'auto',
              // One call per response. A small model that asks for two at once
              // usually means the second one; the engine can only answer what it
              // was told about, so the server is asked not to.
              parallel_tool_calls: false,
            }),
        ...samplingBody(request.sampling),
        stream: true,
        ...(request.streamUsage === false
          ? {}
          : {stream_options: {include_usage: true}}),
      }),
    }).catch((error: unknown): never => {
      /* A turn the person stopped is not a failure to explain. */
      if (request.signal.aborted) {
        throw error;
      }
      const cause = error instanceof Error ? error.message : String(error);
      throw new ModelServerError(
        `Nothing answered at ${request.url}. Start the model server, or point ` +
          `Settings at the one you are already running. (${cause})`,
      );
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new ModelServerError(
        `The model server answered ${response.status}: ${body.slice(0, 300)}`,
      );
    }
    if (response.body === null) {
      throw new ModelServerError('The model server sent no body to stream.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const calls = new Map<number, OpenAiToolCall>();
    let buffer = '';
    /** `[DONE]` ends the read but not the response: the calls still come out. */
    let finished = false;

    while (!finished) {
      const {done, value} = await reader.read();
      if (done) {
        break;
      }
      resetIdle();
      buffer += decoder.decode(value, {stream: true});

      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const payload = dataOf(raw);
        if (payload === '[DONE]') {
          finished = true;
          break;
        }
        if (payload !== undefined) {
          const chunk = parseChunk(payload);
          if (chunk !== undefined) {
            const delta = chunk.choices?.[0]?.delta;
            if (
              typeof delta?.reasoning_content === 'string' &&
              delta.reasoning_content.length > 0
            ) {
              yield {type: 'reasoning', text: delta.reasoning_content};
            }
            if (
              typeof delta?.content === 'string' &&
              delta.content.length > 0
            ) {
              yield {type: 'text', text: delta.content};
            }
            for (const [index, call] of (delta?.tool_calls ?? []).entries()) {
              accumulate(calls, call, index);
            }
            if (chunk.usage !== undefined) {
              yield {
                type: 'usage',
                promptTokens: chunk.usage.prompt_tokens ?? 0,
                completionTokens: chunk.usage.completion_tokens ?? 0,
              };
            }
          }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }

    if (calls.size > 0) {
      yield {type: 'tool_calls', calls: [...calls.values()]};
    }
  } catch (error) {
    if (controller.signal.aborted && !request.signal.aborted) {
      throw new ModelServerError(
        'The model server stopped sending and the stream was closed. Check that ' +
          'it is still running.',
      );
    }
    throw error;
  } finally {
    if (idle !== undefined) {
      clearTimeout(idle);
    }
    request.signal.removeEventListener('abort', abort);
  }
}

/** The `data:` payload of one server-sent event, if it has one. */
function dataOf(raw: string): string | undefined {
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('data:')) {
      return trimmed.slice('data:'.length).trim();
    }
  }
  return undefined;
}

function parseChunk(payload: string): StreamChunk | undefined {
  try {
    return JSON.parse(payload) as StreamChunk;
  } catch {
    // A comment line or a keep-alive is not JSON and not an error.
    return undefined;
  }
}

/**
 * Folds one streamed tool-call fragment into the call it belongs to.
 *
 * The name arrives once and the arguments arrive in pieces, so the id and name
 * come from the first fragment and the arguments are concatenated. The index is
 * the server's, and it is what keeps two calls in one response apart.
 */
function accumulate(
  calls: Map<number, OpenAiToolCall>,
  fragment: {
    index?: number;
    id?: string;
    function?: {name?: string; arguments?: string};
  },
  fallbackIndex: number,
): void {
  const index = fragment.index ?? fallbackIndex;
  const existing = calls.get(index) ?? {
    id: fragment.id ?? `call_${index}`,
    type: 'function' as const,
    function: {name: '', arguments: ''},
  };
  if (fragment.id !== undefined && fragment.id.length > 0) {
    existing.id = fragment.id;
  }
  if (
    fragment.function?.name !== undefined &&
    fragment.function.name.length > 0
  ) {
    existing.function.name = fragment.function.name;
  }
  existing.function.arguments += fragment.function?.arguments ?? '';
  calls.set(index, existing);
}
