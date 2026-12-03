/**
 * What a million tokens cost, when the app knows.
 *
 * Some endpoints publish prices — OpenRouter puts them in its model list — and
 * most do not. A price is therefore a fact with a source rather than a constant:
 * the person's own figures live here, keyed by the pair that answered, and the
 * probe's catalogue wins over them when the endpoint reported one.
 *
 * **The unit is dollars per million tokens**, because that is how providers
 * quote and how a person comparing two models reads them. A turn's cost is kept
 * as an integer number of micro-dollars so a total that adds a thousand turns
 * does not drift the way a sum of floats does.
 *
 * **No price is not zero.** An unpriced model is a model the app has nothing to
 * say about; the card says so rather than showing a figure it invented.
 */
import {z} from 'zod';

import type {ModelCard} from './model-server.js';

/**
 * One model's price.
 *
 * The cap is a typo guard, not a market judgement: a figure in the tens of
 * thousands per million is possible, and a figure in the billions is a decimal
 * point that moved. Both fields are required so a half-entered price cannot be
 * stored as "input free, output unknown".
 */
export const MAX_PRICE_PER_MILLION = 100_000;

export const tokenPriceSchema = z.object({
  inputPerMillion: z.number().nonnegative().max(MAX_PRICE_PER_MILLION),
  outputPerMillion: z.number().nonnegative().max(MAX_PRICE_PER_MILLION),
});

export type TokenPrice = z.infer<typeof tokenPriceSchema>;

/**
 * How a pair is named in the price document.
 *
 * The provider is half the identity: `openai/gpt-5` and
 * `openrouter/openai/gpt-5` can differ in price, and a key that named only the
 * model would make one answer for both.
 */
export function priceKey(provider: string, model: string): string {
  return `${provider}/${model}`;
}

/** A roof on a document a person edits by hand, not a product limit. */
export const MAX_PRICED_MODELS = 200;

/** Every price the person has typed, by {@link priceKey}. */
export const pricingSettingsSchema = z
  .record(z.string().min(1).max(320), tokenPriceSchema)
  .superRefine((prices, context) => {
    if (Object.keys(prices).length > MAX_PRICED_MODELS) {
      context.addIssue({
        code: 'custom',
        message: `Keep at most ${String(MAX_PRICED_MODELS)} prices.`,
      });
    }
  });

export type PricingSettings = z.infer<typeof pricingSettingsSchema>;

/**
 * A patch of the price list.
 *
 * `null` forgets a pair, which is what "use the endpoint's price again" means;
 * absent leaves it. The list is merged by key rather than replaced so a second
 * window cannot drop the prices it never saw.
 */
export const pricingSettingsPatchSchema = z.record(
  z.string().min(1).max(320),
  tokenPriceSchema.nullable(),
);

export type PricingSettingsPatch = z.infer<typeof pricingSettingsPatchSchema>;

export function defaultPricingSettings(): PricingSettings {
  return {};
}

export function mergePricingSettings(
  current: PricingSettings,
  patch: PricingSettingsPatch,
): PricingSettings {
  const merged: PricingSettings = {...current};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * The price for one pair, from the two sources the app has.
 *
 * The person's own figure wins over the endpoint's listing: they typed it for a
 * reason the listing cannot know (a negotiated rate, a cached-input discount the
 * app does not model). A model neither source prices is `undefined` rather than
 * zero, which is what keeps the card from claiming free work nobody made free.
 */
export function turnPrice(options: {
  provider: string;
  model: string;
  pricing: PricingSettings;
  /** What the endpoint said about this model, when it said anything. */
  catalog?: readonly ModelCard[];
}): TokenPrice | undefined {
  const typed = options.pricing[priceKey(options.provider, options.model)];
  if (typed !== undefined) {
    return typed;
  }
  const card = options.catalog?.find((entry) => entry.id === options.model);
  return card?.inputPerMillion === undefined ||
    card.outputPerMillion === undefined
    ? undefined
    : {
        inputPerMillion: card.inputPerMillion,
        outputPerMillion: card.outputPerMillion,
      };
}

/**
 * What one request cost, in integer micro-dollars.
 *
 * A price is dollars per million tokens, so a token count times that price is
 * already micro-dollars: `tokens × price` is `(tokens / 1e6) × price × 1e6`.
 * Integers rather than floats because a dashboard that adds a thousand turns
 * should not gain a cent from binary rounding.
 */
export function costMicroUsd(
  usage: {promptTokens: number; completionTokens: number},
  price: TokenPrice,
): number {
  return Math.round(
    usage.promptTokens * price.inputPerMillion +
      usage.completionTokens * price.outputPerMillion,
  );
}
