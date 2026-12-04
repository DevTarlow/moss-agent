/**
 * Where one spoken sentence ends and the next begins.
 *
 * A listening session has no button to mark the end of an utterance, so
 * something has to: a stretch of quiet after speech, or the segment getting
 * longer than the decoder should be handed. Both are cheap arithmetic over the
 * blocks the capture node already delivers, which is why they live here as a
 * plain class — the hook owns the microphone, this owns the decision, and the
 * decision is the part worth testing without a device.
 *
 * The threshold is the one-press path's threshold. Two numbers would mean a
 * recording that started with a press and one that started with a word disagreed
 * about what counts as speech, which is a difference nobody could explain.
 */
import {isSpeech} from './voice-audio.js';

/** What one finished utterance carries. */
export interface VoiceSegment {
  samples: Float32Array;
  durationMs: number;
  /**
   * Why it ended. `silence` is the ordinary case, `max` is the guard, and
   * `flush` is the session closing with speech still in hand.
   */
  reason: 'silence' | 'max' | 'flush';
}

export interface SegmenterOptions {
  /** The capture node's rate, which the samples are still at. */
  sampleRate: number;
  /**
   * How long a quiet stretch ends an utterance.
   *
   * Long enough to survive a comma and short enough that the answer is not
   * waiting for the person to finish a thought they have already finished.
   */
  silenceMs?: number;
  /** The longest segment handed to the decoder. */
  maxMs?: number;
  /**
   * How much audio before the first voiced block is kept.
   *
   * Without it the first syllable is clipped: the block that trips the threshold
   * is the one that *contains* the start of the word, and the word started in the
   * block before it. Three hundred milliseconds covers a syllable and a breath.
   */
  preRollMs?: number;
  /**
   * How much genuinely voiced audio an utterance needs before it is decoded.
   *
   * Without this a single 80 ms block of room noise starts a segment, the
   * pre-roll pads it to a third of a second, and the decoder is handed what is
   * effectively silence. A model trained on transcripts answers silence with the
   * sentence a transcript usually ends with — "Thank you." — which is the
   * phantom turn this floor exists to prevent.
   */
  minVoicedMs?: number;
  /** RMS below this is quiet. Overridable for a test, never from a setting. */
  threshold?: number;
}

const DEFAULT_SILENCE_MS = 900;
const DEFAULT_MIN_VOICED_MS = 250;
const DEFAULT_MAX_MS = 15_000;
const DEFAULT_PREROLL_MS = 300;

export class VoiceSegmenter {
  private readonly sampleRate: number;
  private readonly silenceMs: number;
  private readonly maxMs: number;
  private readonly preRollSamples: number;
  private readonly threshold: number | undefined;
  private readonly minVoicedMs: number;
  /** How much of the utterance in hand was actually voiced. */
  private voicedMs = 0;

  /** Quiet blocks kept in case the next one contains the start of a word. */
  private preRoll: Float32Array[] = [];
  private preRollLength = 0;
  /** The utterance being assembled, once speech has been heard. */
  private pending: Float32Array[] = [];
  private pendingSamples = 0;
  private silentMs = 0;
  private speechSeen = false;

  constructor(options: SegmenterOptions) {
    this.sampleRate = options.sampleRate;
    this.silenceMs = options.silenceMs ?? DEFAULT_SILENCE_MS;
    this.maxMs = options.maxMs ?? DEFAULT_MAX_MS;
    this.preRollSamples = Math.round(
      ((options.preRollMs ?? DEFAULT_PREROLL_MS) / 1000) * options.sampleRate,
    );
    this.threshold = options.threshold;
    this.minVoicedMs = options.minVoicedMs ?? DEFAULT_MIN_VOICED_MS;
  }

  /** Whether the segmenter is holding the beginning of an utterance. */
  get speaking(): boolean {
    return this.speechSeen;
  }

  /**
   * One block from the capture node, and the utterance it completed, if any.
   *
   * A block with no speech before the first word is dropped rather than
   * accumulated: a session that is open all afternoon hears a great deal that is
   * not addressed to it, and holding it would be a leak with a transcript.
   */
  push(samples: Float32Array, rms: number): VoiceSegment | null {
    const voiced =
      this.threshold === undefined
        ? isSpeech(rms)
        : isSpeech(rms, this.threshold);
    const blockMs = (samples.length / this.sampleRate) * 1000;

    if (!this.speechSeen) {
      if (!voiced) {
        this.keepPreRoll(samples);
        return null;
      }
      /*
       * The voiced block is the first one *in* the word, so the pre-roll is the
       * beginning of it. Seeding the utterance with it is what stops the
       * transcript starting mid-vowel.
       */
      this.pending = [...this.preRoll, samples];
      this.pendingSamples = this.preRollLength + samples.length;
      this.preRoll = [];
      this.preRollLength = 0;
      this.speechSeen = true;
      this.silentMs = 0;
      this.voicedMs = blockMs;
      return this.limit();
    }

    this.pending.push(samples);
    this.pendingSamples += samples.length;
    this.silentMs = voiced ? 0 : this.silentMs + blockMs;
    if (voiced) {
      this.voicedMs += blockMs;
    }
    if (this.silentMs >= this.silenceMs) {
      /*
       * Too little speech to be speech. Dropped rather than decoded: the model
       * would answer it, and on a clip this empty the answer it gives is the
       * one it gives every empty clip.
       */
      if (this.voicedMs < this.minVoicedMs) {
        this.reset();
        return null;
      }
      return this.emit('silence');
    }
    return this.limit();
  }

  /**
   * Whatever is in hand, for a session that is closing.
   *
   * A person who stops speaking and immediately turns listening off should not
   * lose the sentence they just said — the silence timeout that would have
   * delivered it is now irrelevant.
   */
  flush(): VoiceSegment | null {
    if (!this.speechSeen) {
      this.reset();
      return null;
    }
    if (this.voicedMs < this.minVoicedMs) {
      this.reset();
      return null;
    }
    const segment = this.emit('flush');
    /* A flush is short by nature; one below the decoder's floor is not words. */
    return segment !== null && segment.durationMs >= 300 ? segment : null;
  }

  /** Forgets the utterance in hand, for a cancel. */
  reset(): void {
    this.preRoll = [];
    this.preRollLength = 0;
    this.pending = [];
    this.pendingSamples = 0;
    this.silentMs = 0;
    this.speechSeen = false;
    this.voicedMs = 0;
  }

  private keepPreRoll(samples: Float32Array): void {
    this.preRoll.push(samples);
    this.preRollLength += samples.length;
    while (
      this.preRoll.length > 1 &&
      this.preRollLength - (this.preRoll[0]?.length ?? 0) >= this.preRollSamples
    ) {
      this.preRollLength -= this.preRoll.shift()?.length ?? 0;
    }
  }

  /** Ends the utterance at the guard, then keeps listening for the next word. */
  private limit(): VoiceSegment | null {
    const durationMs = (this.pendingSamples / this.sampleRate) * 1000;
    return durationMs >= this.maxMs ? this.emit('max') : null;
  }

  private emit(reason: VoiceSegment['reason']): VoiceSegment {
    const samples = concat(this.pending);
    const durationMs = (samples.length / this.sampleRate) * 1000;
    this.reset();
    return {samples, durationMs, reason};
  }
}

function concat(blocks: readonly Float32Array[]): Float32Array {
  const total = blocks.reduce((sum, block) => sum + block.length, 0);
  const joined = new Float32Array(total);
  let at = 0;
  for (const block of blocks) {
    joined.set(block, at);
    at += block.length;
  }
  return joined;
}
