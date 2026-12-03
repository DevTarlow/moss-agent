/**
 * Reading a typed price: both boxes or neither.
 *
 * The renderer has no DOM test environment, so the rule the price card applies
 * is kept in `money.ts` where a test can call it. The case that prompted this
 * file is the one a blank string hides: `Number('')` is zero, so "only output
 * typed" used to save an input price of $0 rather than asking for the number.
 */
import {describe, expect, it} from 'vitest';

import {readTypedPrice} from '../src/renderer/money.js';

describe('readTypedPrice', () => {
  it('refuses a pair with only the output typed', () => {
    expect(readTypedPrice('', '10')).toEqual({kind: 'invalid'});
  });

  it('refuses a pair with only the input typed', () => {
    expect(readTypedPrice('2', '')).toEqual({kind: 'invalid'});
  });

  it('forgets only when both boxes are empty', () => {
    expect(readTypedPrice('', '')).toEqual({kind: 'forget'});
    expect(readTypedPrice('   ', '\t')).toEqual({kind: 'forget'});
  });

  it('saves both figures when both boxes are filled', () => {
    expect(readTypedPrice('2', '10')).toEqual({
      kind: 'save',
      price: {inputPerMillion: 2, outputPerMillion: 10},
    });
  });

  it('still refuses a negative or unreadable figure', () => {
    expect(readTypedPrice('-1', '10')).toEqual({kind: 'invalid'});
    expect(readTypedPrice('nope', '10')).toEqual({kind: 'invalid'});
  });
});
