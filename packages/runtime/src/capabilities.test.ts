/**
 * A capability row, resolved or not.
 *
 * The two "nothing" answers are different reasons with one consequence, and the
 * consequence is what the caller acts on: do the default.
 */
import {describe, expect, it} from 'vitest';

import {resolveCapability} from './capabilities.js';
import type {ResolvedModelEndpoint} from './model-server.js';

const ready = (model: string): ResolvedModelEndpoint => ({
  ok: true,
  provider: 'openai',
  baseUrl: 'https://example.invalid/v1',
  model,
  contextTokens: 8_000,
  apiKey: 'k',
});

describe('resolveCapability', () => {
  it('answers nothing when the row was never set', async () => {
    let called = false;
    const result = await resolveCapability('image', {
      capabilities: {},
      resolvePair: async () => {
        called = true;
        return ready('x');
      },
    });
    expect(result).toBeUndefined();
    // The probe is not worth doing for a row that does not exist.
    expect(called).toBe(false);
  });

  it('resolves the pair the row names, verified before the turn', async () => {
    const seen: Array<{model: string; verify: boolean}> = [];
    const result = await resolveCapability('image', {
      capabilities: {image: {provider: 'openai', model: 'img-1'}},
      resolvePair: async (pair, options) => {
        seen.push({model: pair.model, verify: options.verify});
        return ready(pair.model);
      },
    });
    expect(result?.model).toBe('img-1');
    expect(seen).toEqual([{model: 'img-1', verify: true}]);
  });

  it('answers nothing when the endpoint refused', async () => {
    const result = await resolveCapability('vision', {
      capabilities: {vision: {provider: 'openai', model: 'seen'}},
      resolvePair: async () => ({ok: false, problem: 'no key'}),
    });
    expect(result).toBeUndefined();
  });
});
