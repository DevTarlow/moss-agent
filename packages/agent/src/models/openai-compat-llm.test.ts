/**
 * The one OpenAI-compatible client, and what it puts on the wire.
 *
 * Every provider in the catalogue speaks this dialect, so this file is where the
 * differences between them have to be pinned: whether usage may be asked for,
 * whether a reasoning channel exists, which header a conversation is named in,
 * and whether a key travels at all. Each is a fact about an *endpoint* rather
 * than a preference, and each is invisible until the wrong one is sent — Gemini's
 * compatibility layer answers an unsupported field with an error, so asking it
 * for usage fails every turn rather than one.
 */
import type {LlmRequest} from '@google/adk';
import {describe, expect, it} from 'vitest';

import {
  OpenAiCompatLlm,
  OpenAiCompatRequestError,
} from './openai-compat-llm.js';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

const SSE_BODY = [
  'data: {"choices":[{"delta":{"content":"hi"}}]}\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
  'data: [DONE]\n',
];

/** The same stream, with thinking arriving on the channel DeepSeek uses. */
const REASONING_BODY = [
  'data: {"choices":[{"delta":{"reasoning_content":"weighing it"}}]}\n',
  'data: {"choices":[{"delta":{"content":"hi"}}]}\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
  'data: [DONE]\n',
];

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** A client whose transport is replaced, plus what it was asked to send. */
function client(
  options: Partial<ConstructorParameters<typeof OpenAiCompatLlm>[0]> = {},
  sse: string[] = SSE_BODY,
): {llm: OpenAiCompatLlm; calls: Captured[]} {
  const calls: Captured[] = [];
  const fetchImpl = (async (url: unknown, init: RequestInit = {}) => {
    calls.push({
      url: String(url),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    });
    return new Response(streamOf(sse), {status: 200});
  }) as unknown as typeof fetch;

  const llm = new OpenAiCompatLlm({
    model: 'test-model',
    baseUrl: 'http://127.0.0.1:8137/v1',
    fetchImpl,
    ...options,
  });
  return {llm, calls};
}

/**
 * Every part every chunk carried, reduced to the two fields these tests read.
 *
 * The stream yields partial chunks and then one aggregated response, so a caller
 * that looked at the last chunk alone would miss the reasoning delta — which is
 * exactly the shape of a test that passes while the feature is broken.
 */
function thoughtParts(
  chunks: readonly unknown[],
): Array<{text?: string; thought?: boolean}> {
  return chunks.flatMap((chunk) => {
    const parts =
      (chunk as {content?: {parts?: Array<{text?: string; thought?: boolean}>}})
        .content?.parts ?? [];
    return parts.filter((part) => part.thought === true);
  });
}

function request(model = 'test-model'): LlmRequest {
  return {
    model,
    contents: [{role: 'user', parts: [{text: 'hello'}]}],
  } as LlmRequest;
}

/** Drains the generator: the request is sent on the first step, not on `next`. */
async function drain(llm: OpenAiCompatLlm): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const chunk of llm.generateContentAsync(request(), true)) {
    out.push(chunk);
  }
  return out;
}

