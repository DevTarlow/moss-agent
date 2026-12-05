/**
 * The follow-up window, measured in the time the person actually has.
 *
 * The case worth protecting is the one that was broken: a spoken question is
 * answered — thinking, then a reply read out for half a minute — and the window
 * has to still be open when the answer stops, or the one moment it exists for
 * arrives after it has closed.
 */
import {describe, expect, it} from 'vitest';

import {FollowUpWindow} from '../src/renderer/follow-up.js';

const SECONDS = 20;

describe('FollowUpWindow', () => {
  it('is closed until it is armed, and closes when the seconds run out', () => {
    const window = new FollowUpWindow(0);
    expect(window.isOpen(0)).toBe(false);
    window.arm(0, SECONDS);
    expect(window.isOpen(19_999)).toBe(true);
    expect(window.isOpen(20_000)).toBe(false);
  });

  it('closes at once when the person asked for zero seconds', () => {
    const window = new FollowUpWindow(0);
    window.arm(0, 0);
    expect(window.isOpen(0)).toBe(false);
  });

  it('does not spend the window while a turn runs and a reply is read out', () => {
    const window = new FollowUpWindow(0);
    window.arm(1_000, SECONDS);
    window.hold(1_200);
    // Eighty-eight seconds of thinking and speaking is not the person's time.
    expect(window.isOpen(90_000)).toBe(true);
    window.resume(90_000);
    expect(window.isOpen(109_799)).toBe(true);
    expect(window.isOpen(109_800)).toBe(false);
  });

  it('gives the whole window when it is armed while the app holds the floor', () => {
    const window = new FollowUpWindow(0);
    window.hold(0);
    window.arm(10_000, SECONDS);
    expect(window.isOpen(60_000)).toBe(true);
    window.resume(60_000);
    expect(window.isOpen(79_999)).toBe(true);
    expect(window.isOpen(80_000)).toBe(false);
  });

  it('ignores a second hold and a second resume of the same stretch', () => {
    const window = new FollowUpWindow(0);
    window.arm(0, SECONDS);
    window.hold(1_000);
    window.hold(5_000);
    window.resume(10_000);
    window.resume(15_000);
    expect(window.isOpen(28_999)).toBe(true);
    expect(window.isOpen(29_000)).toBe(false);
  });

  it('stays closed after a stop word, even mid-turn', () => {
    const window = new FollowUpWindow(0);
    window.arm(0, SECONDS);
    window.hold(1_000);
    window.close();
    window.resume(2_000);
    expect(window.isOpen(2_000)).toBe(false);
  });
});
