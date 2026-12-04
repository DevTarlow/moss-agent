/**
 * Whether the person was talking to the app, and what they said.
 *
 * A session transcribes everything it hears, so the phrase is the only thing
 * standing between a conversation in the room and a turn. It is matched on the
 * transcript rather than by a wake-word model because the speech-to-text is
 * already here: the cost of adding a word is a setting instead of a download and
 * a licence. The price is that the words are read after they were spoken, which
 * is why the session says in the window that it is listening.
 */

/** What one transcript meant for the session. */
export interface WakeMatch {
  /** Whether this transcript starts a turn. */
  matched: boolean;
  /** The words after the phrase, as they were transcribed. */
  text: string;
  /** True when the follow-up window allowed the phrase to be left out. */
  followUp: boolean;
}

/**
 * Strips everything that is not a letter, digit or space.
 *
 * Used for comparing, never for what is sent: a name in the transcript keeps its
 * capitalisation, because the model reads it.
 */
function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’]/gu, '')
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
}

/**
 * The phrase as a tolerant pattern.
 *
 * One space and one comma are the same thing to a transcriber, so every gap
 * between the phrase's words matches any run of non-alphanumerics. That is what
 * makes "Hey, Marimo." and "hey marimo" one phrase.
 */
function phrasePattern(phrase: string): RegExp | null {
  const words = normalise(phrase).split(' ').filter(Boolean);
  if (words.length === 0) {
    return null;
  }
  return new RegExp(words.map(escape).join('[^a-zA-Z0-9]+'), 'iu');
}

function escape(word: string): string {
  return word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Reads one transcript against the phrase.
 *
 * Matched anywhere rather than only at the start: "…and hey Marimo, add a task"
 * is how somebody joins a conversation they are already in the middle of. The
 * phrase is removed from what the model is sent, because the model does not need
 * to be told it was addressed.
 */
export function parseWake(
  transcript: string,
  phrase: string,
  options: {followUp: boolean},
): WakeMatch {
  const trimmed = transcript.trim();
  if (trimmed.length === 0) {
    return {matched: false, text: '', followUp: false};
  }
  const pattern = phrasePattern(phrase);
  if (pattern === null) {
    /* No phrase configured is a session that answers everything it hears. */
    return {matched: true, text: trimmed, followUp: options.followUp};
  }
  const found = pattern.exec(trimmed);
  if (found !== null) {
    /*
     * The comma after the name is not part of the request: "Hey Marimo, email
     * Dave" sends "email Dave". Only the punctuation is dropped — the words keep
     * their capitalisation, because a name the model reads is a name.
     */
    const rest = trimmed.slice(found.index + found[0].length);
    const text = rest.replace(/^[^a-zA-Z0-9]+/u, '').trim();
    return {matched: true, text, followUp: false};
  }
  if (options.followUp) {
    return {matched: true, text: trimmed, followUp: true};
  }
  return {matched: false, text: '', followUp: false};
}

/**
 * The words that end a session instead of starting a turn.
 *
 * A list rather than a guess: "stop" said to somebody else in the room is a
 * false positive that closes a microphone, which is the harmless direction, and
 * a missing phrase is a session the person cannot turn off by voice.
 */
export const STOP_PHRASES: readonly string[] = [
  'stop',
  'stop listening',
  'stop listening to me',
  'never mind',
  'nevermind',
  'thats all',
  'that is all',
  'cancel',
  'forget it',
  'goodbye',
  'bye',
  'shut up',
];

const STOP_LOOKUP = new Set(STOP_PHRASES);

/** Whether the whole transcript is a request to stop, and nothing else. */
export function isStopPhrase(transcript: string): boolean {
  const text = normalise(transcript).replace(/[.!?]+$/u, '').trim();
  return STOP_LOOKUP.has(text);
}

/**
 * What the recogniser says when it was handed silence.
 *
 * A speech model trained on captions has learned what a transcript ends with,
 * and an empty clip still produces one. "Thank you." is the commonest, and it is
 * not hypothetical: an always-listening session that hears a breath after an
 * answer invents one and the follow-up window sends it as a turn.
 *
 * Narrow on purpose. It only applies to a transcript that arrived inside the
 * follow-up window *without* the phrase, and only to these exact sentences — a
 * person who says "thank you" to the app has said the phrase too, or is asking
 * for something.
 */
export const SILENCE_ARTIFACTS: readonly string[] = [
  'thank you',
  'thank you very much',
  'thanks for watching',
  'thanks for watching everyone',
  'please subscribe',
  'subtitles by the amara org community',
  'you',
];

const ARTIFACT_LOOKUP = new Set(SILENCE_ARTIFACTS);

/** Whether a phrase-less transcript is the recogniser talking to itself. */
export function isSilenceArtifact(transcript: string): boolean {
  return ARTIFACT_LOOKUP.has(normalise(transcript).replace(/[.!?]+$/u, '').trim());
}