describe('OpenAiCompatLlm request shape', () => {
  it('posts to the engine address it was given', async () => {
    const {llm, calls} = client();
    await drain(llm);

    expect(calls[0]!.url).toBe('http://127.0.0.1:8137/v1/chat/completions');
  });

  it('normalises a trailing slash rather than doubling it', async () => {
    const {llm, calls} = client({baseUrl: 'http://127.0.0.1:8137/v1/'});
    await drain(llm);

    expect(calls[0]!.url).toBe('http://127.0.0.1:8137/v1/chat/completions');
  });

  /*
   * Usage is asked for per provider, and the negative case is the one that
   * matters: Gemini's compatibility layer documents no `stream_options` support
   * and answers a request carrying it with an error rather than ignoring it, so
   * this is a difference between a working chat and a broken one.
   */
  it('asks for a trailing usage chunk where the endpoint allows it', async () => {
    const {llm, calls} = client({});
    await drain(llm);

    expect(calls[0]!.body['stream_options']).toEqual({include_usage: true});
  });

  it('leaves the usage field out where the endpoint may refuse it', async () => {
    const {llm, calls} = client({streamUsage: false});
    await drain(llm);

    // The turn still streams; only the token count is lost.
    expect(calls[0]!.body).not.toHaveProperty('stream_options');
  });

  /*
   * The absence is the decision, not an oversight.
   *
   * One app-wide `temperature` used to travel with every request, which meant a
   * single number overrode whatever each endpoint had tuned for the model it is
   * actually serving. This is what stops the field coming back by accident,
   * because nothing else would notice: a body carrying it works.
   */
  it('leaves the sampling temperature to the endpoint', async () => {
    const {llm, calls} = client({});
    await drain(llm);

    expect(calls[0]!.body).not.toHaveProperty('temperature');
  });

  it('sends the key as a bearer token when there is one', async () => {
    const {llm, calls} = client({apiKey: 'sk-secret'});
    await drain(llm);

    expect(calls[0]!.headers['Authorization']).toBe('Bearer sk-secret');
  });

  it('sends no Authorization header when there is no key', async () => {
    const {llm, calls} = client({});
    await drain(llm);

    // Not `Bearer ` with nothing after it, and not a key: a local server usually
    // takes no credential, and an empty one is refused where an absent header is
    // ignored.
    expect(calls[0]!.headers).not.toHaveProperty('Authorization');
  });

  /*
   * Thinking arrives on a channel only some endpoints have, and the flag decides
   * whether thinking that *did* arrive is kept. Reading an absent field costs
   * nothing, so this is about not throwing away a thought part — and about not
   * inventing one for an endpoint that never sent it.
   */
  it('keeps thinking that arrived as a thought part', async () => {
    const {llm} = client({}, REASONING_BODY);
    const parts = thoughtParts(await drain(llm));

    expect(parts).toContainEqual({text: 'weighing it', thought: true});
  });

  it('names the model in an error the user will read', async () => {
    const llm = new OpenAiCompatLlm({
      model: 'test-model',
      baseUrl: 'http://127.0.0.1:8137/v1',
      fetchImpl: (async () =>
        new Response('model not loaded', {
          status: 429,
        })) as unknown as typeof fetch,
    });

    await expect(drain(llm)).rejects.toThrow(OpenAiCompatRequestError);
    await expect(drain(llm)).rejects.toThrow(/The model server returned 429/);
  });

  /*
   * A turn with a named model never probes `/models`, so a refused key first
   * appears here. "returned 401" names neither the provider nor the setting
   * that fixes it, and the person is left to work out that the answer is the
   * key field in Settings.
   */
  it('names the provider and the fix when a hosted key is refused', async () => {
    const llm = new OpenAiCompatLlm({
      model: 'gpt-5-mini',
      baseUrl: 'https://api.openai.com/v1',
      provider: 'openai',
      apiKey: 'sk-wrong',
      fetchImpl: (async () =>
        new Response('unauthorized', {
          status: 401,
        })) as unknown as typeof fetch,
    });

    /*
     * A response rather than a throw: ADK replaces a thrown model error with its
     * own UNKNOWN_ERROR event, which would lose the one code the window acts on.
     */
    const responses = await drain(llm);
    expect(responses).toEqual([
      expect.objectContaining({
        errorCode: 'model-auth',
        errorMessage: expect.stringContaining(
          'OpenAI refused the API key (401)',
        ),
      }),
    ]);
    expect((responses[0] as {errorMessage?: string}).errorMessage).toContain(
      'Update it in Settings → Model server',
    );
  });

  /*
   * The status is not enough to tell an empty account from a wrong key. OpenAI
   * reports an exhausted quota as a 429, Anthropic a credit balance as a 400,
   * and DeepSeek and OpenRouter no credit as a 402. All of them need the same
   * answer — credit or another endpoint — rather than the key field the person
   * has already used correctly.
   */
  it('names an empty account as billing, whichever status carries it', async () => {
    const cases = [
      {status: 402, body: '{"error":{"message":"Insufficient Balance"}}'},
      {
        status: 429,
        body: '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
      },
      {
        status: 400,
        body: '{"error":{"message":"Your credit balance is too low to access the API"}}',
      },
      {
        status: 403,
        body: '{"error":{"message":"quota exceeded for this account"}}',
      },
    ];

    for (const {status, body} of cases) {
      const llm = new OpenAiCompatLlm({
        model: 'gpt-5-mini',
        baseUrl: 'https://api.openai.com/v1',
        provider: 'openai',
        apiKey: 'sk-good',
        fetchImpl: (async () =>
          new Response(body, {status})) as unknown as typeof fetch,
      });

      const responses = await drain(llm);
      expect(responses, String(status)).toEqual([
        expect.objectContaining({
          errorCode: 'model-billing',
          errorMessage: expect.stringContaining(
            'OpenAI says the account is out of credit',
          ),
        }),
      ]);
    }
  });

  it('keeps a 403 that says nothing about money an auth failure', async () => {
    const llm = new OpenAiCompatLlm({
      model: 'gpt-5-mini',
      baseUrl: 'https://api.openai.com/v1',
      provider: 'openai',
      apiKey: 'sk-good',
      fetchImpl: (async () =>
        new Response('{"error":{"message":"Forbidden"}}', {
          status: 403,
        })) as unknown as typeof fetch,
    });

    const responses = await drain(llm);
    expect(responses).toEqual([
      expect.objectContaining({
        errorCode: 'model-auth',
        errorMessage: expect.stringContaining(
          'OpenAI refused the key or the account (403)',
        ),
      }),
    ]);
  });

  it('tells the person to start a local server without a key', async () => {
    const llm = new OpenAiCompatLlm({
      model: 'test-model',
      baseUrl: 'http://127.0.0.1:8137/v1',
      provider: 'local',
      fetchImpl: (async () =>
        new Response('unauthorized', {
          status: 401,
        })) as unknown as typeof fetch,
    });

    const responses = await drain(llm);
    expect((responses[0] as {errorMessage?: string}).errorMessage).toMatch(
      /asks for an API key \(401\)/,
    );
    expect((responses[0] as {errorMessage?: string}).errorMessage).toMatch(
      /start it without one/,
    );
  });
});

