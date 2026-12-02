/**
 * The OpenAI-compatible client for Google ADK-JS, over the local model server.
 *
 * ADK ships Gemini and Apigee model classes only, so an OpenAI-compatible client
 * is a normal `BaseLlm` implementation registered with `LLMRegistry`. Everything
 * here is transport: message translation lives in `openai-mapping.ts`, SSE
 * framing in `sse.ts`.
 *
 * The endpoint is an OpenAI-compatible server on loopback, or a hosted provider
 * the person chose. The transport stays generic on purpose — it is the same
 * dialect, and a different endpoint is a base URL rather than a second client.
 * Thinking arrives as `reasoning_content`; whether `stream_options.include_usage`
 * may be sent is the one endpoint fact that is not universal, because Gemini's
 * and Anthropic's compatibility layers may answer an unsupported field with an
 * error. That choice travels in `streamUsage` rather than being assumed here.
 *
 * Protocol references:
 *   https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md
 */
import {BaseLlm} from '@google/adk';
import type {BaseLlmConnection, LlmRequest, LlmResponse} from '@google/adk';
import {FinishReason} from '@google/genai';
import type {
  FunctionDeclaration,
  GenerateContentResponseUsageMetadata,
  Part,
} from '@google/genai';
import {
  isModelProviderId,
  LOCAL_PROVIDER_ID,
  MODEL_PROVIDERS,
  providerFailureKind,
} from '@marimo/protocol';
import type {ProviderId} from '@marimo/protocol';

import {
  systemInstructionToText,
  toOpenAiMessages,
  toOpenAiTools,
} from './openai-mapping.js';
import type {OpenAiMessage} from './openai-mapping.js';
import {iterateSseData} from './sse.js';

export interface OpenAiCompatLlmOptions {
  model: string;
  /**
   * Where requests go: the loopback address of the person's model server.
   *
   * Required rather than defaulted, because a client built without one would post
   * a conversation to `undefined` — and the mistake would look like a model that
   * is down.
   */
  baseUrl: string;
  /**
   * The credential, or an empty string for a server that takes none.
   *
   * Empty means no `Authorization` header is sent at all, rather than an empty
   * one: a bearer token with nothing in it is refused where an absent header is
   * ignored, and a local server may not look at it either way.
   */
  apiKey?: string;
  /**
   * Which endpoint the address belongs to.
   *
   * Names the provider in an error and decides what a `401` means: a hosted
   * provider refused its key, while a local server was started with one this
   * build sends none of. Left out by a test that is about the wire itself.
   */
  provider?: ProviderId;
  /**
   * Whether to ask for streamed token usage.
   *
   * True unless the endpoint's compatibility layer rejects the field. A quiet
   * token count is the trade against a turn that fails at the first chunk.
   */
  streamUsage?: boolean;
  maxOutputTokens?: number;
  /**
   * How long the endpoint may go quiet in the middle of an answer.
   *
   * Not a deadline for the request. It used to be one — `AbortSignal.timeout` on
   * the whole request, body included — and that cut turns which were working: a
   * local model writing a 12 KB page spends more than two minutes on one
   * request, and the person was shown the transport's own sentence for an answer
   * that was arriving normally. The window here starts with the first word of
   * the answer and each word after it starts it again, so only silence is cut.
   * The wait before that first word is the prompt being processed, which sends
   * nothing and can take minutes on a large one; the turn's own budget bounds
   * that, and this deliberately does not. A frame that carries no words — a
   * role, an empty delta, a usage count — and an SSE keep-alive comment say the
   * connection is open, not that the model is producing, so neither starts or
   * resets this window. Counting them would report a working prefill as silent,
   * and would let a stopped generation keep a stream alive forever.
   */
  stallTimeoutMs?: number;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/** Raised when the engine answers with a non-2xx status or the call fails. */
export class OpenAiCompatRequestError extends Error {
  readonly status: number;
  /**
   * How the turn log should classify this failure.
   *
   * An account problem is the one case where the window can offer the fix
   * rather than only state the problem, so the turn records `model-auth` or
   * `model-billing` and the error banner draws the matching button. Absent for
   * every other failure.
   */
  readonly turnCode?: string;

