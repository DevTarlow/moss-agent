import {describe, expect, it} from 'vitest';

import {
  clipResult,
  clockTime,
  dayKey,
  dayLabel,
  moment,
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

describe('clockTime', () => {
  /*
   * The clock the person reads on, not one this app chose. A 24-hour locale gets 12:00
   * and a 12-hour one gets 12:00 PM for the same instant, which is the whole of the
   * rule: the number is the platform's to format, and the app's only to place.
   */
  it('takes its shape from the locale rather than from us', () => {
    expect(clockTime('2026-06-01T12:00:00.000Z', 'en-GB')).toBe('12:00');
    expect(clockTime('2026-06-01T12:00:00.000Z', 'en-US')).toBe('12:00 PM');
  });

  it("renders in the machine's own time zone, not in UTC", () => {
    /* Fixed to UTC by the vitest config; the same instant an hour later is 13:00. */
    expect(clockTime('2026-06-01T13:00:00.000Z', 'en-GB')).toBe('13:00');
  });

  it('says nothing rather than a wrong time about an instant it cannot read', () => {
    expect(clockTime('not a date', 'en-GB')).toBe('');
  });
});

describe('dayKey', () => {
  it('compares two instants by the day they fell on', () => {
    expect(dayKey('2026-06-01T00:00:00.000Z')).toBe(
      dayKey('2026-06-01T23:59:59.000Z'),
    );
    expect(dayKey('2026-06-01T23:59:59.000Z')).not.toBe(
      dayKey('2026-06-02T00:00:00.000Z'),
    );
  });

  it('is empty for a date it cannot read', () => {
    expect(dayKey('not a date')).toBe('');
  });
});

describe('dayLabel', () => {
  const label = (iso: string, now = NOW): string => dayLabel(iso, now, 'en-GB');

  it('names the two days a person names', () => {
    expect(label('2026-06-01T09:00:00.000Z')).toBe('Today');
    expect(label('2026-05-31T22:00:00.000Z')).toBe('Yesterday');
  });

  /* Yesterday is taken off the calendar, not off `now - 86_400_000`. Half an hour after
     midnight is what that distinction looks like from the outside: last night's message
     is still yesterday. (The 23-hour day the subtraction gets wrong is not reachable
     from a test with the clock pinned to UTC, so this asserts the boundary it can.) */
  it('still says Yesterday half an hour after midnight', () => {
    const justAfterMidnight = Date.parse('2026-06-01T00:30:00.000Z');
    expect(label('2026-05-31T23:00:00.000Z', justAfterMidnight)).toBe(
      'Yesterday',
    );
    expect(label('2026-06-01T00:10:00.000Z', justAfterMidnight)).toBe('Today');
  });

  it('gives a date for anything older, and the year only when it is not this one', () => {
    expect(label('2026-05-30T12:00:00.000Z')).toBe('Saturday 30 May');
    /* The comma is the locale's, not ours — which is the point of asking it. */
    expect(label('2025-05-30T12:00:00.000Z')).toBe('Friday, 30 May 2025');
  });

  it('says nothing rather than a wrong day about a date it cannot read', () => {
    expect(label('not a date')).toBe('');
  });
});

describe('moment', () => {
  /* The one place the seconds and the year are reachable: the tooltip. */
  it('gives the whole instant', () => {
    expect(moment('2026-06-01T12:00:31.000Z', 'en-GB')).toBe(
      'Monday, 1 June 2026 at 12:00:31',
    );
  });

  it('says nothing rather than a wrong instant', () => {
    expect(moment('not a date', 'en-GB')).toBe('');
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
    expect(summarise({path: 'a.txt', lines: 20})).toBe(
      'path: a.txt  lines: 20',
    );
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
