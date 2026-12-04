/**
 * Whether a spoken sentence is an answer to an approval card.
 *
 * Deliberately narrow: only a short, unqualified yes or no counts, and anything
 * longer is `unclear`, which does nothing. The failure this prevents is not a
 * wrong decision but an accidental one — "yes, and then open the other file" is
 * two requests, and a parser that took the first word would approve a file and
 * drop the second half of the sentence.
 */

/** What one transcript decided, if anything. */
export type VoiceDecision = 'approve' | 'deny' | 'unclear';

const APPROVE = new Set([
  'yes',
  'yeah',
  'yep',
  'yup',
  'sure',
  'ok',
  'okay',
  'go ahead',
  'go on',
  'do it',
  'approve',
  'approved',
  'confirm',
  'confirmed',
]);

const DENY = new Set([
  'no',
  'nope',
  'nah',
  'cancel',
  'deny',
  'dont',
  'don t',
  'do not',
  'do n t',
  'dont do it',
  'stop',
  'not now',
  'leave it',
]);

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z ]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Reads one transcript as a decision.
 *
 * The tens are counted rather than matched: an answer to a card is a word or
 * three, and a sentence with more than that in it is somebody thinking aloud.
 * Four words is the ceiling, which leaves room for "yes, go ahead then" and not
 * for "yes and also delete the other one".
 */
export function parseVoiceDecision(transcript: string): VoiceDecision {
  const text = normalise(transcript);
  if (text.length === 0) {
    return 'unclear';
  }
  const words = text.split(' ');
  if (words.length > 4) {
    return 'unclear';
  }
  /*
   * The longest prefix that is a decision wins, from the front: "yes go ahead
   * then" is a yes with padding, and "no not now" is a no. Reading the whole
   * sentence as one string would need an entry for every way somebody pads a
   * word, which is a list that only ever grows.
   */
  for (let end = words.length; end >= 1; end -= 1) {
    const prefix = words.slice(0, end).join(' ');
    if (APPROVE.has(prefix)) {
      return 'approve';
    }
    if (DENY.has(prefix)) {
      return 'deny';
    }
  }
  return 'unclear';
}
