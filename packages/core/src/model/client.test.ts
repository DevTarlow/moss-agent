import {describe, expect, it} from 'vitest';

import {chatStream} from './client.js';
import {messagesFrom} from './messages.js';
import type {SessionEvent} from '../events.js';

/** A response body built from a list of server-sent events. */
function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${event}\n\n`));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, {status: 200});
}

const chunk = (delta: Record<string, unknown>, usage?: object): string =>
  JSON.stringify({
    choices: [{delta, finish_reason: null}],
    ...(usage === undefined ? {} : {usage}),
  });

describe('the chat client', () => {
  it('separates reasoning from text and assembles the message', async () => {
    const chunks: Array<{type: string; text?: string}> = [];
    const fetchImpl = (async () =>
      sseResponse([
        chunk({reasoning_content: 'Let me think. '}),
        chunk({reasoning_content: 'Two plus two.'}),
        chunk({content: 'Four'}),
        chunk({content: '.'}),
      ])) as unknown as typeof fetch;

    for await (const event of chatStream({
      url: 'http://127.0.0.1:8080/v1',
      messages: [{role: 'user', content: 'Two plus two?'}],
      signal: new AbortController().signal,
      fetchImpl,
    })) {
      chunks.push(
        event.type === 'text' || event.type === 'reasoning'
          ? {type: event.type, text: event.text}
          : {type: event.type},
      );
    }

    expect(chunks).toEqual([
      {type: 'reasoning', text: 'Let me think. '},
      {type: 'reasoning', text: 'Two plus two.'},
      {type: 'text', text: 'Four'},
      {type: 'text', text: '.'},
    ]);
  });

  it('folds streamed tool-call fragments into one call', async () => {
    const calls: unknown[] = [];
    const fetchImpl = (async () =>
      sseResponse([
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'call_1',
              function: {name: 'read_file', arguments: ''},
            },
          ],
        }),
        chunk({tool_calls: [{index: 0, function: {arguments: '{"path":'}}]}),
        chunk({tool_calls: [{index: 0, function: {arguments: '"a.txt"}'}}]}),
      ])) as unknown as typeof fetch;

    for await (const event of chatStream({
      url: 'http://127.0.0.1:8080/v1',
      messages: [{role: 'user', content: 'read it'}],
      signal: new AbortController().signal,
      fetchImpl,
    })) {
      if (event.type === 'tool_calls') {
        calls.push(...event.calls);
      }
    }

    expect(calls).toEqual([
      {
        id: 'call_1',
        type: 'function',
        function: {name: 'read_file', arguments: '{"path":"a.txt"}'},
      },
    ]);
  });

  it('asks for one call per response, because the engine answers one', async () => {
    let sent: Record<string, unknown> = {};
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body)) as Record<string, unknown>;
      return sseResponse([]);
    }) as unknown as typeof fetch;

    for await (const _event of chatStream({
      url: 'http://127.0.0.1:8080/v1',
      messages: [{role: 'user', content: 'hi'}],
      tools: [
        {
          type: 'function',
          function: {name: 'read_file', description: 'Read.', parameters: {}},
        },
      ],
      signal: new AbortController().signal,
      fetchImpl,
    })) {
      // Draining the stream is what sends the request.
    }

    expect(sent.parallel_tool_calls).toBe(false);
    expect(sent.stream).toBe(true);
    expect(sent.tool_choice).toBe('auto');
  });

  it('reports a server that refused the request, with its status', async () => {
    const fetchImpl = (async () =>
      new Response('nope', {status: 503})) as unknown as typeof fetch;

    await expect(async () => {
      for await (const _event of chatStream({
        url: 'http://127.0.0.1:8080/v1',
        messages: [{role: 'user', content: 'hi'}],
        signal: new AbortController().signal,
        fetchImpl,
      })) {
        // Nothing.
      }
    }).rejects.toThrow(/503/u);
  });
});

describe('messagesFrom', () => {
  const event = (
    fields: Record<string, unknown>,
    index: number,
  ): SessionEvent =>
    ({
      id: `e${index}`,
      sessionId: 's',
      at: '2026-01-01T00:00:00.000Z',
      turnId: 't',
      ...fields,
    }) as SessionEvent;

  it('replays reasoning beside the message it belongs to', () => {
    const messages = messagesFrom(
      [
        event({type: 'user.message', text: 'Why is the sky blue?'}, 1),
        event(
          {
            type: 'assistant.message',
            author: 'Moss',
            text: 'Rayleigh scattering.',
            reasoning: 'Short answer is best here.',
          },
          2,
        ),
      ],
      'You are Moss.',
    );

    expect(messages[1]).toEqual({
      role: 'user',
      content: 'Why is the sky blue?',
    });
    expect(messages[2]).toEqual({
      role: 'assistant',
      content: 'Rayleigh scattering.',
      reasoning_content: 'Short answer is best here.',
    });
  });

  it('carries nothing that was not said', () => {
    const messages = messagesFrom(
      [
        event({type: 'session.created', title: 'Test'}, 1),
        event({type: 'turn.started', agentName: 'Moss'}, 2),
        event({type: 'user.message', text: 'Hello'}, 3),
        event({type: 'turn.completed'}, 4),
      ],
      'You are Moss.',
    );

    expect(messages).toEqual([
      {role: 'system', content: 'You are Moss.'},
      {role: 'user', content: 'Hello'},
    ]);
  });
});

describe('the sampling a request carries', () => {
  it('sends min_p 0, which a truthiness check would drop', async () => {
    const sent: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent.push(String(init.body));
      return sseResponse([chunk({content: 'ok'})]);
    }) as unknown as typeof fetch;

    for await (const _event of chatStream({
      url: 'http://127.0.0.1:8080/v1',
      messages: [{role: 'user', content: 'hi'}],
      sampling: {temperature: 1, topP: 0.95, minP: 0},
      signal: new AbortController().signal,
      fetchImpl,
    })) {
      // draining is the point
    }

    const body = JSON.parse(sent[0] ?? '{}') as Record<string, unknown>;
    expect(body.temperature).toBe(1);
    expect(body.top_p).toBe(0.95);
    expect(body.min_p).toBe(0);
  });

  it('says nothing about sampling for a model the app has no opinion about', async () => {
    const sent: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent.push(String(init.body));
      return sseResponse([chunk({content: 'ok'})]);
    }) as unknown as typeof fetch;

    for await (const _event of chatStream({
      url: 'http://127.0.0.1:8080/v1',
      messages: [{role: 'user', content: 'hi'}],
      signal: new AbortController().signal,
      fetchImpl,
    })) {
      // draining is the point
    }

    const body = JSON.parse(sent[0] ?? '{}') as Record<string, unknown>;
    // The request carries no sampling fields at all, so the server's own defaults
    // stand.
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('min_p');
  });

  /*
   * The ordinary failure: nothing is listening. `fetch` says `TypeError: fetch failed`,
   * which names nothing to check and no action — and this string goes into the
   * transcript, into the conversation file and into whatever a later compaction sends
   * back to the model.
   */
  it('explains a refused connection, naming the address and the thing to do', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;

    await expect(
      (async () => {
        for await (const _event of chatStream({
          url: 'http://127.0.0.1:8080/v1',
          messages: [{role: 'user', content: 'hi'}],
          signal: new AbortController().signal,
          fetchImpl,
        })) {
          // draining is the point
        }
      })(),
    ).rejects.toThrow(/Nothing answered at http:\/\/127\.0\.0\.1:8080\/v1/);
  });

  it('does not dress up a turn the person stopped as a failure to explain', async () => {
    const stop = new AbortController();
    stop.abort();
    const fetchImpl = (async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }) as unknown as typeof fetch;

    await expect(
      (async () => {
        for await (const _event of chatStream({
          url: 'http://127.0.0.1:8080/v1',
          messages: [{role: 'user', content: 'hi'}],
          signal: stop.signal,
          fetchImpl,
        })) {
          // draining is the point
        }
      })(),
    ).rejects.toThrow(/aborted/i);
  });
});
