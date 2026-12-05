/**
 * The listening session: an open microphone, a wake phrase, and turns.
 *
 * The capture hook owns the device and `useVoiceInput` owns a press. This owns
 * the third thing a microphone can be: open while somebody works, deciding for
 * itself which of the things it hears were addressed to the app. Three rules do
 * that work, and each exists because of a way the naive version goes wrong:
 *
 * - **A transcript is a turn only if it names the app**, or if it arrives inside
 *   the follow-up window a previous answer opened. Everything else is the room.
 *   The window counts the time the app is quiet, not the thinking and not the
 *   answer being read out, so it is still open when the answer has been heard.
 * - **Speech stops the reply before it is transcribed.** Waiting for the
 *   transcript would mean the app talks over the person for a second and a half
 *   and then hears its own voice.
 * - **One transcription at a time, queued.** Two segments decoded at once is the
 *   host refusing the second and the person losing a sentence.
 */
import {useCallback, useEffect, useRef, useState} from 'react';

import {LISTEN_SEGMENT_MAX_SECONDS} from '@marimo/protocol';
import type {ListenSettings} from '@marimo/protocol';

import {describe} from '../describe.js';
import {FollowUpWindow} from '../follow-up.js';
import {
  downsampleLinear,
  int16Base64,
  resampleTo16k,
} from '../voice-audio.js';
import {VoiceSegmenter} from '../voice-segmenter.js';
import type {VoiceSegment} from '../voice-segmenter.js';
import {
  isSilenceArtifact,
  isStopPhrase,
  parseWake,
} from '../voice-wake.js';
import {useVoiceCapture} from './useVoiceCapture.js';

export interface UseVoiceSessionOptions {
  settings: ListenSettings;
  /** Where an addressed transcript goes. */
  onTranscript: (text: string) => void;
  /** Stops the spoken reply synchronously, the moment speech is heard. */
  onSpeech?: () => void;
  /**
   * Whether a turn is already running.
   *
   * A value rather than a reader, because a transcript that arrives mid-turn is
   * held and sent when this turns false; a reader would never tell the queue
   * that the turn had ended.
   */
  busy: boolean;
  /**
   * Whether a reply is being read aloud, which is the only thing the microphone
   * has to stay out of.
   *
   * Half-duplex on the *speech*, not on the turn: muting while a turn ran
   * swallowed the second half of a long answer, because a thinking pause ends
   * the utterance and the turn starts before the person has finished.
   */
  muted: boolean;
}

