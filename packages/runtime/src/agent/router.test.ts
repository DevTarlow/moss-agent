/**
 * The router: what it chooses, what it records, and what it does when the
 * first choice refuses.
 *
 * `resolvePair` is injected, so these tests prove the decision — order,
 * fallback, the recorded reason — without a probe, a network or a real server.
 * The probe's own rules live with `model-server.test.ts`.
 */
import {describe, expect, it} from 'vitest';

import {
  defaultModelServerSettings,
  defaultRoutingSettings,
} from '@marimo/protocol';
import type {
  ModelProviderId,
  RoutingSettings,
  TierChoice,
  TurnRoute,
} from '@marimo/protocol';

import type {ResolvedModelEndpoint} from '../model-server.js';
import {ModelRouter} from './router.js';

/** Settings with the local endpoint (or a named one) and a routing block. */
function settingsOf(
  routing: RoutingSettings,
  options: {active?: ModelProviderId; model?: string} = {},
): {
  modelServer: ReturnType<typeof defaultModelServerSettings>;
  routing: RoutingSettings;
} {
  const base = defaultModelServerSettings();
  const active = options.active ?? 'local';
  return {
    modelServer: {
      ...base,
      active,
      configs: {
        ...base.configs,
        [active]: {...base.configs[active], model: options.model ?? ''},
      },
    },
    routing,
  };
}

function enabled(tiers: RoutingSettings['tiers']): RoutingSettings {
  return {...defaultRoutingSettings(), enabled: true, tiers};
}

/** A resolver that answers every pair, in the shape the probe returns. */
function resolver(
  answer: (pair: TierChoice) => ResolvedModelEndpoint | undefined = () =>
    undefined,
): {
  calls: Array<{pair: TierChoice; verify: boolean}>;
  resolve: (
    pair: TierChoice,
    options: {verify: boolean},
  ) => Promise<ResolvedModelEndpoint>;
} {
  const calls: Array<{pair: TierChoice; verify: boolean}> = [];
  return {
    calls,
    resolve: async (pair, options) => {
      calls.push({pair, verify: options.verify});
      return (
        answer(pair) ?? {
          ok: true,
          provider: pair.provider,
          baseUrl: `https://${pair.provider}.example/v1`,
          model: pair.model.length > 0 ? pair.model : 'served',
          contextTokens: 32_768,
          apiKey: '',
        }
      );
    },
  };
}

function failing(_pair: TierChoice, problem: string): ResolvedModelEndpoint {
  return {ok: false, problem};
}

const pairKey = (pair: TierChoice): string =>
  `${pair.provider}/${pair.model}`;

