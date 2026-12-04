/**
 * Cutting a reply into the part that is said now and the part said later.
 *
 * A voice turn can produce two kinds of text: the clause it says before it acts,
 * and the answer. They arrive as different messages, but a model that answers
 * without a tool writes both in one message — so the second half of this has to
 * know what was already said, or the listener hears the first sentence twice.
 */

/**
 * The first sentence, for speaking before an action.
 *
 * A sentence ends at a full stop, an exclamation or a question mark that is
 * followed by a space or the end. The look-behind matters: "3.5 seconds" and
 * "e.g. this" both contain a full stop that is not the end of a sentence.
 */
export function firstSentence(text: string): string {
  const trimmed = text.trim();
  const marks = /[.!?](?=\s|$)/gu;
  let mark = marks.exec(trimmed);
  while (mark !== null) {
    /*
     * "e.g. this" and "J. Smith" are not sentence ends: a one- or two-letter
     * token before the mark is an initial, not a word. Skipping those is what
     * keeps the preamble from being a fragment.
     */
    const before = trimmed.slice(0, mark.index);
    const lastWord = /(\S+)$/u.exec(before)?.[1] ?? '';
    if (lastWord.replace(/[^A-Za-z0-9]/gu, '').length > 2) {
      return trimmed.slice(0, mark.index + 1).trim();
    }
    mark = marks.exec(trimmed);
  }
  return trimmed;
}

/** A comparison that ignores the punctuation a markdown strip may have moved. */
function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
}

/**
 * What is left of an answer that has already had its opening spoken.
 *
 * If the finished text begins with what was said, only the rest is spoken. If it
 * does not — the model rewrote the sentence between the stream and the store —
 * the whole answer is spoken instead. A repeated sentence is a small thing to
 * hear; an answer that is never read out is the feature failing.
 */
export function spokenRemainder(finalText: string, spokenText: string): string {
  const final = finalText.trim();
  const spoken = spokenText.trim();
  if (spoken.length === 0) {
    return final;
  }
  if (normalise(final).startsWith(normalise(spoken))) {
    /*
     * A word count rather than a character count: the normalised forms differ in
     * punctuation, so the index that agreed character for character does not
     * exist. Dropping the words that were said is exact enough for a voice.
     */
    const words = spoken.split(/\s+/u).length;
    const rest = final.split(/\s+/u).slice(words).join(' ');
    // The dash or comma left where the sentence was cut is not spoken.
    return rest.replace(/^[^a-zA-Z0-9]+/u, '').trim();
  }
  return final;
}
