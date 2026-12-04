/**
 * Routing: the stored shape, and the merge a two-window edit depends on.
 *
 * The classifier needs a running turn and lives with the router; this file is
 * only the contract — which words are valid, what a partial tier fills in, and
 * that clearing a tier is `null` rather than an empty pair.
 */
import {describe, expect, it} from 'vitest';

import {
  classifyTurn,
  DEFAULT_LONG_CONTEXT_TOKENS,
  DEFAULT_ROUTING_RULES,
  defaultRoutingSettings,
  isModelTier,
  mergeRoutingSettings,
  modelRouteSchema,
  modelTierSchema,
  routeOf,
  routeCandidates,
  routingSettingsSchema,
  tierIsAssigned,
} from '../src/routing.js';

describe('routing settings', () => {
  it('starts off with no tier assigned', () => {
    expect(defaultRoutingSettings()).toEqual({
      enabled: false,
      tiers: {},
      rules: DEFAULT_ROUTING_RULES,
      longContextTokens: DEFAULT_LONG_CONTEXT_TOKENS,
    });
  });

  it('starts with the rules the build had before the rules existed', () => {
    expect(DEFAULT_ROUTING_RULES).toEqual({
      picture: 'deep',
      planning: 'deep',
      longContext: 'standard',
      shortQuestion: 'quick',
      background: 'standard',
      // The rule a version 14 file gains, set so it does not fire.
      voice: 'standard',
    });
  });

  it('accepts auto and the three tiers, and nothing else', () => {
    for (const route of ['auto', 'quick', 'standard', 'deep']) {
      expect(modelRouteSchema.parse(route)).toBe(route);
    }
    expect(modelRouteSchema.safeParse('medium').success).toBe(false);
    expect(modelTierSchema.safeParse('auto').success).toBe(false);
  });

  it('names auto when a chat never chose', () => {
    expect(routeOf(undefined)).toBe('auto');
    expect(routeOf('deep')).toBe('deep');
    expect(isModelTier('deep')).toBe(true);
    expect(isModelTier('auto')).toBe(false);
  });

  it('fills a tier from the local endpoint when only a model is given', () => {
    const parsed = routingSettingsSchema.parse({
      enabled: true,
      tiers: {quick: {model: 'qwen3-4b'}},
    });
    expect(parsed.tiers.quick).toEqual({provider: 'local', model: 'qwen3-4b'});
  });

  it('sets a tier, keeps the others, and clears one with null', () => {
    const current = mergeRoutingSettings(defaultRoutingSettings(), {
      enabled: true,
      tiers: {
        quick: {provider: 'openai', model: 'gpt-5-mini'},
        deep: {provider: 'anthropic', model: 'claude-sonnet-4'},
      },
    });
    expect(current.tiers.quick).toEqual({
      provider: 'openai',
      model: 'gpt-5-mini',
    });
    expect(current.tiers.standard).toBeUndefined();

    const cleared = mergeRoutingSettings(current, {tiers: {quick: null}});
    expect(cleared.enabled).toBe(true);
    expect(cleared.tiers.quick).toBeUndefined();
    expect(cleared.tiers.deep).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4',
    });

    // A patch that mentions neither keeps both the switch and the tiers.
    expect(mergeRoutingSettings(cleared, {})).toEqual(cleared);
  });

  it('merges one rule and one threshold without touching the rest', () => {
    const current = mergeRoutingSettings(defaultRoutingSettings(), {
      rules: {picture: 'quick', longContext: 'deep'},
      longContextTokens: 32_000,
    });
    expect(current.rules.picture).toBe('quick');
    expect(current.rules.longContext).toBe('deep');
    expect(current.rules.planning).toBe('deep');
    expect(current.longContextTokens).toBe(32_000);

    const next = mergeRoutingSettings(current, {
      rules: {picture: 'standard'},
    });
    expect(next.rules.picture).toBe('standard');
    expect(next.rules.longContext).toBe('deep');
    expect(next.longContextTokens).toBe(32_000);
  });

  it('clamps a hand-edited threshold to the range the schema accepts', () => {
    expect(
      routingSettingsSchema.safeParse({
        enabled: true,
        longContextTokens: 10,
      }).success,
    ).toBe(false);
    expect(
      routingSettingsSchema.safeParse({
        enabled: true,
        longContextTokens: 1_000_000,
      }).success,
    ).toBe(true);
  });
});