/*
 * A background look is cancelled by the next message, and the reason is the
 * single generation slot on the person's model server: a cancelled timer is not
 * a cancelled request. What actually frees that slot is the caller's signal
 * reaching `fetch`, so that is the fact pinned here rather than the handler that
 * calls `abort()`.
 */
describe('OpenAiCompatLlm cancellation', () => {
  it('aborts the request it sent when the caller aborts', async () => {
    let sent: AbortSignal | undefined;
    const fetchImpl = (async (_url: unknown, init: RequestInit = {}) => {
      sent = init.signal ?? undefined;
      return new Response(streamOf(SSE_BODY), {status: 200});
    }) as unknown as typeof fetch;
    const llm = new OpenAiCompatLlm({
      model: 'test-model',
      baseUrl: 'http://127.0.0.1:8137/v1',
      fetchImpl,
    });
    const controller = new AbortController();

    for await (const _chunk of llm.generateContentAsync(
      request(),
      true,
      controller.signal,
    )) {
      // The stub stream is short; the signal the request carried is the point.
    }

    expect(sent).toBeDefined();
    expect(sent?.aborted).toBe(false);
    controller.abort();
    /*
     * The same signal `fetch` was handed rather than a copy of it: the caller
     * aborting its controller is the event that closes the connection the
     * server is generating into, and a copy would not close it.
     */
    expect(sent?.aborted).toBe(true);
  });

  it('answers nothing when the caller was already cancelled', async () => {
    const {llm} = client();
    const controller = new AbortController();
    controller.abort();

    const chunks: unknown[] = [];
    for await (const chunk of llm.generateContentAsync(
      request(),
      true,
      controller.signal,
    )) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([]);
  });
});

/*
 * A request to a local model has no honest deadline.
 *
 * The client used to put `AbortSignal.timeout(120s)` on the whole request, body
 * included, and a turn writing three files spends longer than that on one of
 * them: the session log of a real Fern & Paw run shows the first file answered
 * in 111.9 s and the second request cut at exactly 120.0 s, mid-token, with
 * `UNKNOWN_ERROR` and the transport's own sentence — "The operation was aborted
 * due to timeout" — for an answer that was arriving normally. What is worth
 * stopping is silence, so these two tests are the pair: data that keeps arriving
 * outlives the window, and data that stops is reported as the server's silence.
 */