export interface VoiceSession {
  /** The microphone is open and the lease is held. */
  listening: boolean;
  /** The session is opening, which is a device permission away from open. */
  starting: boolean;
  /** The input level, for the indicator. */
  level: number;
  /** A sentence for the window; never a stack trace. */
  note: string | null;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

export function useVoiceSession(options: UseVoiceSessionOptions): VoiceSession {
  const [note, setNote] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const segmenter = useRef<VoiceSegmenter | undefined>(undefined);
  /** The capture node's rate, needed to resample the segment it produced. */
  const sourceRate = useRef(16_000);
  /**
   * The follow-up window, on a clock that stops while the app has the floor.
   *
   * Wall-clock seconds were the defect: the window was armed when the person
   * stopped speaking, so a turn that thought for a moment and an answer read out
   * for half a minute spent it before the answer had been heard, and the one
   * sentence the window exists for arrived after it had closed.
   */
  const [followUp] = useState(() => new FollowUpWindow(Date.now()));
  /** Segments are decoded one at a time, in the order they were spoken. */
  const queue = useRef<Promise<void>>(Promise.resolve());
  /** The stream callback runs before the queue exists, so it goes through here. */
  const enqueueRef = useRef<(segment: VoiceSegment) => void>(() => undefined);
  const settings = useRef(options.settings);
  settings.current = options.settings;
  const busy = useRef(options.busy);
  busy.current = options.busy;
  const muted = useRef(options.muted);
  muted.current = options.muted;
  /**
   * Transcripts that arrived while a turn was running.
   *
   * A long answer comes in pieces: a pause in the middle ends the utterance, the
   * turn starts, and the rest of the sentence arrives a moment later. Dropping it
   * is what "it never picked up the end" was; holding it sends it next.
   */
  const pending = useRef<string[]>([]);
  const onTranscript = useRef(options.onTranscript);
  onTranscript.current = options.onTranscript;
  const onSpeech = useRef(options.onSpeech);
  onSpeech.current = options.onSpeech;

  const voice = useVoiceCapture({
    surface: 'pet',
    deviceId: options.settings.deviceId,
    deviceLabel: options.settings.deviceLabel,
    // A session ends on the person's terms: the segmenter, not a timer, decides
    // that an utterance is over.
    autoStopOnSilence: false,
    stream: (samples, rms, sampleRate) => {
      sourceRate.current = sampleRate;
      if (muted.current) {
        // The room can wait. A sentence half-heard across a reply is not one.
        segmenter.current?.reset();
        return;
      }
      const state =
        segmenter.current ??
        new VoiceSegmenter({
          sampleRate,
          maxMs: LISTEN_SEGMENT_MAX_SECONDS * 1000,
        });
      segmenter.current = state;
      const wasSpeaking = state.speaking;
      const segment = state.push(samples, rms);
      /*
       * The barge-in happens on the first voiced block, not on the transcript:
       * by the time words arrive the app has already talked over them.
       */
      if (!wasSpeaking && state.speaking) {
        onSpeech.current?.();
      }
      if (segment !== null) {
        enqueueRef.current(segment);
      }
    },
    onNotice: (message) => setNote(message),
  });

  /**
   * What one addressed transcript means.
   *
   * Separated from the decoding so the rule can be read on its own: a stop word
   * closes the session, the phrase opens a turn, and the follow-up window is what
   * makes the second sentence of a conversation need no phrase.
   */
  const accept = useCallback(
    (transcript: string): void => {
      const text = transcript.trim();
      if (text.length === 0) {
        return;
      }
      if (isStopPhrase(text)) {
        /*
         * A stop word ends the conversation, not the feature.
         *
         * The microphone stays open and the switch stays on, because the two
         * things the person would otherwise have to do by hand — walk into
         * Settings and turn listening back on, and reopen the session — are
         * both a worse answer than "say the phrase again". Closing the
         * follow-up window is the whole of it: the next sentence has to name
         * the app, which is what being woken up means.
         */
        followUp.close();
        setNote(
          `Listening. Say “${settings.current.wakePhrase}” to start again.`,
        );
        return;
      }
      const current = settings.current;
      const match = parseWake(text, current.wakePhrase, {
        followUp: followUp.isOpen(Date.now()),
      });
      if (!match.matched) {
        return;
      }
      /*
       * A phrase-less "Thank you." is the recogniser finishing a sentence it was
       * not given. It is dropped before it arms the follow-up, so the phantom
       * cannot extend the window that produced it.
       */
      if (match.followUp && isSilenceArtifact(match.text)) {
        return;
      }
      /*
       * The name on its own arms the next sentence rather than sending an empty
       * turn: "Hey Marimo." … "add a task" is one request in two breaths.
       */
      followUp.arm(Date.now(), current.followUpSeconds);
      if (match.text.length === 0) {
        setNote('Listening.');
        return;
      }
      if (busy.current) {
        /*
         * Kept, not dropped. A person talking through a pause is still talking,
         * and the half of the answer that arrives during the turn is the half
         * that was being lost.
         */
        pending.current = [...pending.current, match.text].slice(-3);
        setNote('Heard that — it goes next.');
        return;
      }
      setNote(null);
      onTranscript.current(match.text);
    },
    [followUp, voice],
  );

  const transcribe = useCallback(
    async (segment: VoiceSegment): Promise<void> => {
      const token = voice.currentToken();
      if (token === undefined) {
        return;
      }
      try {
        const rate = sourceRate.current;
        const pcm = await resampleTo16k(segment.samples, rate).catch(() =>
          downsampleLinear(segment.samples, rate),
        );
        const result = await window.marimo.call('listen.transcribeSegment', {
          token,
          pcm: int16Base64(pcm),
          sampleRate: 16_000,
          clipId: String(Date.now()),
        });
        if (result.cancelled) {
          return;
        }
        accept(result.text);
      } catch (failure) {
        /*
         * A failed segment is a lost sentence, not a lost session: the model
         * unloads on its own schedule, and the next segment reloads it.
         */
        setNote(describe(failure));
      }
    },
    [accept, voice],
  );

  const enqueue = useCallback(
    (segment: VoiceSegment): void => {
      queue.current = queue.current.then(
        () => transcribe(segment),
        () => transcribe(segment),
      );
      queue.current = queue.current.then(
        () => undefined,
        () => undefined,
      );
    },
    [transcribe],
  );
  enqueueRef.current = enqueue;

  const start = useCallback(async (): Promise<void> => {
    if (voice.recording || voice.starting) {
      return;
    }
    setStarting(true);
    setNote(null);
    segmenter.current = undefined;
    followUp.close();
    try {
      await voice.start();
    } finally {
      setStarting(false);
    }
  }, [followUp, voice]);

  /**
   * Closes the session, keeping the sentence in hand.
   *
   * The flush is decoded before the lease is released, because the transcript is
   * the point: a person who says something and immediately switches listening
   * off should not lose what they said to an ordering mistake.
   */
  const stop = useCallback(async (): Promise<void> => {
    const state = segmenter.current;
    segmenter.current = undefined;
    followUp.close();
    const segment = state?.flush() ?? null;
    if (segment !== null) {
      await queue.current;
      await transcribe(segment);
    }
    voice.cancel();
  }, [followUp, transcribe, voice]);

  /*
   * The window does not run while the app has the floor.
   *
   * A turn is thinking, or a reply is being read out, and the microphone is
   * either muted or holding the sentence for the next turn: either way those
   * seconds are not the person's to use. The clock resumes when the app goes
   * quiet, so the window a question opened is still open once the answer has
   * been heard — which is the only moment it can be answered in.
   */
  useEffect(() => {
    const now = Date.now();
    if (options.busy || options.muted) {
      followUp.hold(now);
    } else {
      followUp.resume(now);
    }
  }, [followUp, options.busy, options.muted]);

  /*
   * One held transcript per finished turn.
   *
   * Not all of them at once: a send starts a turn, and the next turn's job is
   * this effect, which will run again when that one finishes.
   */
  useEffect(() => {
    if (options.busy) {
      return;
    }
    const next = pending.current.shift();
    if (next === undefined) {
      return;
    }
    setNote(null);
    onTranscript.current(next);
  }, [options.busy]);

  /*
   * The session ends with the window. A hidden companion keeps listening; a
   * closed one must not leave a lease behind, and the capture hook's own unmount
   * releases it — this only drops the sentence in hand, which nobody will hear.
   */
  useEffect(() => {
    return () => {
      segmenter.current = undefined;
      followUp.close();
    };
  }, [followUp]);

  return {
    listening: voice.recording,
    starting,
    level: voice.level,
    note,
    start,
    stop,
  };
}
