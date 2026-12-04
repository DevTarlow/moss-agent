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
 * The situations Auto can recognise, in the order the router asks about them.
 *
 * These are the categories Claude Code Router routes by, narrowed to the ones a
 * turn in this app can actually be in: there is no separate web-search model
 * here (the search is a tool any model can call), and no "think" mode (a turn
 * either carries a reasoning part the server produced or it does not).
 */
export const ROUTING_RULE_KEYS = [
  'picture',
  'planning',
  'longContext',
  'shortQuestion',
  'background',
  'voice',
] as const;

export const routingRuleKeySchema = z.enum(ROUTING_RULE_KEYS);

export type RoutingRuleKey = z.infer<typeof routingRuleKeySchema>;

/**
 * What each kind of work asks for.
 *
 * The values are tiers rather than models, because the three tier rows are the
 * only place a model is named: a rule says "this kind of work is the Deep kind",
 * and the Deep row decides which Deep means. Every default reproduces the
 * behaviour the build had before these rules existed — a picture and planning
 * are Deep, a short question in a Read Only chat is Quick, a background look is
 * Standard — except `longContext`, which starts at Standard, meaning "no
 * long-context rule". Turning routing on therefore changes nothing until the
 * person assigns a model and chooses a rule.
 */
export const routingRulesSchema = z.object({
  picture: modelTierSchema.default('deep'),
  planning: modelTierSchema.default('deep'),
  longContext: modelTierSchema.default('standard'),
  shortQuestion: modelTierSchema.default('quick'),
  background: modelTierSchema.default('standard'),
  /*
   * A spoken turn is the one that has somebody waiting in real time. Standard
   * means the rule does not fire, which is what every file from before it did.
   */
  voice: modelTierSchema.default('standard'),
});

export type RoutingRules = z.infer<typeof routingRulesSchema>;

export const DEFAULT_ROUTING_RULES: RoutingRules = Object.freeze(
  routingRulesSchema.parse({}),
);

/**
 * The conversation size at which the long-context rule is considered.
 *
 * An estimate, not a tokenizer reading: the router sees the stored events and
 * the message, and four characters per token is close enough to decide "this is
 * a long conversation". The default is the same 12K the app keeps as its
 * working window for a 16K local server, so the rule fires while there is still
 * room rather than after a provider has refused the request.
 */
export const DEFAULT_LONG_CONTEXT_TOKENS = 12_000;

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
  rules: routingRulesSchema.default(DEFAULT_ROUTING_RULES),
  longContextTokens: z
    .number()
    .int()
    .min(1_000)
    .max(1_000_000)
    .default(DEFAULT_LONG_CONTEXT_TOKENS),
});

export type RoutingSettings = z.infer<typeof routingSettingsSchema>;

export function defaultRoutingSettings(): RoutingSettings {
  return {
    enabled: false,
    tiers: {},
    rules: DEFAULT_ROUTING_RULES,
    longContextTokens: DEFAULT_LONG_CONTEXT_TOKENS,
  };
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
  /*
   * One rule at a time rather than the whole block: a two-window save must not
   * turn a rule the other window just changed back into its default.
   */
  rules: z
    .object({
      picture: modelTierSchema.optional(),
      planning: modelTierSchema.optional(),
      longContext: modelTierSchema.optional(),
      shortQuestion: modelTierSchema.optional(),
      background: modelTierSchema.optional(),
      voice: modelTierSchema.optional(),
    })
    .optional(),
  longContextTokens: z
    .number()
    .int()
    .min(1_000)
    .max(1_000_000)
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
  const rules: RoutingRules = {...current.rules};
  for (const key of ROUTING_RULE_KEYS) {
    const value = patch.rules?.[key];
    if (value !== undefined) {
      rules[key] = value;
    }
  }
  return {
    enabled: patch.enabled ?? current.enabled,
    tiers,
    rules,
    longContextTokens: patch.longContextTokens ?? current.longContextTokens,
  };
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
  /**
   * The replayed conversation plus this message, estimated in tokens.
   *
   * Absent when the caller has no history to measure (a test, or a surface that
   * is not a turn); the long-context rule then simply does not fire.
   */
  contextTokens?: number;
}

export interface TierDecision {
  tier: ModelTier;
  reason: string;
}

/** The preferences the classifier reads, and the threshold for long context. */
export interface ClassifyOptions {
  rules?: RoutingRules;
  longContextTokens?: number;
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
 * code and the work words need a model that can plan, a conversation that is
 * already long needs a model that can hold it, and Quick is chosen only where a
 * wrong answer is cheap — a short question in a chat that cannot write
 * anything.
 *
 * **A rule set to Standard is not a decision.** It means the person does not
 * want this kind of work treated specially, so the classifier falls through to
 * the next rule instead of claiming a tier the person did not assign. That is
 * also why a message with code or a work word cannot become Quick merely
 * because Planning was set to Standard: its condition is still recognised, and
 * the short-question rule is skipped for it.
 */
export function classifyTurn(
  intent: TurnIntent,
  options: ClassifyOptions = {},
): TierDecision {
  const rules = options.rules ?? DEFAULT_ROUTING_RULES;
  const threshold = options.longContextTokens ?? DEFAULT_LONG_CONTEXT_TOKENS;

  if (intent.attachments > 0 && rules.picture !== 'standard') {
    return {tier: rules.picture, reason: 'the message carries a picture'};
  }

  const planning = planningReason(intent.text);
  if (planning !== undefined && rules.planning !== 'standard') {
    return {tier: rules.planning, reason: planning};
  }

  if (
    (intent.contextTokens ?? 0) >= threshold &&
    rules.longContext !== 'standard'
  ) {
    return {tier: rules.longContext, reason: 'the conversation is long'};
  }

  if (
    planning === undefined &&
    intent.readOnly &&
    intent.text.trim().length < 200 &&
    rules.shortQuestion !== 'standard'
  ) {
    return {
      tier: rules.shortQuestion,
      reason: 'a short question in a chat that cannot change anything',
    };
  }

  return {tier: 'standard', reason: 'an ordinary request'};
}

/** Why this message looks like planning work, or undefined when it does not. */
function planningReason(text: string): string | undefined {
  if (HAS_CODE_FENCE.test(text)) {
    return 'the message contains code';
  }
  if (ASKS_FOR_WORK.test(text)) {
    return 'the message asks for work a small model is likely to get wrong';
  }
  if (text.trim().length > 400) {
    return 'a long request';
  }
  return undefined;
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
