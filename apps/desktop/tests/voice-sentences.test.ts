import {describe, expect, it} from 'vitest';

import {firstSentence, spokenRemainder} from '../src/renderer/voice-sentences.js';

describe('firstSentence', () => {
  it('ends at the first real sentence boundary', () => {
    expect(firstSentence('One thing. Then another.')).toBe('One thing.');
    expect(firstSentence('Ready? Yes.')).toBe('Ready?');
  });

  it('does not break on a decimal or an abbreviation', () => {
    expect(firstSentence('Wait 3.5 seconds then look')).toBe(
      'Wait 3.5 seconds then look',
    );
    expect(firstSentence('Use e.g. this one')).toBe('Use e.g. this one');
  });

  it('answers the whole text when there is no boundary', () => {
    expect(firstSentence('  just a clause ')).toBe('just a clause');
    expect(firstSentence('')).toBe('');
  });
});

describe('spokenRemainder', () => {
  it('drops what was already said', () => {
    expect(
      spokenRemainder('Let me check. It is done.', 'Let me check.'),
    ).toBe('It is done.');
  });

  it('ignores the punctuation a markdown strip moved', () => {
    expect(spokenRemainder('**Let me check** — it is done.', 'Let me check')).toBe(
      'it is done.',
    );
  });

  it('says the whole answer when the two disagree', () => {
    // A rewrite between the stream and the store: better heard twice than not.
    expect(spokenRemainder('Something else entirely.', 'Let me check')).toBe(
      'Something else entirely.',
    );
  });

  it('says everything when nothing was spoken yet', () => {
    expect(spokenRemainder('The answer.', '')).toBe('The answer.');
  });
});
