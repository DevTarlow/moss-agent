/**
 * When a voice turn talks, and what it says afterwards.
 *
 * The two failures this rules out: a preamble on a surface whose prompt forbids
 * one, and an answer whose opening is read aloud twice.
 */
import {describe, expect, it} from 'vitest';

import {completionSpeech, preambleFor} from '../src/renderer/speech-plan.js';

const live = (text: string, toolCalls: number): {text: string; toolCalls: number} => ({
  text,
  toolCalls,
});

describe('preambleFor', () => {
  it('speaks the first clause when a tool call starts on a voice turn', () => {
    expect(
      preambleFor({
        enabled: true,
        origin: 'voice',
        live: live('Let me put that on your dashboard. Creating it now.', 1),
        alreadySpoken: false,
      }),
    ).toBe('Let me put that on your dashboard.');
  });

  it('says nothing before the first tool call', () => {
    expect(
      preambleFor({
        enabled: true,
        origin: 'voice',
        live: live('Let me check.', 0),
        alreadySpoken: false,
      }),
    ).toBeNull();
  });

  it('never speaks a preamble on a window or pet turn', () => {
    for (const origin of ['window', 'pet'] as const) {
      expect(
        preambleFor({
          enabled: true,
          origin,
          live: live('Let me check.', 1),
          alreadySpoken: false,
        }),
      ).toBeNull();
    }
  });

  it('speaks once per turn, and not with speech off', () => {
    expect(
      preambleFor({
        enabled: true,
        origin: 'voice',
        live: live('Let me check.', 2),
        alreadySpoken: true,
      }),
    ).toBeNull();
    expect(
      preambleFor({
        enabled: false,
        origin: 'voice',
        live: live('Let me check.', 1),
        alreadySpoken: false,
      }),
    ).toBeNull();
  });

  it('says nothing when the model gave no preamble at all', () => {
    expect(
      preambleFor({
        enabled: true,
        origin: 'voice',
        live: live('   ', 1),
        alreadySpoken: false,
      }),
    ).toBeNull();
  });
});

describe('completionSpeech', () => {
  it('keeps a tool turn’s answer whole', () => {
    expect(completionSpeech('Done — it is on your dashboard.', 'Let me check.')).toBe(
      'Done — it is on your dashboard.',
    );
  });

  it('drops the opening of an answer that was already spoken', () => {
    expect(
      completionSpeech('Let me check. It is done.', 'Let me check.'),
    ).toBe('It is done.');
  });

  it('says everything when there was no preamble', () => {
    expect(completionSpeech('It is done.', null)).toBe('It is done.');
  });
});
