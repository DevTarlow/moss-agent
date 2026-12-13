import {describe, expect, it} from 'vitest';

import {MAX_READ_BYTES, MIN_READ_BYTES, readLimitBytes} from './limits.js';

describe('readLimitBytes', () => {
  it('is an eighth of the window, in four characters to the token', () => {
    // 32,768 / 8 = 4,096 tokens, at four characters each.
    expect(readLimitBytes(32_768)).toBe(16_384);
    expect(readLimitBytes(131_072)).toBe(65_536);
  });

  it('never returns less than the floor, however small the window', () => {
    // 8,192 / 8 = 1,024 tokens = 4 KB, which is under the floor.
    expect(readLimitBytes(8192)).toBe(MIN_READ_BYTES);
    expect(readLimitBytes(512)).toBe(MIN_READ_BYTES);
  });

  it('never returns more than the ceiling', () => {
    expect(readLimitBytes(4_000_000)).toBe(MAX_READ_BYTES);
  });

  it('assumes the reference window when the server said nothing', () => {
    expect(readLimitBytes(undefined)).toBe(readLimitBytes(32_768));
    expect(readLimitBytes(0)).toBe(readLimitBytes(32_768));
  });

  it('is nowhere near the flat megabyte it replaced at a real window', () => {
    expect(readLimitBytes(8192)).toBeLessThan(MAX_READ_BYTES / 100);
  });
});
