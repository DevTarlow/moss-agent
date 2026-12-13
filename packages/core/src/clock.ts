/**
 * The machine's clock, as a sentence.
 *
 * A model has no clock. Asked what year it is, it answers from its training cutoff,
 * and that year then goes into a search query. The date is stated in the
 * instructions on every request for that reason; this is the tool for the rest.
 *
 * The local time is the answer and comes first; the UTC instant follows it,
 * because a person who asks the time means theirs.
 */
export function describeLocalTime(now: Date = new Date()): string {
  const date = now.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
  const time = now.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  const offset = -now.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
  const minutes = String(Math.abs(offset) % 60).padStart(2, '0');

  return `It is ${date} at ${time} (UTC${sign}${hours}:${minutes}).`;
}
