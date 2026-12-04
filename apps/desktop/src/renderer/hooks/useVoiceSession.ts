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
  /** Whether a turn is already running, so a second send would be refused. */
  busy: () => boolean;
  /**
   * Whether the app itself is making noise — a turn running, or a reply being
   * read aloud.
   *
   * The microphone is half-duplex while this is true: blocks are dropped and the
   * utterance in hand is abandoned. Without echo cancellation the alternative is
   * a session that transcribes the app's own voice, which is how a reply becomes
   * next turn's question.
   */
  muted: () => boolean;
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
  /** When the follow-up window closes, in epoch milliseconds. */
  const armedUntil = useRef(0);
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
      if (muted.current()) {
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
        armedUntil.current = 0;
        setNote(
          `Listening. Say “${settings.current.wakePhrase}” to start again.`,
        );
        return;
      }
      const current = settings.current;
      const match = parseWake(text, current.wakePhrase, {
        followUp: Date.now() < armedUntil.current,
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
      armedUntil.current = Date.now() + current.followUpSeconds * 1000;
      if (match.text.length === 0) {
        setNote('Listening.');
        return;
      }
      if (busy.current()) {
        setNote('Still working on the last one.');
        return;
      }
      setNote(null);
      onTranscript.current(match.text);
    },
    [voice],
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
    armedUntil.current = 0;
    try {
      await voice.start();
    } finally {
      setStarting(false);
    }
  }, [voice]);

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
    armedUntil.current = 0;
    const segment = state?.flush() ?? null;
    if (segment !== null) {
      await queue.current;
      await transcribe(segment);
    }
    voice.cancel();
  }, [transcribe, voice]);

  /*
   * The session ends with the window. A hidden companion keeps listening; a
   * closed one must not leave a lease behind, and the capture hook's own unmount
   * releases it — this only drops the sentence in hand, which nobody will hear.
   */
  useEffect(() => {
    return () => {
      segmenter.current = undefined;
      armedUntil.current = 0;
    };
  }, []);

  return {
    listening: voice.recording,
    starting,
    level: voice.level,
    note,
    start,
    stop,
  };
}