describe('OpenAiCompatLlm and a stream that stops', () => {
  /** Frames delivered at a pace, so the whole body outlives the quiet window. */
  function pacedStream(
    frames: string[],
    gapMs: number,
    signal: AbortSignal | undefined,
  ): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        // What undici does with the signal: a cut ends the read here. Without
        // this the stub would keep feeding a stream the client had abandoned,
        // and the test below would pass whether or not the client cut it.
        signal?.addEventListener(
          'abort',
          () => controller.error(signal.reason),
          {
            once: true,
          },
        );
        let index = 0;
        const send = (): void => {
          if (index >= frames.length) {
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(frames[index++]!));
          setTimeout(send, gapMs);
        };
        setTimeout(send, gapMs);
      },
    });
  }

  it('reads a slow answer to the end while the frames keep coming', async () => {
    const letters = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const frames = letters.map(
      (letter) => `data: {"choices":[{"delta":{"content":"${letter}"}}]}\n`,
    );
    const llm = new OpenAiCompatLlm({
      model: 'test-model',
      baseUrl: 'http://127.0.0.1:8137/v1',
      // 8 frames 30 ms apart is 270 ms of body against a 120 ms window: a timer
      // that was a deadline on the request would cut this, and one that is reset
      // by each frame does not.
      stallTimeoutMs: 120,
      fetchImpl: (async (_url: unknown, init: RequestInit = {}) =>
        new Response(pacedStream(frames, 30, init.signal ?? undefined), {
          status: 200,
        })) as unknown as typeof fetch,
    });

    const responses = await drain(llm);

    expect(responses.some((chunk) => 'errorCode' in (chunk as object))).toBe(
      false,
    );
    const final = responses.at(-1) as {
      content?: {parts?: Array<{text?: string}>};
    };
    expect(final.content?.parts?.[0]?.text).toBe('abcdefgh');
  });

  it('reports an endpoint that goes quiet instead of the transport sentence', async () => {
    const encoder = new TextEncoder();
    const fetchImpl = (async (_url: unknown, init: RequestInit = {}) => {
      const signal = init.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"start"}}]}\n',
            ),
          );
          // What undici does with the signal: the read rejects, rather than
          // waiting beside a server that has stopped answering.
          signal?.addEventListener(
            'abort',
            () => controller.error(signal.reason),
            {
              once: true,
            },
          );
        },
      });
      return new Response(body, {status: 200});
    }) as unknown as typeof fetch;
    const llm = new OpenAiCompatLlm({
      model: 'test-model',
      baseUrl: 'http://127.0.0.1:8137/v1',
      stallTimeoutMs: 40,
      fetchImpl,
    });

    const responses = await drain(llm);

    // The words that did arrive are kept; the turn shows them beside the error.
    const first = responses[0] as {
      content?: {parts?: Array<{text?: string}>};
    };
    expect(first.content?.parts?.[0]?.text).toBe('start');
    expect(responses.at(-1)).toEqual(
      expect.objectContaining({
        errorCode: 'model-silent',
        errorMessage: expect.stringContaining(
          'sent nothing for 1 second in the middle of its answer',
        ),
      }),
    );
  });

  /**
   * A body that sends these frames on a clock and closes at `closeAt`.
   *
   * The stub ends the read when the request's signal fires, because that is
   * what undici does; a body that kept feeding a stream the client had
   * abandoned would let a test pass whether or not anything was cut.
   */
  function scheduledStream(
    frames: Array<{at: number; line: string}>,
    closeAt: number,
    signal: AbortSignal | undefined,
  ): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        let finished = false;
        const finish = (error?: unknown): void => {
          if (finished) {
            return;
          }
          finished = true;
          if (error === undefined) {
            controller.close();
          } else {
            controller.error(error);
          }
        };
        signal?.addEventListener('abort', () => finish(signal.reason), {
          once: true,
        });
        for (const frame of frames) {
          setTimeout(() => {
            if (!finished) {
              controller.enqueue(encoder.encode(frame.line));
            }
          }, frame.at);
        }
        setTimeout(() => finish(), closeAt);
      },
    });
  }

  it('does not start the quiet window before the first word', async () => {
    /*
     * A local server sends a role frame with no content, and keep-alive
     * comments, while it reads a large prompt. Neither is the model saying
     * anything: arming the window on one of them reports a prefill longer than
     * the window as a dead stream. The turn's own budget owns that wait.
     */
    const llm = new OpenAiCompatLlm({
      model: 'test-model',
      baseUrl: 'http://127.0.0.1:8137/v1',
      stallTimeoutMs: 60,
      fetchImpl: (async (_url: unknown, init: RequestInit = {}) =>
        new Response(
          scheduledStream(
            [
              {
                at: 0,
                line: 'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n',
              },
              {at: 20, line: ': keep-alive\n'},
              {
                at: 40,
                line: 'data: {"choices":[{"delta":{"content":""}}]}\n',
              },
              {at: 80, line: ': keep-alive\n'},
              // Four times the window after the frames above, so a clock armed
              // on any of them would have cut the answer before it began.
              {
                at: 240,
                line: 'data: {"choices":[{"delta":{"content":"hello"}}]}\n',
              },
              {at: 250, line: 'data: [DONE]\n'},
            ],
            400,
            init.signal ?? undefined,
          ),
          {status: 200},
        )) as unknown as typeof fetch,
    });

    const responses = await drain(llm);

    expect(responses.some((chunk) => 'errorCode' in (chunk as object))).toBe(
      false,
    );
    const final = responses.at(-1) as {
      content?: {parts?: Array<{text?: string}>};
    };
    expect(final.content?.parts?.[0]?.text).toBe('hello');
  });

  it('still cuts a stopped answer that keeps sending keep-alive comments', async () => {
    /*
     * A comment says the connection is open, not that the model is producing.
     * A hung server that pings forever must still be reported as silent, or the
     * only thing left is the turn's budget and a stream nobody can see.
     */
    const pings = Array.from({length: 30}, (_, index) => ({
      at: (index + 1) * 10,
      line: ': keep-alive\n',
    }));
    const llm = new OpenAiCompatLlm({
      model: 'test-model',
      baseUrl: 'http://127.0.0.1:8137/v1',
      stallTimeoutMs: 40,
      fetchImpl: (async (_url: unknown, init: RequestInit = {}) =>
        new Response(
          scheduledStream(
            [
              {
                at: 0,
                line: 'data: {"choices":[{"delta":{"content":"start"}}]}\n',
              },
              ...pings,
            ],
            600,
            init.signal ?? undefined,
          ),
          {status: 200},
        )) as unknown as typeof fetch,
    });

    const responses = await drain(llm);

    const first = responses[0] as {
      content?: {parts?: Array<{text?: string}>};
    };
    expect(first.content?.parts?.[0]?.text).toBe('start');
    expect(responses.at(-1)).toEqual(
      expect.objectContaining({errorCode: 'model-silent'}),
    );
  });

  it('does not let an empty delta hold a stopped answer open', async () => {
    /*
     * Some servers send a content delta with an empty string as a progress
     * ping. Beating on it is the bug this pins: a generation that stopped after
     * its first word would never be seen as stopped.
     */
    const empties = Array.from({length: 30}, (_, index) => ({
      at: (index + 1) * 10,
      line: 'data: {"choices":[{"delta":{"content":""}}]}\n',
    }));
    const llm = new OpenAiCompatLlm({
      model: 'test-model',
      baseUrl: 'http://127.0.0.1:8137/v1',
      stallTimeoutMs: 150,
      fetchImpl: (async (_url: unknown, init: RequestInit = {}) =>
        new Response(
          scheduledStream(
            [
              {
                at: 0,
                line: 'data: {"choices":[{"delta":{"content":"start"}}]}\n',
              },
              ...empties,
            ],
            // Just after the last ping: with the window reset by every empty
            // delta, the stream would end before a quiet window elapsed.
            340,
            init.signal ?? undefined,
          ),
          {status: 200},
        )) as unknown as typeof fetch,
    });

    const responses = await drain(llm);

    expect(responses.at(-1)).toEqual(
      expect.objectContaining({errorCode: 'model-silent'}),
    );
  });
});

/*
 * The wire always streams, so `stream: false` is not "no streaming": it is one
 * aggregated response instead of the partial chunks plus that response. A
 * background caller that asked for the answer and added up every part it was
 * given would count it twice — which is what `askOnce` did after the v2 port,
 * and what the memory review and the helper's answer were both paying for.
 */
describe('OpenAiCompatLlm without streaming', () => {
  it('yields the answer once, as one aggregated response', async () => {
    const {llm} = client({}, [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n',
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
      'data: [DONE]\n',
    ]);

    const responses: unknown[] = [];
    for await (const response of llm.generateContentAsync(request(), false)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({
      content: {parts: [{text: 'Hello'}]},
      partial: false,
      turnComplete: true,
    });
  });
});
