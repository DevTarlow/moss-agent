/**
 * Routing: the stored shape, and the merge a two-window edit depends on.
 *
 * The classifier needs a running turn and lives with the router; this file is
 * only the contract — which words are valid, what a partial tier fills in, and
 * that clearing a tier is `null` rather than an empty pair.
 */
import {describe, expect, it} from 'vitest';

import {
  defaultRoutingSettings,
  isModelTier,
  mergeRoutingSettings,
  modelRouteSchema,
  modelTierSchema,
  routeOf,
  routingSettingsSchema,
} from '../src/routing.js';

describe('routing settings', () => {
  it('starts off with no tier assigned', () => {
    expect(defaultRoutingSettings()).toEqual({enabled: false, tiers: {}});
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
});