  constructor(status: number, message: string, turnCode?: string) {
    super(message);
    this.name = 'OpenAiCompatRequestError';
    this.status = status;
    if (turnCode !== undefined) {
      this.turnCode = turnCode;
    }
  }
}

interface StreamToolCallAccumulator {
  id?: string;
  name?: string;
  args: string;
}

const DEFAULT_STALL_MS = 120_000;

/**
 * The quiet clock around one streamed answer.
 *
 * What it times is silence in the answer, not duration: an answer that keeps
 * arriving must never be cut for taking a long time, which is the failure this
 * replaced. Nothing arms it before the first word, because the wait for that
 * word is prompt processing — the turn's budget owns that, and a window here
 * would cut a large context that is being read, not a stream that has stopped.
 */
class StallClock {
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private silent = false;

  constructor(private readonly ms: number) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /**
   * A word of the answer arrived, so the model is producing: start the window
   * again. Only a frame that carries words, thinking or a call calls this — an
   * empty or role-only frame must not hold a stopped stream open.
   */
  beat(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.silent = true;
      this.controller.abort();
    }, this.ms);
  }

  /** Whether the cut was this clock's rather than the caller's. */
  get tripped(): boolean {
    return this.silent;
  }

  /** A timer that outlives the request holds the process awake for its window. */
  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

export class OpenAiCompatLlm extends BaseLlm {
  /**
   * Only documentation, today: the ADK driver constructs this class directly and
   * never consults `LLMRegistry`, so nothing here decides which client runs.
   *
   * Empty, and that is the honest answer rather than an oversight. Model ids are
   * the local catalogue's ids, and no pattern can claim them without also
   * claiming a registry lookup meant for ADK's native Gemini client.
   */
  static override readonly supportedModels: Array<string | RegExp> = [];

