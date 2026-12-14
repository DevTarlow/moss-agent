import {describe, expect, it} from 'vitest';

import {messagesFrom, trimToolOutputsForBudget} from './messages.js';
import type {SessionEvent} from '../events.js';

let counter = 0;

function user(text: string): SessionEvent {
  counter += 1;
  return {
    id: `u${String(counter)}`,
    sessionId: 's1',
    at: '2026-01-01T00:00:00.000Z',
    turnId: 't1',
    type: 'user.message',
    text,
  };
}

function answer(text: string): SessionEvent {
  counter += 1;
  return {
    id: `a${String(counter)}`,
    sessionId: 's1',
    at: '2026-01-01T00:00:00.000Z',
    turnId: 't1',
    type: 'assistant.message',
    author: 'Moss',
    text,
  };
}

function call(callId: string): SessionEvent {
  counter += 1;
  return {
    id: `c${String(counter)}`,
    sessionId: 's1',
    at: '2026-01-01T00:00:00.000Z',
    turnId: 't1',
    type: 'tool.call',
    callId,
    tool: 'read_file',
    args: {path: 'a.txt'},
  };
}

function result(callId: string): SessionEvent {
  counter += 1;
  return {
    id: `r${String(counter)}`,
    sessionId: 's1',
    at: '2026-01-01T00:00:00.000Z',
    turnId: 't1',
    type: 'tool.result',
    callId,
    tool: 'read_file',
    ok: true,
    result: 'contents',
  };
}

describe('messagesFrom', () => {
  it('carries one system message and then what was said', () => {
    const messages = messagesFrom(
      [user('hello'), answer('hi')],
      'You are Moss.',
    );
    expect(messages).toHaveLength(3);
    expect(messages[0]).toEqual({role: 'system', content: 'You are Moss.'});
    expect(messages[1]).toEqual({role: 'user', content: 'hello'});
    expect(messages[2]).toMatchObject({role: 'assistant', content: 'hi'});
  });

  it('starts after a summary instead of replaying what it stands in for', () => {
    /*
     * The summary reaches the model through the instruction, so it is not a message
     * here. What matters is that the messages it replaced are gone: that is the whole
     * point of compacting, and a builder that sent them anyway would leave the
     * conversation exactly as long as it was.
     */
    const asked = user('an old question');
    const replied = answer('an old answer');
    const messages = messagesFrom(
      [
        asked,
        replied,
        {
          id: 'summary-1',
          sessionId: 's1',
          at: '2026-01-01T00:00:00.000Z',
          type: 'summary',
          text: 'They asked an old question.',
          coversThrough: replied.id,
        },
        user('a new question'),
      ],
      'You are Moss.',
    );
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({role: 'system', content: 'You are Moss.'});
    expect(messages[1]).toEqual({role: 'user', content: 'a new question'});
  });

  it('answers a call whose result is missing, because the server refuses a gap', () => {
    const messages = messagesFrom([user('read it'), call('c1')], 'no gap');
    const last = messages[messages.length - 1];
    expect(last).toMatchObject({role: 'tool', tool_call_id: 'c1'});
    expect(last?.role === 'tool' ? last.content : '').toContain('did not run');
  });

  it('pairs a call with its result when both are there', () => {
    const messages = messagesFrom(
      [user('read it'), call('c1'), result('c1')],
      'paired',
    );
    expect(messages.slice(-2).map((message) => message.role)).toEqual([
      'assistant',
      'tool',
    ]);
  });

  it('replays reasoning beside the message it belongs to', () => {
    const withReasoning: SessionEvent = {
      id: 'r1',
      sessionId: 's1',
      at: '2026-01-01T00:00:00.000Z',
      turnId: 't1',
      type: 'assistant.message',
      author: 'Moss',
      text: 'four',
      reasoning: 'two and two',
    };
    const messages = messagesFrom([user('2+2?'), withReasoning], 'reasoned');
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      content: 'four',
      reasoning_content: 'two and two',
    });
  });

  it('replays user.steer events as follow-up user messages', () => {
    const steer: SessionEvent = {
      id: 'st1',
      sessionId: 's1',
      at: '2026-01-01T00:00:00.000Z',
      turnId: 't1',
      type: 'user.steer',
      text: 'focus only on src/index.ts',
    };
    const messages = messagesFrom([user('inspect repo'), steer], 'sys');
    expect(messages[2]).toEqual({
      role: 'user',
      content: '[Follow-up while working]: focus only on src/index.ts',
    });
  });
});

describe('trimToolOutputsForBudget', () => {
  it('trims oldest large tool outputs while preserving the two newest verbatim', () => {
    const big = (tag: string) => `${tag}:${'x'.repeat(2000)}`;
    const messages = [
      {role: 'system' as const, content: 'sys'},
      {role: 'tool' as const, tool_call_id: 'c1', content: big('first')},
      {role: 'tool' as const, tool_call_id: 'c2', content: big('second')},
      {role: 'tool' as const, tool_call_id: 'c3', content: big('third')},
    ];
    const trimmed = trimToolOutputsForBudget(messages, 1200);
    expect(trimmed[1]?.content).toContain('earlier tool output trimmed');
    expect(trimmed[2]?.content).toBe(big('second'));
    expect(trimmed[3]?.content).toBe(big('third'));
  });
});
