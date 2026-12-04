/**
 * The wake rule, which is the only thing between a room and a turn.
 *
 * The cases are the ones a real transcript produces: a comma the transcriber
 * added, the phrase in the middle of a sentence somebody was already saying, and
 * the follow-up window that makes "and the other one" a second turn.
 */
import {describe, expect, it} from 'vitest';

import {
  isSilenceArtifact,
  isStopPhrase,
  parseWake,
  SILENCE_ARTIFACTS,
  STOP_PHRASES,
} from '../src/renderer/voice-wake.js';

const PHRASE = 'hey marimo';

describe('parseWake', () => {
  it('matches through the punctuation a transcriber adds', () => {
    expect(
      parseWake('Hey, Marimo. Add a task.', PHRASE, {followUp: false}),
    ).toEqual({matched: true, text: 'Add a task.', followUp: false});
    expect(parseWake('hey marimo add a task', PHRASE, {followUp: false})).toEqual(
      {matched: true, text: 'add a task', followUp: false},
    );
  });

  it('matches a phrase somebody joins a sentence with', () => {
    const result = parseWake('so anyway hey Marimo can you add a task', PHRASE, {
      followUp: false,
    });
    expect(result.matched).toBe(true);
    expect(result.text).toBe('can you add a task');
  });

  it('keeps the words as they were spoken', () => {
    const result = parseWake(
      'Hey Marimo, email Dave about the invoice',
      PHRASE,
      {followUp: false},
    );
    // Not lowercased: the model reads a name, not a token.
    expect(result.text).toBe('email Dave about the invoice');
  });

  it('refuses a sentence without the phrase, unless it is a follow-up', () => {
    expect(parseWake('add a task', PHRASE, {followUp: false}).matched).toBe(
      false,
    );
    expect(parseWake('add a task', PHRASE, {followUp: true})).toEqual({
      matched: true,
      text: 'add a task',
      followUp: true,
    });
  });

  it('answers everything when there is no phrase to say', () => {
    expect(parseWake('add a task', '  ', {followUp: false})).toEqual({
      matched: true,
      text: 'add a task',
      followUp: false,
    });
  });

  it('matches a phrase and nothing else as an empty request', () => {
    expect(parseWake('Hey Marimo.', PHRASE, {followUp: false})).toEqual({
      matched: true,
      text: '',
      followUp: false,
    });
  });

  it('ignores an empty transcript', () => {
    expect(parseWake('   ', PHRASE, {followUp: true}).matched).toBe(false);
  });
});

describe('isStopPhrase', () => {
  it('recognises the ways somebody ends a session', () => {
    for (const text of ['stop', 'Stop.', 'never mind', "that's all", 'Cancel']) {
      expect(isStopPhrase(text), text).toBe(true);
    }
  });

  it('honours every word the settings card lists', () => {
    // The card prints this array, so a phrase added without a matcher would be a
    // command the person reads and the app ignores.
    for (const phrase of STOP_PHRASES) {
      expect(isStopPhrase(phrase), phrase).toBe(true);
    }
  });

  it('never treats a request that happens to contain one as a stop', () => {
    expect(isStopPhrase('stop the timer at five')).toBe(false);
    expect(isStopPhrase('cancel the meeting reminder')).toBe(false);
  });
});

describe('isSilenceArtifact', () => {
  it('recognises what the recogniser says to an empty clip', () => {
    for (const phrase of SILENCE_ARTIFACTS) {
      expect(isSilenceArtifact(`${phrase}.`), phrase).toBe(true);
    }
    // The one from the screenshot, with its punctuation and case.
    expect(isSilenceArtifact('Thank you.')).toBe(true);
  });

  it('never mistakes a request for it', () => {
    expect(isSilenceArtifact('thank you for the reminder, set another one')).toBe(
      false,
    );
    expect(isSilenceArtifact('add a task')).toBe(false);
    expect(isSilenceArtifact('')).toBe(false);
  });
});
