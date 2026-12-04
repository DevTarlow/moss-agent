/**
 * A spoken yes, and the ways a sentence that is not one must not become one.
 *
 * The dangerous direction is accidental approval, so every case that is not a
 * clean word or three is asserted to be `unclear`.
 */
import {describe, expect, it} from 'vitest';

import {parseVoiceDecision} from '../src/renderer/voice-decision.js';

describe('parseVoiceDecision', () => {
  it('takes a short yes or no', () => {
    for (const yes of ['yes', 'Yeah.', 'go ahead', 'do it', 'OK']) {
      expect(parseVoiceDecision(yes), yes).toBe('approve');
    }
    for (const no of ['no', 'Nope', 'cancel', "don't", 'leave it']) {
      expect(parseVoiceDecision(no), no).toBe('deny');
    }
  });

  it('allows a padded yes and no', () => {
    expect(parseVoiceDecision('yes go ahead then')).toBe('approve');
    expect(parseVoiceDecision('no not now')).toBe('deny');
  });

  it('refuses a sentence that asks for more than an answer', () => {
    expect(parseVoiceDecision('yes and open the other file too')).toBe(
      'unclear',
    );
    expect(parseVoiceDecision('no wait until I have saved my work')).toBe(
      'unclear',
    );
  });

  it('refuses anything that is not a decision', () => {
    expect(parseVoiceDecision('what does that file contain')).toBe('unclear');
    expect(parseVoiceDecision('   ')).toBe('unclear');
    expect(parseVoiceDecision('')).toBe('unclear');
  });
});