describe('ModelRouter', () => {
  it('asks the active endpoint and nothing else when routing is off', async () => {
    const answers = resolver();
    const router = new ModelRouter({
      readSettings: async () =>
        settingsOf({...defaultRoutingSettings(), enabled: false}),
      resolvePair: answers.resolve,
    });

    const resolved = await router.resolve({text: 'refactor this'});
    expect(resolved.ok).toBe(true);
    expect(resolved.ok && resolved.route).toBeUndefined();
    expect(answers.calls).toEqual([
      {pair: {provider: 'local', model: ''}, verify: false},
    ]);
  });

  it('uses the endpoint resolver itself when routing is off', async () => {
    let activeCalls = 0;
    const router = new ModelRouter({
      readSettings: async () =>
        settingsOf({...defaultRoutingSettings(), enabled: false}),
      resolvePair: async () => {
        throw new Error('the off switch must not resolve a pair');
      },
      resolveActive: async () => {
        activeCalls += 1;
        return {
          ok: true,
          provider: 'local',
          baseUrl: 'http://127.0.0.1:8080/v1',
          model: 'served',
          contextTokens: 32_768,
          apiKey: '',
        };
      },
    });

    const resolved = await router.resolve({text: 'hello'});
    expect(resolved.ok && resolved.model).toBe('served');
    expect(activeCalls).toBe(1);
  });

  it('pins a chat to the tier it asks for and records the reason', async () => {
    const answers = resolver();
    const router = new ModelRouter({
      readSettings: async () =>
        settingsOf(
          enabled({deep: {provider: 'openai', model: 'gpt-5'}}),
        ),
      resolvePair: answers.resolve,
    });

    const resolved = await router.resolve({route: 'deep'});
    expect(resolved.ok).toBe(true);
    const route = resolved.ok ? resolved.route : undefined;
    expect(route?.tier).toBe('deep');
    expect(route?.auto).toBe(false);
    expect(route?.reason).toContain('asks for Deep');
    expect(pairKey(answers.calls[0]!.pair)).toBe('openai/gpt-5');
    // A routed turn verifies its candidate before the turn is written.
    expect(answers.calls[0]!.verify).toBe(true);
  });

  it('classifies an Auto turn and records the tier and reason', async () => {
    const answers = resolver();
    const router = new ModelRouter({
      readSettings: async () =>
        settingsOf(enabled({deep: {provider: 'openai', model: 'gpt-5'}})),
      resolvePair: answers.resolve,
    });

    const resolved = await router.resolve({
      text: 'please refactor the loader',
      readOnly: true,
    });
    const route: TurnRoute | undefined = resolved.ok
      ? resolved.route
      : undefined;
    expect(route?.tier).toBe('deep');
    expect(route?.auto).toBe(true);
    expect(route?.reason).toContain('asks for work');
  });

  it('falls back to Standard when the tier refuses, and keeps the pair that answered', async () => {
    const answers = resolver((pair) =>
      pair.provider === 'openai'
        ? failing(pair, 'OpenAI refused the API key (401).')
        : undefined,
    );
    const router = new ModelRouter({
      readSettings: async () =>
        settingsOf(
          enabled({
            deep: {provider: 'openai', model: 'gpt-5'},
            standard: {provider: 'anthropic', model: 'claude-sonnet-4'},
          }),
        ),
      resolvePair: answers.resolve,
    });

    const resolved = await router.resolve({route: 'deep'});
    expect(resolved.ok).toBe(true);
    expect(resolved.ok && resolved.model).toBe('claude-sonnet-4');
    /*
     * The pair is what actually answered, so the route says Standard — the
     * transcript badge must not claim the Deep model that refused. The reason
     * keeps the request and names the pair that answered.
     */
    expect(resolved.ok && resolved.route?.tier).toBe('standard');
    const reason = resolved.ok ? (resolved.route?.reason ?? '') : '';
    expect(reason).toContain('asks for Deep');
    expect(reason).toContain('failed over');
    expect(reason).toContain('anthropic/claude-sonnet-4');
    expect(answers.calls.map((call) => pairKey(call.pair))).toEqual([
      'openai/gpt-5',
      'anthropic/claude-sonnet-4',
    ]);
  });

  it('names every candidate when none of them answers', async () => {
    const answers = resolver((pair) =>
      failing(pair, 'nothing is listening'),
    );
    const router = new ModelRouter({
      readSettings: async () =>
        settingsOf(
          enabled({standard: {provider: 'anthropic', model: 'claude-sonnet-4'}}),
        ),
      resolvePair: answers.resolve,
    });

    const resolved = await router.resolve({route: 'standard'});
    expect(resolved.ok).toBe(false);
    const problem = resolved.ok ? '' : resolved.problem;
    expect(problem).toContain('anthropic/claude-sonnet-4');
    expect(problem).toContain('This computer');
  });

  it('resolves the frozen pair on a resume and does not choose again', async () => {
    const answers = resolver();
    const router = new ModelRouter({
      readSettings: async () =>
        settingsOf(enabled({deep: {provider: 'openai', model: 'gpt-5'}})),
      resolvePair: answers.resolve,
    });

    const resolved = await router.resolve({
      pinned: {provider: 'anthropic', model: 'claude-sonnet-4'},
      text: 'refactor this',
    });
    expect(resolved.ok).toBe(true);
    expect(answers.calls).toHaveLength(1);
    expect(pairKey(answers.calls[0]!.pair)).toBe(
      'anthropic/claude-sonnet-4',
    );
  });

  it('uses the ordinary model, unverified, for a background call', async () => {
    const answers = resolver();
    const router = new ModelRouter({
      readSettings: async () =>
        settingsOf(
          enabled({
            quick: {provider: 'openai', model: 'gpt-5-mini'},
            standard: {provider: 'anthropic', model: 'claude-sonnet-4'},
          }),
        ),
      resolvePair: answers.resolve,
    });

    await router.resolve({background: true});
    expect(answers.calls).toEqual([
      {
        pair: {provider: 'anthropic', model: 'claude-sonnet-4'},
        verify: false,
      },
    ]);
  });

  it('lets a background call follow the background rule', async () => {
    const answers = resolver();
    const router = new ModelRouter({
      readSettings: async () => {
        const routing = enabled({
          quick: {provider: 'openai', model: 'gpt-5-mini'},
          standard: {provider: 'anthropic', model: 'claude-sonnet-4'},
        });
        return settingsOf({
          ...routing,
          rules: {...routing.rules, background: 'quick'},
        });
      },
      resolvePair: answers.resolve,
    });

    await router.resolve({background: true});
    expect(answers.calls[0]).toEqual({
      pair: {provider: 'openai', model: 'gpt-5-mini'},
      verify: false,
    });
  });

  it('sends a long conversation to the long-context tier', async () => {
    const answers = resolver();
    const router = new ModelRouter({
      readSettings: async () => {
        const routing = enabled({
          deep: {provider: 'openai', model: 'gpt-5'},
        });
        return settingsOf({
          ...routing,
          rules: {...routing.rules, longContext: 'deep'},
          longContextTokens: 10_000,
        });
      },
      resolvePair: answers.resolve,
    });

    const resolved = await router.resolve({
      text: 'what changed?',
      readOnly: true,
      contextTokens: 10_000,
    });
    expect(resolved.ok && resolved.route).toEqual({
      tier: 'deep',
      reason: 'the conversation is long',
      auto: true,
    });
    expect(pairKey(answers.calls[0]!.pair)).toBe('openai/gpt-5');
  });

  it('says why a pinned tier with no model used Standard', async () => {
    const answers = resolver();
    const router = new ModelRouter({
      readSettings: async () => settingsOf(enabled({})),
      resolvePair: answers.resolve,
    });

    const resolved = await router.resolve({route: 'quick'});
    expect(resolved.ok && resolved.route).toEqual({
      tier: 'standard',
      reason: 'Quick has no model, so Standard answered',
      auto: false,
    });
  });

  it('tries an endpoint that refused a key last, and still tries it', async () => {
    // Every candidate refuses, so the loop reaches the degraded one — last.
    const answers = resolver((pair) => failing(pair, 'nothing is listening'));
    const router = new ModelRouter({
      readSettings: async () =>
        settingsOf(
          enabled({
            quick: {provider: 'openai', model: 'gpt-5-mini'},
            standard: {provider: 'anthropic', model: 'claude-sonnet-4'},
          }),
        ),
      resolvePair: answers.resolve,
    });

    router.markFailed({provider: 'openai', model: 'gpt-5-mini'}, 'model-auth');
    const resolved = await router.resolve({route: 'quick'});
    expect(resolved.ok).toBe(false);
    expect(answers.calls.map((call) => pairKey(call.pair))).toEqual([
      'anthropic/claude-sonnet-4',
      'local/',
      'openai/gpt-5-mini',
    ]);
  });

  it('does not remember a failure that is not about the endpoint', async () => {
    const answers = resolver();
    const router = new ModelRouter({
      readSettings: async () =>
        settingsOf(
          enabled({
            quick: {provider: 'openai', model: 'gpt-5-mini'},
            standard: {provider: 'anthropic', model: 'claude-sonnet-4'},
          }),
        ),
      resolvePair: answers.resolve,
    });

    router.markFailed({provider: 'openai', model: 'gpt-5-mini'}, 'turn');
    await router.resolve({route: 'quick'});
    expect(pairKey(answers.calls[0]!.pair)).toBe('openai/gpt-5-mini');
  });
});
