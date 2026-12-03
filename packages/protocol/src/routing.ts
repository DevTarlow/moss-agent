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

/** The words the window draws for a tier, and the router's sentences. */
export const MODEL_TIER_LABELS: Record<ModelTier, string> = {
  quick: 'Quick',
  standard: 'Standard',
  deep: 'Deep',
};

/**
 * What a turn records about how its model was chosen.
 *
 * Not part of the frozen spec: the pair in the spec is what answered, and this
 * is the decision that led there, kept beside it so "why was this answer from
 * the cheap model" has an answer without parsing a transcript. `auto` says the
 * classifier chose; false says the chat pinned the tier.
 */
export const turnRouteSchema = z.object({
  tier: modelTierSchema,
  reason: z.string().trim().min(1).max(240),
  auto: z.boolean(),
});

export type TurnRoute = z.infer<typeof turnRouteSchema>;

/** What the classifier sees: the message, and what the turn is allowed to do. */
export interface TurnIntent {
  text: string;
  /** How many pictures the message carries. */
  attachments: number;
  /** Whether the chat is Read Only, which is what makes Quick safe for a question. */
  readOnly: boolean;
}

export interface TierDecision {
  tier: ModelTier;
  reason: string;
}

/**
 * A request that wants a model that can hold more than a sentence.
 *
 * Deliberately a word list rather than a second model: a judge call would add a
 * request and its latency to every turn, and a local 2B model is the least
 * reliable part of the stack to ask "is this hard". The list is visible,
 * editable by the person through the per-chat chooser, and wrong only in ways a
 * pin corrects.
 */
const ASKS_FOR_WORK =
  /\b(audit|analyse|analyze|analysis|architect|benchmark|debug|design|fix|implement|migrate|migration|plan|refactor|review|tests?)\b/iu;

const HAS_CODE_FENCE = /```/u;

/**
 * Which kind of model a turn looks like it needs.
 *
 * The order is the order of certainty: a picture needs a model that can see,
 * code and the work words need a model that can plan, length alone is a weaker
 * signal, and Quick is chosen only where a wrong answer is cheap — a short
 * question in a chat that cannot write anything.
 */
export function classifyTurn(intent: TurnIntent): TierDecision {
  if (intent.attachments > 0) {
    return {tier: 'deep', reason: 'the message carries a picture'};
  }
  if (HAS_CODE_FENCE.test(intent.text)) {
    return {tier: 'deep', reason: 'the message contains code'};
  }
  if (ASKS_FOR_WORK.test(intent.text)) {
    return {
      tier: 'deep',
      reason: 'the message asks for work a small model is likely to get wrong',
    };
  }
  if (intent.text.trim().length > 400) {
    return {tier: 'deep', reason: 'a long request'};
  }
  if (intent.readOnly && intent.text.trim().length < 200) {
    return {
      tier: 'quick',
      reason: 'a short question in a chat that cannot change anything',
    };
  }
  return {tier: 'standard', reason: 'an ordinary request'};
}

/**
 * Whether a tier names a model of its own.
 *
 * Standard always does: its model is the active endpoint when the tier is
 * unset. A Quick or Deep that is not set is not a promise the router can keep,
 * so the turn falls back to Standard and the recorded tier says Standard.
 */
export function tierIsAssigned(
  tier: ModelTier,
  routing: RoutingSettings,
): boolean {
  return tier === 'standard' || routing.tiers[tier] !== undefined;
}

/**
 * The pairs a turn tries, in order: its tier, then Standard, then the endpoint
 * the person would have used before routing existed.
 *
 * The last candidate is what makes routing a preference rather than a trap: a
 * person who assigns a Deep model that stops answering still gets an answer
 * from the endpoint the app was already on. A pair that appears twice is tried
 * once.
 */
export function routeCandidates(
  tier: ModelTier,
  routing: RoutingSettings,
  active: TierChoice,
): TierChoice[] {
  const standard = routing.tiers.standard ?? active;
  const primary = tier === 'standard' ? standard : routing.tiers[tier] ?? standard;
  const seen = new Set<string>();
  const pairs: TierChoice[] = [];
  for (const pair of [primary, standard, active]) {
    const key = `${pair.provider}\u0000${pair.model}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    pairs.push(pair);
  }
  return pairs;
}