  private readonly baseUrl: string;
  private readonly label: string;
  private readonly local: boolean;
  private readonly apiKey: string;
  private readonly streamUsage: boolean;
  private readonly maxOutputTokens?: number;
  private readonly stallTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAiCompatLlmOptions) {
    super({model: options.model});
    // A trailing slash here and a leading one on the path would be a different
    // URL, so the address is normalised at the one place it enters.
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.label =
      options.provider !== undefined && isModelProviderId(options.provider)
        ? MODEL_PROVIDERS[options.provider].label
        : 'The model server';
    this.local =
      options.provider === undefined ||
      options.provider === LOCAL_PROVIDER_ID ||
      options.provider === 'llamacpp';
    this.apiKey = options.apiKey ?? '';
    this.streamUsage = options.streamUsage ?? true;
    this.maxOutputTokens = options.maxOutputTokens;
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  override async *generateContentAsync(
    llmRequest: LlmRequest,
    stream = false,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void, undefined> {
    // The wire call always streams, even when ADK asks for a single response.
    // One path means the reasoning channel and the usage chunk are always
    // available; a non-streaming caller just receives the aggregated final
    // response instead of the partial chunks before it.
    const body = this.buildRequestBody(llmRequest, true);
    const clock = new StallClock(this.stallTimeoutMs);
    try {
      let response: Response;
      try {
        response = await this.post(body, clock, abortSignal);
      } catch (error) {
        /*
         * ADK catches a thrown model error and raises an event with its own
         * `UNKNOWN_ERROR` code, losing the reason. A response carrying our code
         * passes through that layer, so the driver can record `model-auth` or
         * `model-billing` and the window can offer the key field or the endpoint
         * instead of a generic failure.
         */
        if (
          error instanceof OpenAiCompatRequestError &&
          error.turnCode !== undefined
        ) {
          yield {errorCode: error.turnCode, errorMessage: error.message};
          return;
        }
        throw error;
      }

      if (stream) {
        yield* this.streamResponse(response, clock, abortSignal);
        return;
      }

      let final: LlmResponse | undefined;
      for await (const chunk of this.streamResponse(
        response,
        clock,
        abortSignal,
      )) {
        final = chunk;
      }
      if (final) {
        yield final;
      }
    } finally {
      clock.stop();
    }
  }

  /**
   * These endpoints expose no bidirectional/live transport. ADK only calls this
   * for live-audio agents, which this app does not run.
   */
  override async connect(): Promise<BaseLlmConnection> {
    throw new Error(
      `${this.label} does not support live (bidirectional) connections.`,
    );
  }

  private buildRequestBody(
    llmRequest: LlmRequest,
    stream: boolean,
  ): Record<string, unknown> {
    const messages: OpenAiMessage[] = [];

    const system = systemInstructionToText(
      llmRequest.config?.systemInstruction,
    );
    if (system.length > 0) {
      messages.push({role: 'system', content: system});
    }
    messages.push(...toOpenAiMessages(llmRequest.contents));

    const tools = toOpenAiTools(functionDeclarations(llmRequest));

    const body: Record<string, unknown> = {
      model: llmRequest.model ?? this.model,
      messages,
      stream,
    };

    /*
     * No `temperature`, and the absence is the decision rather than an
     * oversight: it used to travel with every request from one app-wide setting,
     * which meant a single number overrode whatever each endpoint had tuned for
     * the model it is actually serving. The endpoints' own defaults are the
     * better answer, and there is nothing here to keep in step with them.
     */
    const maxTokens =
      llmRequest.config?.maxOutputTokens ?? this.maxOutputTokens;
    if (typeof maxTokens === 'number') {
      body.max_tokens = maxTokens;
    }
    if (tools.length > 0) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    if (stream && this.streamUsage) {
      /*
       * llama.cpp accepts `stream_options.include_usage` and answers a trailing
       * usage-only chunk, which is what puts token counts in the window. A
       * provider whose compatibility layer refuses an unsupported field would
       * fail every turn, so the descriptor decides and this only obeys.
       */
      body.stream_options = {include_usage: true};
    }

    return body;
  }

  private async post(
    body: Record<string, unknown>,
    clock: StallClock,
    abortSignal?: AbortSignal,
  ): Promise<Response> {
    /*
     * One signal for the request, from two sources that mean different things:
     * the caller's Stop and this clock's silence. `any` carries whichever fired
     * as the reason, and the clock has not been armed yet — it starts with the
     * first word of the answer — so only a Stop can arrive here.
     */
    const signal =
      abortSignal === undefined
        ? clock.signal
        : AbortSignal.any([abortSignal, clock.signal]);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    /*
     * The key is sent only when there is one. A local server usually takes no
     * credential, and `Authorization: Bearer ` with nothing after it is refused
     * where an absent header is ignored.
     */
    if (this.apiKey.length > 0) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new OpenAiCompatRequestError(
        0,
        `${this.label} request failed: ${reason}`,
      );
    }

    if (!response.ok) {
      /*
       * A refused key is a different instruction from a failed request: the
       * person has to change a setting, and a bare "returned 401" leaves them to
       * discover which one. An empty account is a third instruction, and the
       * body is the only thing that separates it from a wrong key: OpenAI uses
       * a 429 for an exhausted quota, Anthropic a 400 for a credit balance.
       * The probe already reads this for `/models`; a turn with a model name
       * never probes, so this is the only place it is said.
       */
      const detail = await readErrorBody(response);
      if (this.local) {
        if (response.status === 401 || response.status === 403) {
          throw new OpenAiCompatRequestError(
            response.status,
            `The server at ${this.baseUrl} asks for an API key (${response.status}). This build sends none: start it without one.`,
            'model-auth',
          );
        }
      } else {
        const failure = providerFailureKind(response.status, detail);
        if (failure === 'billing') {
          throw new OpenAiCompatRequestError(
            response.status,
            `${this.label} says the account is out of credit or over its quota ` +
              `(${response.status}). Add credit with the provider, or choose ` +
              'another endpoint in Settings → Model server.',
            'model-billing',
          );
        }
        if (failure === 'auth') {
          throw new OpenAiCompatRequestError(
            response.status,
            response.status === 403
              ? `${this.label} refused the key or the account (403). Check the ` +
                  'key in Settings → Model server, and that the account can use ' +
                  'this model.'
              : `${this.label} refused the API key (${response.status}). Update ` +
                  'it in Settings → Model server.',
            'model-auth',
          );
        }
      }
      throw new OpenAiCompatRequestError(
        response.status,
        `${this.label} returned ${response.status}: ${detail}`,
      );
    }

    return response;
  }

  private async *streamResponse(
    response: Response,
    clock: StallClock,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void, undefined> {
    if (!response.body) {
      throw new OpenAiCompatRequestError(
        response.status,
        `${this.label} returned a streaming response with no body.`,
      );
    }

    let text = '';
    let reasoning = '';
    let usage: GenerateContentResponseUsageMetadata | undefined;
    let finishReason: FinishReason | undefined;
    const toolCalls = new Map<number, StreamToolCallAccumulator>();

    try {
      for await (const payload of iterateSseData(response.body)) {
        if (abortSignal?.aborted) {
          return;
        }
        let chunk: OpenAiStreamChunk;
        try {
          chunk = JSON.parse(payload) as OpenAiStreamChunk;
        } catch {
          // A keep-alive or malformed frame is not worth failing the turn over.
          continue;
        }

        if (chunk.usage) {
          usage = toUsageMetadata(chunk.usage);
        }

        const choice = chunk.choices?.[0];
        if (!choice) {
          continue;
        }

        const delta = choice.delta ?? {};

        /*
         * Words, thinking or a call is the answer arriving; a frame that carries
         * only a role, an empty delta or a usage count is the request still being
         * set up or a keep-alive. Those must not restart the quiet window: the
         * empty role frame a server sends before prompt processing would arm it
         * during a prefill that is working, and an empty delta would keep a
         * stopped generation alive forever. How long a model works before its
         * first word is the same fact as how long it reads the prompt, so the
         * clock starts at the first word and not before — a reasoning model that
         * thinks silently for two minutes is working, not stuck.
         */
        if (
          (typeof delta.content === 'string' && delta.content.length > 0) ||
          (typeof delta.reasoning_content === 'string' &&
            delta.reasoning_content.length > 0) ||
          (delta.tool_calls?.length ?? 0) > 0
        ) {
          clock.beat();
        }

        /*
         * Read when the endpoint has a reasoning channel, which is a fact about the
         * provider rather than a guess: the name is DeepSeek's convention and
         * llama.cpp emits it under `--reasoning-format deepseek`, while OpenRouter
         * sends the same idea under a different key and Gemini's layer has no
         * equivalent. Reading a field that is never sent costs nothing — a `typeof`
         * check on an absent key — so the flag is what decides whether thinking that
         * arrived is kept.
         */
        if (
          typeof delta.reasoning_content === 'string' &&
          delta.reasoning_content
        ) {
          reasoning += delta.reasoning_content;
          yield {
            content: {
              role: 'model',
              parts: [{text: delta.reasoning_content, thought: true}],
            },
            partial: true,
          };
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          text += delta.content;
          yield {
            content: {role: 'model', parts: [{text: delta.content}]},
            partial: true,
          };
        }

        for (const call of delta.tool_calls ?? []) {
          const index = call.index ?? 0;
          const accumulator = toolCalls.get(index) ?? {args: ''};
          if (call.id) {
            accumulator.id = call.id;
          }
          if (call.function?.name) {
            accumulator.name = call.function.name;
          }
          if (call.function?.arguments) {
            accumulator.args += call.function.arguments;
          }
          toolCalls.set(index, accumulator);
        }

        if (choice.finish_reason) {
          finishReason = mapFinishReason(choice.finish_reason);
        }
      }
    } catch (error) {
      /*
       * A stopped answer is reported, not thrown: the turn already carries the
       * text that did arrive, and ADK would turn this into `UNKNOWN_ERROR`, which
       * is the code that showed the transport's own sentence instead of
       * anything about the person's server.
       */
      if (clock.tripped) {
        yield {
          errorCode: 'model-silent',
          errorMessage: this.silenceSentence(),
        };
        return;
      }
      throw error;
    }

    const parts: Part[] = [];
    // Reasoning first, as a thought part: ADK persists it with the turn, the UI
    // shows it as the reasoning block, and the mapping layer echoes it back as
    // `reasoning_content` on the next request. That echo is not decoration — a
    // backend that rejects a tool-carrying turn whose reasoning is missing is
    // the reason it exists, and it costs one field when nothing needs it.
    if (reasoning.length > 0) {
      parts.push({text: reasoning, thought: true});
    }
    if (text.length > 0) {
      parts.push({text});
    }
    for (const [, accumulator] of [...toolCalls.entries()].sort(
      (a, b) => a[0] - b[0],
    )) {
      if (!accumulator.name) {
        continue;
      }
      parts.push({
        functionCall: {
          id: accumulator.id,
          name: accumulator.name,
          args: parseArguments(accumulator.args),
        },
      });
    }

    yield {
      content: {role: 'model', parts},
      partial: false,
      turnComplete: true,
      finishReason,
      usageMetadata: usage,
    };
  }

  /** What the person is told when their endpoint stopped mid-answer. */
  private silenceSentence(): string {
    const minutes = Math.round(this.stallTimeoutMs / 60_000);
    const seconds = Math.max(1, Math.round(this.stallTimeoutMs / 1_000));
    const window =
      minutes >= 1
        ? `${String(minutes)} minute${minutes === 1 ? '' : 's'}`
        : `${String(seconds)} second${seconds === 1 ? '' : 's'}`;
    const cut =
      `${this.label} sent nothing for ${window} in the middle of its answer, ` +
      'so the request was stopped.';
    return this.local
      ? `${cut} Check that the server is still running, then try again.`
      : `${cut} Try again; if this repeats, choose another model in Settings → Model server.`;
  }
}

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

interface OpenAiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

interface OpenAiToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: {name?: string; arguments?: string};
}

