/**
 * What the pet asks for, in words.
 *
 * The companion has no conversation of its own — that is the point of it, and it
 * is why this cannot be a profile or a session setting: the same thread is read
 * in the window and typed into at the moss, so *how long the answer should be*
 * is a property of where the question was asked rather than of the conversation.
 * It travels with the turn, and is gone again by the next one.
 *
 * A function here rather than a sentence inside the companion window, because
 * this is prompt text: it belongs beside the config it ends up in, where a test
 * can assert on it without a browser.
 */
import type {CompanionAnswerLength} from '@marimo/protocol';

/**
 * One instruction per length, written out rather than generated.
 *
 * The three are not one sentence with a word swapped. `brief` has to say what to
 * leave *out* — a model told only "be brief" answers briefly and then adds the
 * three paragraphs of caveats it was trained to add — while `detailed` has to
 * say that the pet is not the wrong place to be thorough, or the identity's own
 * "prefer a short, direct answer" wins.
 */
const LENGTHS: Record<CompanionAnswerLength, string> = {
  brief: [
    '# Where this question was asked',
    '',
    'This came from the desktop companion — a small floating window over whatever',
    'the user is working in — so the answer has to fit in a few lines.',
    '',
    '- Lead with the answer. One or two sentences if that is enough.',
    '- No preamble, no restating the question, no summary at the end.',
    '- Trim what the user did not ask for: no alternatives they did not ask about,',
    '  no caveats, no offer to do more.',
    '- Code, commands and file paths stay whole. Brevity never costs accuracy.',
    '- Write it the way you would say it: plain sentences, not a document. No',
    '  Markdown, no bold or bullets, no dashes, arrows, asterisks or emoji.',
    '- If the answer genuinely needs more room, give the short version here and',
    '  say that the full one is in the main window.',
  ].join('\n'),
  balanced: [
    '# Where this question was asked',
    '',
    'This came from the desktop companion — a small floating window over whatever',
    'the user is working in. Keep the answer to what was asked, at the length the',
    'question deserves: short for a lookup, as long as it needs to be for anything',
    'that genuinely takes several steps. No preamble and no restating the question.',
    'Write it the way you would say it: plain sentences, no Markdown, no dashes,',
    'arrows, asterisks or emoji.',
  ].join('\n'),
  detailed: [
    '# Where this question was asked',
    '',
    'This came from the desktop companion, and the user has asked it to answer in',
    'full here rather than deferring to the window. Answer completely: the',
    'reasoning, the alternatives that matter, and the detail a careful answer',
    'needs — written so it is worth reading in a narrow window, which means plain',
    'prose and short paragraphs rather than broad tables.',
    'Write it the way you would say it: plain sentences, no Markdown, no dashes,',
    'arrows, asterisks or emoji.',
  ].join('\n'),
};

/**
 * The spoken length's instruction, one per size.
 *
 * A spoken answer has a different constraint from a short one on screen: the
 * listener cannot skim, so the answer has to arrive in the order it is heard,
 * and a caveat added after the point is a caveat the listener has to hold in
 * their head. `brief` is the default because that is what the person asked for
 * when they turned speech on, and because synthesis is time the listener waits
 * through. The surface still matters: the moss is a small window and the main
 * window is not.
 */
const SPOKEN_LENGTHS: Record<
  CompanionAnswerLength,
  (origin: 'window' | 'pet') => string
> = {
  brief: (origin) =>
    [
      '# This answer will be read aloud',
      '',
      `It will be spoken in ${
        origin === 'pet' ? 'the desktop companion' : 'the main window'
      }, so it has to make sense heard once.`,
      '',
      '- Lead with the answer. One or two sentences if that is enough.',
      '- No preamble, no restating the question, no summary at the end.',
      '- Trim what the user did not ask for: no alternatives, no caveats, no',
      '  offer to do more.',
      '- Code, commands and file paths stay whole. Brevity never costs accuracy.',
      '- Plain spoken sentences: no Markdown, no dashes, arrows, asterisks or',
      '  emoji, and no symbols read out loud.',
      '- If it genuinely needs more room, give the short version aloud and say',
      '  that the full answer is on screen.',
    ].join('\n'),
  balanced: (origin) =>
    [
      '# This answer will be read aloud',
      '',
      `It will be spoken in ${
        origin === 'pet' ? 'the desktop companion' : 'the main window'
      }. Keep it to what was asked, at the length the question deserves: short`,
      'for a lookup, longer only for something that genuinely takes several steps.',
      'No preamble and no restating the question.',
      'Plain spoken sentences: no Markdown, no dashes, arrows, asterisks or emoji.',
    ].join('\n'),
  detailed: (origin) =>
    [
      '# This answer will be read aloud',
      '',
      `It will be spoken in ${
        origin === 'pet' ? 'the desktop companion' : 'the main window'
      }, and the person asked for the full answer rather than the short one.`,
      'Answer completely, written to be heard: plain prose, short paragraphs,',
      'and the reasoning in the order a listener can follow it. No tables and no',
      'preamble, and no dashes, arrows, asterisks or emoji.',
    ].join('\n'),
};

