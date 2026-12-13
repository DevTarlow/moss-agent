import {describe, expect, it} from 'vitest';

import {MODEL_PROFILES, profileFor, samplingFor} from './profiles.js';

/** The name this app is tested against, as a server reports it. */
const SERVED = 'MiniCPM5-15B-A2.5B-Q4_K_M.gguf';

describe('the profile table', () => {
  it('recognises the model by a fragment of the name the server reports', () => {
    /*
     * A served name is a path and a quantisation somebody typed, so matching is by
     * fragment: `MiniCPM5-15B-A2.5B-Q4_K_M.gguf`, `minicpm5-15b-a2p5b` and a Windows
     * path holding the same file are one model to this table.
     */
    expect(profileFor(SERVED)?.id).toBe('minicpm5-15b-a2p5b');
    expect(profileFor('minicpm5-15b-a2p5b')?.id).toBe('minicpm5-15b-a2p5b');
    expect(profileFor('/home/x/models/MiniCPM5-15B-A2.5B-Q8_0.gguf')?.id).toBe(
      'minicpm5-15b-a2p5b',
    );
  });

  it('has no opinion about a model it was not given', () => {
    // The common case, and the one that has to stay quiet: inheriting the server's
    // own sampling is the only defensible answer for an unknown model.
    expect(profileFor('Qwen3-32B-Q4_K_M.gguf')).toBeUndefined();
    expect(profileFor('llama-3.3-70b')).toBeUndefined();
    expect(profileFor('minicpm3-4b')).toBeUndefined();
    expect(profileFor(undefined)).toBeUndefined();
    expect(profileFor('')).toBeUndefined();
    expect(samplingFor('Qwen3-32B-Q4_K_M.gguf')).toBeUndefined();
  });

  it('carries the three modes the model’s authors recommend', () => {
    const profile = profileFor(SERVED);
    expect(Object.keys(profile?.modes ?? {})).toEqual([
      'thinking',
      'creative',
      'direct',
    ]);
    expect(profile?.defaultMode).toBe('thinking');
    // Their documented thinking numbers, which are also what fixes the repetition.
    expect(profile?.modes.thinking?.sampling).toEqual({
      temperature: 1,
      topP: 0.95,
      minP: 0,
    });
  });

  it('sends min_p 0 rather than dropping it as falsy', () => {
    // The whole point of the profile is this zero: llama.cpp's default of 0.05 is
    // what makes this model repeat itself.
    const sampling = samplingFor(SERVED);
    expect(sampling?.minP).toBe(0);
    expect(sampling !== undefined && 'minP' in sampling).toBe(true);
  });

  it('takes the mode it was asked for, and the default for a stale one', () => {
    expect(samplingFor(SERVED, 'creative')?.temperature).toBe(0.7);
    expect(samplingFor(SERVED, 'direct')?.topK).toBe(20);
    expect(samplingFor(SERVED, 'nonsense')).toEqual(samplingFor(SERVED));
    expect(samplingFor(SERVED, 'direct')).not.toEqual(samplingFor(SERVED));
  });

  it('gives every profile a launch command and a reason for each unusual flag', () => {
    for (const profile of MODEL_PROFILES) {
      expect(profile.server.command).toContain('--jinja');
      expect(profile.server.command).toContain('--min-p 0');
      expect(profile.server.notes.length).toBeGreaterThanOrEqual(3);
      expect(profile.modes[profile.defaultMode]).toBeDefined();
    }
  });
});