describe('the Auto classifier', () => {
  it('sends a picture to Deep', () => {
    expect(
      classifyTurn({text: 'what is this?', attachments: 1, readOnly: true}),
    ).toEqual({tier: 'deep', reason: 'the message carries a picture'});
  });

  it('sends code and the work words to Deep', () => {
    expect(
      classifyTurn({text: '```js\nf()\n```', attachments: 0, readOnly: true})
        .tier,
    ).toBe('deep');
    expect(
      classifyTurn({text: 'refactor the loader', attachments: 0, readOnly: true})
        .tier,
    ).toBe('deep');
    expect(
      classifyTurn({text: 'review this', attachments: 0, readOnly: true}).tier,
    ).toBe('deep');
  });

  it('sends a long message to Deep', () => {
    expect(
      classifyTurn({text: 'x'.repeat(401), attachments: 0, readOnly: true})
        .tier,
    ).toBe('deep');
  });

  it('sends a short question in a Read Only chat to Quick', () => {
    const decision = classifyTurn({
      text: 'what does this file do?',
      attachments: 0,
      readOnly: true,
    });
    expect(decision.tier).toBe('quick');
    expect(decision.reason).toContain('short question');
  });

  it('keeps a short question in a writing chat on Standard, because it may change a file', () => {
    expect(
      classifyTurn({text: 'what does this file do?', attachments: 0, readOnly: false})
        .tier,
    ).toBe('standard');
  });

  it('uses the tier the person chose for a picture', () => {
    expect(
      classifyTurn(
        {text: 'what is this?', attachments: 1, readOnly: false},
        {rules: {...DEFAULT_ROUTING_RULES, picture: 'quick'}},
      ),
    ).toEqual({tier: 'quick', reason: 'the message carries a picture'});
  });

  it('sends a long conversation to the long-context tier at the threshold', () => {
    const options = {
      rules: {...DEFAULT_ROUTING_RULES, longContext: 'deep' as const},
      longContextTokens: 20_000,
    };
    expect(
      classifyTurn(
        {
          text: 'what changed?',
          attachments: 0,
          readOnly: true,
          contextTokens: 20_000,
        },
        options,
      ),
    ).toEqual({tier: 'deep', reason: 'the conversation is long'});
    expect(
      classifyTurn(
        {
          text: 'what changed?',
          attachments: 0,
          readOnly: true,
          contextTokens: 19_999,
        },
        options,
      ).tier,
    ).toBe('quick');
  });

  it('does not send code to Quick when Planning is set to Standard', () => {
    expect(
      classifyTurn(
        {text: '```js\nf()\n```', attachments: 0, readOnly: true},
        {rules: {...DEFAULT_ROUTING_RULES, planning: 'standard'}},
      ).tier,
    ).toBe('standard');
  });
});

describe('candidate order', () => {
  const active = {provider: 'local' as const, model: ''};

  it('tries the tier, then Standard, then the endpoint it would have used', () => {
    const routing = {
      ...defaultRoutingSettings(),
      enabled: true,
      tiers: {
        quick: {provider: 'openai' as const, model: 'gpt-5-mini'},
        standard: {provider: 'anthropic' as const, model: 'claude-sonnet-4'},
      },
    };
    expect(routeCandidates('quick', routing, active)).toEqual([
      {provider: 'openai', model: 'gpt-5-mini'},
      {provider: 'anthropic', model: 'claude-sonnet-4'},
      active,
    ]);
  });

  it('tries one pair once', () => {
    const routing = {
      ...defaultRoutingSettings(),
      enabled: true,
      tiers: {standard: active},
    };
    expect(routeCandidates('standard', routing, active)).toEqual([active]);
  });

  it('knows which tiers have a model of their own', () => {
    const routing = defaultRoutingSettings();
    expect(tierIsAssigned('standard', routing)).toBe(true);
    expect(tierIsAssigned('quick', routing)).toBe(false);
    expect(tierIsAssigned('deep', routing)).toBe(false);
  });
});