interface OpenAiDelta {
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: OpenAiToolCallDelta[];
}

interface OpenAiChoice {
  index?: number;
  delta?: OpenAiDelta;
  message?: OpenAiDelta & {tool_calls?: OpenAiToolCallDelta[]};
  finish_reason?: string | null;
}

interface OpenAiStreamChunk {
  choices?: OpenAiChoice[];
  usage?: OpenAiUsage | null;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function toUsageMetadata(
  usage: OpenAiUsage,
): GenerateContentResponseUsageMetadata {
  return {
    promptTokenCount: usage.prompt_tokens ?? 0,
    candidatesTokenCount: usage.completion_tokens ?? 0,
    totalTokenCount:
      usage.total_tokens ??
      (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0),
  };
}

function mapFinishReason(reason: string | undefined): FinishReason | undefined {
  switch (reason) {
    case 'stop':
    case 'tool_calls':
      return FinishReason.STOP;
    case 'length':
      return FinishReason.MAX_TOKENS;
    case 'content_filter':
      return FinishReason.SAFETY;
    case undefined:
    case null:
      return undefined;
    default:
      return FinishReason.OTHER;
  }
}

function parseArguments(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {value: parsed};
  } catch {
    return {__raw: trimmed};
  }
}

function functionDeclarations(llmRequest: LlmRequest): FunctionDeclaration[] {
  const declarations: FunctionDeclaration[] = [];
  for (const tool of llmRequest.config?.tools ?? []) {
    const candidate = tool as {functionDeclarations?: FunctionDeclaration[]};
    if (Array.isArray(candidate.functionDeclarations)) {
      declarations.push(...candidate.functionDeclarations);
    }
  }
  return declarations;
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    const text = await response.text();
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return response.statusText || 'no response body';
    }
    return trimmed.slice(0, 500);
  } catch {
    return response.statusText || 'unreadable response body';
  }
}
