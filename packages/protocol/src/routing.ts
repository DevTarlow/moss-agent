/**
 * Which model answers a turn, and what a person pinned for one chat.
 *
 * The app has one active endpoint. A person who also keeps a smaller or a larger
 * model can say here which one is quick, which is ordinary and which is deep; a
 * turn that names a tier runs on that tier's model, and a chat can pin a tier
 * (or stay on Auto) without touching the bot or the install.
 *
 * **A tier is a pair, not a config.** The address, the key and the window come
 * from the provider's one config, so naming two models of the same provider does
 * not store its address twice. A blank model means "whatever that endpoint
 * serves", which is the only honest answer for a local server with one model
 * loaded.
 *
 * **Off is the default, and an absent tier means the tier below it.** A settings
 * file from before routing existed upgrades to exactly the behaviour it had: one
 * endpoint, no classification, no failover.
 */
import {z} from 'zod';

import {LOCAL_PROVIDER_ID, modelProviderIdSchema} from './providers.js';

/**
 * The three kinds of work, cheapest first.
 *
 * Three rather than PilotDeck's four: the four there separate "complex" from
 * "reasoning", and this app has no judged tier to tell them apart — a heuristic
 * that claimed to would be a label with nothing behind it. The names are the
 * words the window draws.
 */
export const MODEL_TIERS = ['quick', 'standard', 'deep'] as const;

export const modelTierSchema = z.enum(MODEL_TIERS);

export type ModelTier = z.infer<typeof modelTierSchema>;

/**
 * What one chat's chooser stores.
 *
 * `auto` is first because it is the default and the word absent means it: a
 * conversation written before the chooser existed follows Auto.
 */
export const MODEL_ROUTES = ['auto', ...MODEL_TIERS] as const;

export const modelRouteSchema = z.enum(MODEL_ROUTES);

export type ModelRoute = z.infer<typeof modelRouteSchema>;

/** The route of a chat that never chose one, or whose choice was dropped. */
export function routeOf(route: ModelRoute | undefined): ModelRoute {
  return route ?? 'auto';
}

/** Whether a route names a tier rather than the classifier. */
export function isModelTier(route: ModelRoute): route is ModelTier {
  return route !== 'auto';
}

/**
 * One tier's answer: a provider, and the model to name there.
 *
 * The provider defaults to the local endpoint so a person who never typed a
 * provider still has a valid row; the model is blank-able because "the one the
 * server loaded" is a real answer and the probe fills it in.
 */
export const tierChoiceSchema = z.object({
  provider: modelProviderIdSchema.default(LOCAL_PROVIDER_ID),
  model: z.string().trim().max(200).default(''),
});

export type TierChoice = z.infer<typeof tierChoiceSchema>;

export const modelTiersSchema = z.object({
  quick: tierChoiceSchema.optional(),
  standard: tierChoiceSchema.optional(),
  deep: tierChoiceSchema.optional(),
});

export type ModelTiers = z.infer<typeof modelTiersSchema>;

/**
 * The routing block.
 *
 * `enabled` is the one switch. `tiers.standard` absent means the active
 * endpoint, and Quick and Deep absent mean Standard — so turning the switch on
 * before assigning anything changes nothing, which is the safe order for a
 * person exploring the card.
 */
export const routingSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  tiers: modelTiersSchema.default({}),
});

export type RoutingSettings = z.infer<typeof routingSettingsSchema>;

export function defaultRoutingSettings(): RoutingSettings {
  return {enabled: false, tiers: {}};
}

/**
 * A patch of the routing block.
 *
 * A tier set to `null` removes it; absent leaves what is stored. That is how the
 * window clears a Quick model without inventing a sentinel pair, and it keeps a
 * two-window save from erasing a tier the other window had just set.
 */
export const routingSettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  tiers: z
    .object({
      quick: tierChoiceSchema.nullable().optional(),
      standard: tierChoiceSchema.nullable().optional(),
      deep: tierChoiceSchema.nullable().optional(),
    })
    .optional(),
});

export type RoutingSettingsPatch = z.infer<typeof routingSettingsPatchSchema>;

export function mergeRoutingSettings(
  current: RoutingSettings,
  patch: RoutingSettingsPatch,
): RoutingSettings {
  const tiers: ModelTiers = {...current.tiers};
  for (const tier of MODEL_TIERS) {
    const value = patch.tiers?.[tier];
    if (value === undefined) {
      continue;
    }
    if (value === null) {
      delete tiers[tier];
    } else {
      tiers[tier] = value;
    }
  }
  return {enabled: patch.enabled ?? current.enabled, tiers};
}
