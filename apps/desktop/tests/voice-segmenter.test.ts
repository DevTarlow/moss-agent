/**
 * The voice detector, against blocks instead of a microphone.
 *
 * Every case here is one that changes what the model is sent: a cough that must
 * not become a word, a clipped first syllable, a sentence that ends at a comma
 * and one that runs past the guard.
 */
import {describe, expect, it} from 'vitest';

import {VoiceSegmenter} from '../src/renderer/voice-segmenter.js';

/** 16 kHz, 80 ms blocks, which is what the capture node delivers. */
const RATE = 16_000;
const BLOCK = RATE * 0.08;

const LOUD = 0.5;
const QUIET = 0.001;

function block(value: number): Float32Array {
  return new Float32Array(BLOCK).fill(value);
}

describe('VoiceSegmenter', () => {
  it('drops quiet audio without accumulating it', () => {
    const segmenter = new VoiceSegmenter({sampleRate: RATE});
    for (let i = 0; i < 100; i += 1) {
      expect(segmenter.push(block(QUIET), QUIET)).toBeNull();
    }
    expect(segmenter.speaking).toBe(false);
    expect(segmenter.flush()).toBeNull();
  });

  it('keeps the syllable the threshold tripped inside', () => {
    const segmenter = new VoiceSegmenter({sampleRate: RATE});
    segmenter.push(block(QUIET), QUIET);
    segmenter.push(block(QUIET), QUIET);
    segmenter.push(block(QUIET), QUIET);
    segmenter.push(block(QUIET), QUIET);
    expect(segmenter.push(block(LOUD), LOUD)).toBeNull();
    expect(segmenter.speaking).toBe(true);
    const segment = segmenter.flush();
    expect(segment).not.toBeNull();
    // Four quiet blocks of pre-roll and the voiced one.
    expect(segment?.samples.length).toBe(BLOCK * 5);
  });

  it('ends an utterance after a stretch of quiet', () => {
    const segmenter = new VoiceSegmenter({sampleRate: RATE, silenceMs: 240});
    segmenter.push(block(LOUD), LOUD);
    expect(segmenter.push(block(LOUD), LOUD)).toBeNull();
    expect(segmenter.push(block(QUIET), QUIET)).toBeNull();
    expect(segmenter.push(block(QUIET), QUIET)).toBeNull();
    const segment = segmenter.push(block(QUIET), QUIET);
    expect(segment?.reason).toBe('silence');
    // Two voiced blocks, two quiet blocks, and the one that tripped the timeout.
    expect(segment?.samples.length).toBe(BLOCK * 5);
    expect(segmenter.speaking).toBe(false);
  });

  it('splits a monologue at the guard rather than growing without end', () => {
    const segmenter = new VoiceSegmenter({sampleRate: RATE, maxMs: 320});
    segmenter.push(block(LOUD), LOUD);
    segmenter.push(block(LOUD), LOUD);
    segmenter.push(block(LOUD), LOUD);
    // The pre-roll blocks are empty on the first push, so the guard trips here.
    const segment = segmenter.push(block(LOUD), LOUD);
    expect(segment?.reason).toBe('max');
    expect(segment?.samples.length).toBe(BLOCK * 4);
    expect(segmenter.speaking).toBe(false);
  });

  it('starts a new utterance after one ends', () => {
    const segmenter = new VoiceSegmenter({sampleRate: RATE, silenceMs: 160});
    segmenter.push(block(LOUD), LOUD);
    expect(segmenter.push(block(QUIET), QUIET)).toBeNull();
    const ended = segmenter.push(block(QUIET), QUIET);
    expect(ended?.reason).toBe('silence');
    segmenter.push(block(LOUD), LOUD);
    expect(segmenter.speaking).toBe(true);
  });

  it('refuses a flush too short to hold a word', () => {
    const segmenter = new VoiceSegmenter({sampleRate: RATE});
    segmenter.push(block(LOUD), LOUD);
    // One 80 ms block is below the voice-input model's own floor.
    expect(segmenter.flush()).toBeNull();
  });
});
