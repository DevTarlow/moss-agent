import {describe, expect, it, vi} from 'vitest';

import {
  activeEvents,
  estimateTokens,
  planCompaction,
  renderForSummary,
  summaryOf,
  summaryPrompt,
} from './compact.js';
import {measureContext, reserveFor} from './budget.js';
import {summarise} from './summarise.js';
import type {SessionEvent} from '../events.js';

let counter = 0;

function event(
  type: string,
  extra: Record<string, unknown> = {},
): SessionEvent {
  counter += 1;
  const base = {
    id: `e${String(counter)}`,
    sessionId: 's1',
    at: '2026-01-01T00:00:00.000Z',
  };
  const turn = {turnId: 't1'};
  switch (type) {
    case 'session.created':
      return {...base, type: 'session.created', title: 'hello'};
    case 'user.message':
      return {...base, ...turn, type: 'user.message', text: 'hi', ...extra};
    case 'turn.started':
      return {...base, ...turn, type: 'turn.started', agentName: 'Moss'};
    case 'assistant.message':
      return {
        ...base,
        ...turn,
        type: 'assistant.message',
        author: 'Moss',
        text: 'yes',
        ...extra,
      };
    case 'tool.call':
      return {
        ...base,
        ...turn,
        type: 'tool.call',
        callId: 'c1',
        tool: 'read_file',
        args: {},
        ...extra,
      };
    case 'tool.result':
      return {
        ...base,
        ...turn,
        type: 'tool.result',
        callId: 'c1',
        tool: 'read_file',
        ok: true,
        result: 'contents',
        ...extra,
      };
    case 'approval.requested':
      return {
        ...base,
        ...turn,
        type: 'approval.requested',
        callId: 'c1',
        tool: 'write_file',
        args: {},
        ...extra,
      };
    case 'approval.decided':
      return {
        ...base,
        ...turn,
        type: 'approval.decided',
        callId: 'c1',
        confirmed: true,
        ...extra,
      };
    case 'summary':
      return {
        ...base,
        type: 'summary',
        text: 'we talked',
        coversThrough: 'e1',
        ...extra,
      };
    default:
      throw new Error(`no fixture for ${type}`);
  }
}

/** A conversation of `turns` complete exchanges, all one turn id each. */
function conversation(turns: number): SessionEvent[] {
  const events: SessionEvent[] = [event('session.created')];
  for (let index = 0; index < turns; index += 1) {
    events.push(
      event('user.message', {text: `question ${String(index)}`}),
      event('turn.started'),
      event('assistant.message', {text: `answer ${String(index)}`}),
    );
  }
  return events;
}

describe('estimateTokens', () => {
  it('is four characters to the token, rounded up', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
  });
});

describe('planCompaction', () => {
  it('does nothing for a conversation shorter than the window of kept events', () => {
    expect(planCompaction(conversation(2), {keep: 12})).toBeUndefined();
  });

  it('summarises the older part and keeps the newest events verbatim', () => {
    const events = conversation(20);
    const plan = planCompaction(events, {keep: 6});
    expect(plan).toBeDefined();
    expect(plan?.summarise.length).toBe(events.length - 6);
    expect(plan?.coversThrough).toBe(events[events.length - 7]?.id);
  });

  it('keeps a call and its result on the same side of the cut', () => {
    /*
     * A cut between these two is the failure that makes a conversation
     * permanently unsendable: the provider refuses a result whose call is gone, on
     * that turn and on every later one. The cut here would land on the result, and
     * moves back one so the pair stays together.
     */
    const events: SessionEvent[] = [
      event('session.created'),
      event('user.message', {text: 'read it'}),
      event('turn.started'),
      event('tool.call', {callId: 'c9'}),
      event('tool.result', {callId: 'c9'}),
      event('turn.started'),
      event('assistant.message', {text: 'done'}),
    ];
    const plan = planCompaction(events, {keep: 3});
    const types = plan?.summarise.map((item) => item.type);
    expect(types).toEqual(['session.created', 'user.message', 'turn.started']);
    expect(types).not.toContain('tool.call');
    expect(types).not.toContain('tool.result');
  });

  it('never summarises the newest turn', () => {
    const events = conversation(20);
    const plan = planCompaction(events, {keep: 1});
    expect(plan).toBeDefined();
    const kept = activeEvents([
      ...events,
      event('summary', {
        text: 'x',
        coversThrough: plan?.coversThrough,
      }),
    ]);
    expect(kept.some((item) => item.type === 'turn.started')).toBe(true);
  });

  it('replaces an earlier summary rather than stacking a second one', () => {
    const first = conversation(20);
    const plan = planCompaction(first, {keep: 6});
    const withSummary: SessionEvent[] = [
      ...first,
      event('summary', {
        text: 'the older half',
        coversThrough: plan?.coversThrough,
      }),
      ...conversation(10).slice(1),
    ];
    const second = planCompaction(withSummary, {keep: 6});
    expect(second?.previous).toBe('the older half');
    expect(second?.summarise.some((item) => item.type === 'summary')).toBe(
      false,
    );
  });
});

