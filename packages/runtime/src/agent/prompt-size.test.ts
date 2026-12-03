/**
 * The estimate is deliberately rough, but its two properties matter: it grows
 * with the conversation and it never says a 15K-token chat is small.
 */
import {describe, expect, it} from 'vitest';

import type {SessionEvent} from '@marimo/agent';

import {estimatePromptTokens} from './prompt-size.js';

function user(id: string, text: string): SessionEvent {
  return {
    id,
    at: '2026-01-01T00:00:00.000Z',
    sessionId: 'session',
    turnId: 'turn',
    type: 'user.message',
    text,
  };
}

describe('estimatePromptTokens', () => {
  it('counts the message and the instruction allowance', () => {
    expect(estimatePromptTokens([], 'abcd')).toBe(2_001);
  });

  it('grows with the replayed conversation', () => {
    const short = estimatePromptTokens([], 'hello');
    const long = estimatePromptTokens(
      [user('one', 'x'.repeat(40_000))],
      'hello',
    );
    expect(long).toBeGreaterThan(short + 9_000);
  });

  it('counts the tool results and calls the driver replays', () => {
    const events: SessionEvent[] = [
      {
        id: 'one',
        at: '2026-01-01T00:00:00.000Z',
        sessionId: 'session',
        turnId: 'turn',
        author: 'marimo',
        type: 'tool.call',
        callId: 'call-1',
        tool: 'write_file',
        args: {path: 'notes.md', content: 'x'.repeat(4_000)},
      },
      {
        id: 'two',
        at: '2026-01-01T00:00:00.000Z',
        sessionId: 'session',
        turnId: 'turn',
        type: 'tool.result',
        callId: 'call-1',
        tool: 'write_file',
        ok: true,
        result: 'wrote 4000 bytes',
      },
    ];
    expect(estimatePromptTokens(events, '')).toBeGreaterThan(2_000 + 1_000);
  });
});
