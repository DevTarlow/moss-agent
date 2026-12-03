/**
 * The price list: what a person may store, and how two edits combine.
 *
 * A price is dollars per million tokens and nothing else — the transport and
 * the card convert, the document stores. A patch that names a pair replaces it,
 * and null is how "use the endpoint's own price again" is spelled.
 */
import {describe, expect, it} from 'vitest';

import {
  costMicroUsd,
  defaultPricingSettings,
  MAX_PRICED_MODELS,
  mergePricingSettings,
  priceKey,
  pricingSettingsSchema,
  tokenPriceSchema,
  turnPrice,
} from '../src/pricing.js';

describe('the price list', () => {
  it('names a pair by provider and model, because one model can cost two ways', () => {
    expect(priceKey('openai', 'gpt-5')).toBe('openai/gpt-5');
    expect(priceKey('openrouter', 'openai/gpt-5')).toBe(
      'openrouter/openai/gpt-5',
    );
  });

  it('starts empty', () => {
    expect(defaultPricingSettings()).toEqual({});
    expect(pricingSettingsSchema.parse({})).toEqual({});
  });

  it('refuses a negative or absurd price', () => {
    expect(
      tokenPriceSchema.safeParse({inputPerMillion: -1, outputPerMillion: 1})
        .success,
    ).toBe(false);
    expect(
      tokenPriceSchema.safeParse({
        inputPerMillion: 1,
        outputPerMillion: 1_000_000,
      }).success,
    ).toBe(false);
  });

  it('refuses a list longer than the hand-edited roof', () => {
    const many: Record<string, unknown> = {};
    for (let index = 0; index <= MAX_PRICED_MODELS; index += 1) {
      many[`local/model-${String(index)}`] = {
        inputPerMillion: 0,
        outputPerMillion: 0,
      };
    }
    expect(pricingSettingsSchema.safeParse(many).success).toBe(false);
  });

  it('replaces one pair, keeps the others, and forgets with null', () => {
    const current = {a: {inputPerMillion: 1, outputPerMillion: 2}};
    const added = mergePricingSettings(current, {
      b: {inputPerMillion: 3, outputPerMillion: 4},
    });
    expect(added).toEqual({
      a: {inputPerMillion: 1, outputPerMillion: 2},
      b: {inputPerMillion: 3, outputPerMillion: 4},
    });

    const forgotten = mergePricingSettings(added, {a: null});
    expect(forgotten).toEqual({
      b: {inputPerMillion: 3, outputPerMillion: 4},
    });
    // Forgetting a pair that is not there is not an error.
    expect(mergePricingSettings(forgotten, {missing: null})).toEqual(forgotten);
  });
});

describe('pricing a turn', () => {
  const catalog = [
    {
      id: 'gpt-5',
      contextTokens: 128_000,
      inputPerMillion: 3,
      outputPerMillion: 15,
    },
  ];

  it('prefers the person’s own price over the listing', () => {
    expect(
      turnPrice({
        provider: 'openai',
        model: 'gpt-5',
        pricing: {
          'openai/gpt-5': {inputPerMillion: 1.25, outputPerMillion: 10},
        },
        catalog,
      }),
    ).toEqual({inputPerMillion: 1.25, outputPerMillion: 10});
  });

  it('uses the listing when the person has not priced the model', () => {
    expect(
      turnPrice({
        provider: 'openai',
        model: 'gpt-5',
        pricing: {},
        catalog,
      }),
    ).toEqual({inputPerMillion: 3, outputPerMillion: 15});
  });

  it('is unknown when neither source prices the model', () => {
    expect(
      turnPrice({
        provider: 'local',
        model: 'gemma',
        pricing: {},
      }),
    ).toBeUndefined();
  });

  it('turns tokens and a per-million price into integer micro-dollars', () => {
    expect(
      costMicroUsd(
        {promptTokens: 1000, completionTokens: 500},
        {inputPerMillion: 3, outputPerMillion: 15},
      ),
    ).toBe(3000 + 7500);
    // A fraction of a micro-dollar rounds rather than accumulates.
    expect(
      costMicroUsd(
        {promptTokens: 1, completionTokens: 0},
        {inputPerMillion: 0.5, outputPerMillion: 0},
      ),
    ).toBe(1);
  });
});
