import {describe, expect, it} from 'vitest';

import {
  clipResult,
  resultText,
  summarise,
  thoughtFor,
  when,
} from '../../src/renderer/format';

const NOW = Date.parse('2026-06-01T12:00:00.000Z');

describe('when', () => {
  it('picks the unit that fits a rail row', () => {
    expect(when('2026-06-01T11:59:40.000Z', NOW)).toBe('just now');
    expect(when('2026-06-01T11:55:00.000Z', NOW)).toBe('5m ago');
    expect(when('2026-06-01T09:00:00.000Z', NOW)).toBe('3h ago');
    expect(when('2026-05-29T12:00:00.000Z', NOW)).toBe('3d ago');
    expect(when('2026-03-01T12:00:00.000Z', NOW)).toBe('3mo ago');
    expect(when('2024-06-01T12:00:00.000Z', NOW)).toBe('2y ago');
  });

  it('says nothing rather than "NaN" about a date it cannot read', () => {
    expect(when('not a date', NOW)).toBe('');
  });
});

describe('thoughtFor', () => {
  it('is past tense with the number it cost', () => {
    expect(thoughtFor(12_000)).toBe('Thought for 12s');
    expect(thoughtFor(95_000)).toBe('Thought for 1m 35s');
    expect(thoughtFor(60_000)).toBe('Thought for 1m');
  });

  it('claims nothing a message cannot support', () => {
    /* Written before the duration was stored: no number, no invented one. */
    expect(thoughtFor(undefined)).toBe('Thought');
    /* Under a second is a moment, not "Thought for 0s". */
    expect(thoughtFor(400)).toBe('Thought for a moment');
  });
});

describe('summarise', () => {
  it('renders one argument as the key and its value', () => {
    expect(summarise({path: 'notes.txt'})).toBe('path: notes.txt');
  });

  it('separates arguments so a row can be read at a glance', () => {
    expect(summarise({path: 'a.txt', lines: 20})).toBe('path: a.txt  lines: 20');
  });

  it('serialises a value that is not text', () => {
    expect(summarise({range: {from: 1, lines: 3}})).toBe(
      'range: {"from":1,"lines":3}',
    );
  });

  it('cuts a long argument and says that it did', () => {
    const long = 'x'.repeat(50);
    const rendered = summarise({body: long});
    expect(rendered.endsWith('…')).toBe(true);
    expect(rendered.length).toBeLessThan(long.length);
  });
});

describe('clipResult', () => {
  it('leaves a short result exactly as the tool returned it', () => {
    expect(clipResult('ok')).toBe('ok');
  });

  it('cuts at the cap with a visible ellipsis, never mid-silence', () => {
    const rendered = clipResult('y'.repeat(400));
    expect(rendered.length).toBe(220);
    expect(rendered.endsWith('…')).toBe(true);
  });

  it('serialises a structured result', () => {
    expect(clipResult({files: ['a.ts']})).toBe('{"files":["a.ts"]}');
  });

  it('renders a missing result as nothing rather than as "undefined"', () => {
    expect(clipResult(undefined)).toBe('');
    expect(clipResult(null)).toBe('');
  });

  /*
   * The row decides between a plain line and a disclosure by comparing these two, so the
   * uncut text has to be the same string the cut one came from — otherwise a result shows
   * an ellipsis with nothing behind it, or hides text it could have shown.
   */
  it('reports the uncut text the clipping was taken from', () => {
    const long = 'z'.repeat(400);
    expect(resultText(long)).toBe(long);
    expect(clipResult(long).length).toBeLessThan(resultText(long).length);
    expect(resultText('ok')).toBe(clipResult('ok'));
  });
});