describe('activeEvents', () => {
  it('is the summary and everything after the event it covers', () => {
    const events: SessionEvent[] = [
      event('session.created'),
      event('user.message'),
      event('turn.started'),
      event('assistant.message'),
      event('summary', {coversThrough: 'none-such', text: 'so far'}),
      event('user.message'),
    ];
    const active = activeEvents(events);
    expect(active[0]?.type).toBe('summary');
    // A coversThrough that resolves to nothing keeps only what came after the
    // summary itself, which is the honest reading of "it stood in for a span I no
    // longer have".
    expect(active).toHaveLength(2);
  });
});

describe('summaryOf', () => {
  it('finds the newest summary and nothing else', () => {
    expect(summaryOf(conversation(2))).toBeUndefined();
    expect(
      summaryOf([
        event('summary', {text: 'first'}),
        event('user.message'),
        event('summary', {text: 'second'}),
      ]),
    ).toBe('second');
  });
});

describe('renderForSummary', () => {
  it('names who said what, what was called and what came back', () => {
    const text = renderForSummary([
      event('user.message', {text: 'read the file'}),
      event('tool.call', {tool: 'read_file'}),
      event('tool.result', {result: 'hello'}),
      event('assistant.message', {text: 'done'}),
    ]);
    expect(text).toContain('user: read the file');
    expect(text).toContain('→ read_file');
    expect(text).toContain('← hello');
    expect(text).toContain('assistant: done');
  });

  it('caps a long result so one file does not fill the summary prompt', () => {
    const text = renderForSummary([
      event('tool.result', {result: 'x'.repeat(5000)}),
    ]);
    expect(text.length).toBeLessThan(600);
    expect(text.endsWith('…')).toBe(true);
  });
});

describe('summaryPrompt', () => {
  it('carries the previous summary when there is one', () => {
    const prompt = summaryPrompt('user: hi', 'we did a thing');
    expect(prompt).toContain('we did a thing');
    expect(prompt).toContain('user: hi');
    expect(prompt).toContain('Do not greet');
  });
});

describe('reserveFor', () => {
  it('is a quarter of the window, capped at eight thousand', () => {
    expect(reserveFor(32_768)).toBe(8192);
    expect(reserveFor(16_384)).toBe(4096);
    expect(reserveFor(200_000)).toBe(8192);
  });
});

describe('measureContext', () => {
  it('does not ask the server about a short conversation', async () => {
    const fetchImpl = vi.fn();
    const budget = await measureContext(
      [event('user.message', {text: 'hello'})],
      {
        url: 'http://127.0.0.1:8080/v1',
        window: 32_768,
        fetchImpl: fetchImpl as never,
      },
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(budget.over).toBe(false);
    expect(budget.counted).toBe(false);
    expect(budget.window).toBe(32_768);
  });

  it('counts with the server when the estimate says the window is close', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({tokens: new Array(30_000).fill(1)}),
    }));
    const budget = await measureContext(
      [event('user.message', {text: 'x'.repeat(120_000)})],
      {
        url: 'http://127.0.0.1:8080/v1',
        window: 32_768,
        fetchImpl: fetchImpl as never,
      },
    );
    expect(budget.counted).toBe(true);
    expect(budget.used).toBe(30_000);
    expect(budget.over).toBe(true);
  });

  it('falls back to the estimate when the server cannot count', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      json: async () => ({}),
    }));
    const budget = await measureContext(
      [event('user.message', {text: 'x'.repeat(120_000)})],
      {
        url: 'http://127.0.0.1:8080/v1',
        window: 32_768,
        fetchImpl: fetchImpl as never,
      },
    );
    expect(budget.counted).toBe(false);
    // The estimate, over the same rendered text the count would have been of.
    expect(budget.used).toBe(
      estimateTokens(
        renderForSummary([event('user.message', {text: 'x'.repeat(120_000)})]),
      ),
    );
  });
});

describe('summarise', () => {
  it('answers undefined when there is nothing to compact', async () => {
    const made = await summarise([event('user.message')], {
      url: 'http://127.0.0.1:8080/v1',
      fetchImpl: vi.fn() as never,
    });
    expect(made).toBeUndefined();
  });

  it('writes the reply and the span it stands in for', async () => {
    const events = conversation(20);
    const made = await summarise(events, {
      url: 'http://127.0.0.1:8080/v1',
      fetchImpl: (async () =>
        sseResponse([
          JSON.stringify({choices: [{delta: {content: 'They asked '}}]}),
          JSON.stringify({choices: [{delta: {content: 'twenty things.'}}]}),
        ])) as unknown as typeof fetch,
    });
    expect(made?.text).toBe('They asked twenty things.');
    expect(made?.coversThrough).toBe(events[events.length - 13]?.id);
    expect(made?.replaced).toBe(events.length - 12);
  });

  it('writes no event when the model says nothing', async () => {
    const made = await summarise(conversation(20), {
      url: 'http://127.0.0.1:8080/v1',
      fetchImpl: (async () => sseResponse([])) as unknown as typeof fetch,
    });
    expect(made).toBeUndefined();
  });
});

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
