/**
 * The window's formatting, in one place.
 *
 * Every function here turns a stored fact into the words the window puts on screen, and
 * none of them touch the DOM — which is the whole point of the file: they are the part
 * of the renderer that a test can reach without a window, and rewiring a tooltip or a
 * truncation is the change most likely to be wrong in a way nobody notices. `when` lived
 * in `Rail.tsx` and the other two in `Transcript.tsx`, where nothing could call them.
 */

/**
 * When something happened, short enough for a rail row.
 *
 * Minutes and hours rather than a clock time, because the question a rail answers is
 * "which of these was I last in", and the difference between 14:02 and 14:07 is not the
 * answer. `Intl.RelativeTimeFormat` would say "2 hours ago" where the row has room for
 * "2h", and the full timestamp is in the sub-line's title for when it matters.
 */
export function when(iso: string, now = Date.now()): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) {
    return '';
  }
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) {
    return 'just now';
  }
  if (minutes < 60) {
    return `${String(minutes)}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${String(hours)}h ago`;
  }
  const days = Math.floor(hours / 24);
  if (days < 30) {
    return `${String(days)}d ago`;
  }
  const months = Math.floor(days / 30);
  return months < 12
    ? `${String(months)}mo ago`
    : `${String(Math.floor(months / 12))}y ago`;
}

/*
 * The formatters, made once.
 *
 * `Intl.DateTimeFormat` construction costs several times a `format` call, and this pane
 * is rebuilt for every streamed token: a conversation of forty messages would have
 * constructed forty formatters a second, and a stamp is the last thing that should show
 * up in a profile of the turn. The key is the name and the locale, because a formatter
 * fixed to one locale is wrong for the next conversation opened by somebody else.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(
  name: string,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${name}|${locale ?? ''}`;
  const found = formatters.get(key);
  if (found !== undefined) {
    return found;
  }
  const made = new Intl.DateTimeFormat(locale, options);
  formatters.set(key, made);
  return made;
}

/**
 * The clock time an instant fell at, in the clock the person is reading it on.
 *
 * Absolute, unlike `when`, and the difference is not an oversight. A rail row is asking
 * "which of these was I last in", and a relative answer is the point there. A message is
 * asking "when did I say this", and "2h ago" is only true until the next render that
 * nobody schedules: a conversation left open overnight would say "2h ago" about
 * yesterday. The number here does not age.
 */
export function clockTime(iso: string, locale?: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) {
    return '';
  }
  return formatter('clock', locale, {
    hour: '2-digit',
    minute: '2-digit',
  }).format(at);
}

/**
 * The calendar day an instant fell on, in the machine's own time zone.
 *
 * A key rather than a label, so two instants can be compared without formatting either:
 * "is this the first message of a new day" is asked once per event, and asking it in
 * formatted text would mean parsing the formatting back.
 */
export function dayKey(iso: string): string {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? keyOf(new Date(at)) : '';
}

function keyOf(day: Date): string {
  return `${String(day.getFullYear())}-${String(day.getMonth() + 1)}-${String(day.getDate())}`;
}

/**
 * The heading a day's messages sit under.
 *
 * Today and Yesterday are named because that is how a person says them. Anything older
 * is a date, with the year only when it is not this year — a conversation reopened in
 * March should not say "30 May" about last May. Yesterday is taken off the calendar
 * rather than off `now - 86_400_000`, because the day the clocks go forward is 23 hours
 * long and subtraction crosses into the wrong day.
 */
export function dayLabel(
  iso: string,
  now = Date.now(),
  locale?: string,
): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) {
    return '';
  }
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const key = dayKey(iso);
  if (key === keyOf(today)) {
    return 'Today';
  }
  if (key === keyOf(yesterday)) {
    return 'Yesterday';
  }
  const sameYear = new Date(at).getFullYear() === today.getFullYear();
  return formatter(
    sameYear ? 'day' : 'day-year',
    locale,
    sameYear
      ? {weekday: 'long', day: 'numeric', month: 'long'}
      : {weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'},
  ).format(at);
}

/**
 * The whole instant, for the one place there is room for it.
 *
 * A clock time and a day heading answer the question at a glance; the seconds and the
 * year answer it exactly, and the tooltip is where that belongs rather than a fourth
 * line under every message.
 */
export function moment(iso: string, locale?: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) {
    return '';
  }
  return formatter('moment', locale, {
    dateStyle: 'full',
    timeStyle: 'medium',
  }).format(at);
}

/**
 * What a folded thought says about itself.
 *
 * Past tense with the number it cost — "Thought for 12s" — because the person is
 * looking at an answer that is already there, and "thinking" in front of a finished
 * reply claims something that is not happening. A thought whose length was never
 * measured, which is every message written before the number was stored, says what it
 * can and no more.
 */
export function thoughtFor(ms: number | undefined): string {
  if (ms === undefined) {
    return 'Thought';
  }
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) {
    return 'Thought for a moment';
  }
  if (seconds < 60) {
    return `Thought for ${String(seconds)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0
    ? `Thought for ${String(minutes)}m`
    : `Thought for ${String(minutes)}m ${String(rest)}s`;
}

/** One value of a tool call, as much of it as a single row can hold. */
function clip(value: unknown, limit: number): string {
  const rendered =
    typeof value === 'string' ? value : JSON.stringify(value ?? '');
  /* One character for the ellipsis, not three: `…` is a single code point, and the
     old arithmetic reserved a `.` too many and cut every row two characters short. */
  return rendered.length > limit
    ? `${rendered.slice(0, limit - 1)}…`
    : rendered;
}

/** A one-line rendering of a call's arguments, for the tool row. */
export function summarise(args: Record<string, unknown>): string {
  return Object.entries(args)
    .map(([key, value]) => `${key}: ${clip(value, 40)}`)
    .join('  ');
}

/**
 * A tool result as text, uncut.
 *
 * The row shows a slice of this and offers the rest behind a disclosure; the size of what
 * is behind that disclosure is the difference between "a file the model read" and "a
 * search that matched four hundred lines", which is why both the whole string and its
 * length come from here rather than being recomputed per render.
 */
export function resultText(result: unknown): string {
  if (typeof result === 'string') {
    return result;
  }
  /* A missing result is nothing, not the word "undefined" and not an empty pair of
     quotes, which is what stringifying the fallback produced. */
  if (result === undefined || result === null) {
    return '';
  }
  return JSON.stringify(result) ?? '';
}

/**
 * A tool result, cut to something a transcript can show.
 *
 * The ellipsis is not decoration: a result that was cut says so, because the model got
 * the whole thing and the person reading over its shoulder did not. The cap is the row,
 * not the result — the full answer is in the conversation file, and behind the row's own
 * disclosure.
 */
export function clipResult(result: unknown, limit = 220): string {
  return clip(resultText(result), limit);
}
