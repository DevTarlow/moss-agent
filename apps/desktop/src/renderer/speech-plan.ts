/**
 * When a voice turn starts talking, and what it still has left to say.
 *
 * Two decisions, kept out of the React hook so they can be argued with in a
 * test. The awkward one is the preamble: a voice turn that is about to run a
 * tool should say so first, and the moment to say it is when the tool call
 * starts — that is the first point at which the preamble is complete, because
 * the model always writes it before the call rather than during it.
 */
import {firstSentence, spokenRemainder} from './voice-sentences.js';

/** What the live turn looks like to this decision. */
export interface LiveSpeechInput {
  text: string;
  /** How many tool calls have started, so zero means nothing has been asked for. */
  toolCalls: number;
}

export interface PreambleInput {
  enabled: boolean;
  origin: 'window' | 'pet' | 'voice' | undefined;
  live: LiveSpeechInput | null;
  /** Whether this turn has already had something spoken for it. */
  alreadySpoken: boolean;
}

/**
 * The clause to say before the turn acts, or null.
 *
 * Only a spoken turn has one: every other surface's instruction forbids a
 * preamble, so speaking one there would read out something the model was told
 * not to write.
 */
export function preambleFor(input: PreambleInput): string | null {
  if (!input.enabled || input.origin !== 'voice' || input.alreadySpoken) {
    return null;
  }
  if (input.live === null || input.live.toolCalls === 0) {
    return null;
  }
  const first = firstSentence(input.live.text);
  return first.length === 0 ? null : first;
}

/**
 * What the completion should say, given whatever was said before it.
 *
 * A turn whose preamble was a tool-calling message has a final message that does
 * not contain it, so this returns the answer unchanged. A turn that answered in
 * one message has the preamble inside the answer, and this drops what was spoken
 * so the listener does not hear it twice.
 */
export function completionSpeech(
  finalText: string,
  spokenPreamble: string | null,
): string {
  if (spokenPreamble === null) {
    return finalText;
  }
  return spokenRemainder(finalText, spokenPreamble);
}

/**
 * Whether this window is the one that speaks an answer.
 *
 * There are three origins and two speaking surfaces. The companion is the voice
 * surface as well as the floating one: a turn somebody *spoke* to the companion
 * is answered by the companion, and requiring `origin === 'pet'` is exactly the
 * bug that left a spoken turn silent while the same turn typed with the
 * microphone button was read aloud.
 */
export function speaksOnSurface(
  surface: 'window' | 'pet',
  origin: 'window' | 'pet' | 'voice' | undefined,
): boolean {
  if (origin === undefined) {
    // A job or a Discord turn: no surface, so nothing is read out.
    return false;
  }
  if (surface === 'pet') {
    return origin === 'pet' || origin === 'voice';
  }
  return origin === 'window';
}