/**
 * What a spoken turn is asked for that no other turn is.
 *
 * Two things, and the first is why this block exists at all: every other
 * surface's guidance forbids a preamble, because a preamble on a screen is a
 * paragraph the person scrolls past before the answer. A voice turn that is
 * about to spend ten seconds opening a browser needs the preamble — "let me put
 * that on your dashboard" is the difference between an assistant and a silence.
 *
 * The second is the shape of the answer. The listener cannot skim, cannot see a
 * path, and cannot look away and come back, so what is said has to arrive in the
 * order it is heard and stand on its own.
 */
const VOICE = [
  '# This is a spoken conversation',
  '',
  'The person spoke, and what you say is read aloud. It has to make sense heard',
  'once, in the time it takes to say it.',
  '',
  '- If you are about to use a tool, say in one short clause what you are about to',
  '  do, then call it. One clause — "let me check that", not a plan.',
  '- Your last sentence is the answer. One or two sentences, then stop.',
  '- Nothing that only works on a screen: no file paths read aloud, no code, no',
  '  lists, no tables. Name a file rather than spell its path.',
  '- Say the words instead of the symbols: no asterisks, hashes, underscores,',
  '  dashes, slashes, brackets, arrows or emoji. A listener cannot see them.',
  '- Never restate the question, and never summarise at the end. The person is',
  '  listening for the answer, not for a report.',
  '- If it genuinely needs more room, give the short version aloud and say the',
  '  full answer is on screen.',
].join('\n');

/**
 * The instruction for a turn, or undefined for an ordinary one.
 *
 * `origin` is optional so every existing caller — a job, a Discord mention, a
 * test — keeps getting exactly the instruction it got before.
 *
 * `context` is the turn's own facts about the moment (see `turn-context.ts`),
 * and it is a separate argument rather than more text in this file because the
 * two have different reasons to exist: the length block is about *which surface
 * asked*, and the context block is about *when*. It is appended after the length
 * block because it ends by saying that none of it is a request, and a model
 * reads the last instruction it was given most literally.
 *
 * `spokenLength` is present when this turn's answer will be read aloud, and it
 * wins over the companion's text length: the person set a length for the voice,
 * and the same words are what the listener hears. A window turn with speech off
 * has no length to state; with speech on it uses this block, because the window
 * has no other length preference.
 */
export function turnInstruction(
  origin: 'window' | 'pet' | 'voice' | undefined,
  answerLength: CompanionAnswerLength,
  context?: string,
  spokenLength?: CompanionAnswerLength,
): string | undefined {
  const spoken = origin === 'pet' || origin === 'voice' ? 'pet' : 'window';
  /*
   * A spoken turn always carries the voice block, even with speech off: the
   * preamble rule is about an action being taken, which is true whether or not
   * the words are read aloud.
   */
  const parts: string[] =
    origin === 'voice'
      ? [VOICE]
      : spokenLength !== undefined
        ? [SPOKEN_LENGTHS[spokenLength](spoken)]
        : origin === 'pet'
          ? [LENGTHS[answerLength]]
          : [];
  if (origin === 'voice' && spokenLength !== undefined) {
    parts.push(SPOKEN_LENGTHS[spokenLength](spoken));
  }
  const trimmed = context?.trim();
  if (trimmed !== undefined && trimmed.length > 0) {
    parts.push(trimmed);
  }
  return parts.length === 0 ? undefined : parts.join('\n\n');
}
