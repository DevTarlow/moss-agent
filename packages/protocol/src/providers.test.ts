/**
 * The endpoint catalogue: what Settings offers, and the facts that travel with
 * an id.
 *
 * The transport has no `if (provider === ...)` in it, so the differences that
 * matter — whether a key is required, whether streamed usage may be asked for —
 * have to be correct here. A missing entry compiles as an incomplete record; a
 * wrong flag is a turn that fails at an endpoint nobody can test from CI.
 */
import {describe, expect, it} from 'vitest';

import {
  agentModelSchema,
  HISTORICAL_PROVIDER_IDS,
  isModelProviderId,
  LOCAL_PROVIDER_ID,
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDERS,
  modelProvider,
  modelProviderIdSchema,
  OPENAI_COMPLETIONS_PROVIDER_ID,
  PROVIDER_IDS,
  providerIdSchema,
  streamUsageFor,
} from './index.js';

describe('the model endpoint catalogue', () => {
  it('draws the local endpoint first and the rest after it', () => {
    expect(MODEL_PROVIDER_IDS[0]).toBe(LOCAL_PROVIDER_ID);
    expect(MODEL_PROVIDER_IDS).toEqual([
      'local',
      'openai',
      'anthropic',
      'gemini',
      'deepseek',
      'openrouter',
      'groq',
      'mistral',
      'xai',
      'openai_completions',
    ]);
  });

  it('has a descriptor and a label for every offered endpoint', () => {
    for (const id of MODEL_PROVIDER_IDS) {
      const descriptor = MODEL_PROVIDERS[id];
      expect(descriptor.id).toBe(id);
      expect(descriptor.label.length).toBeGreaterThan(0);
      expect(descriptor.blurb.length).toBeGreaterThan(0);
      expect(modelProvider(id)).toBe(descriptor);
    }
  });

  it('uses https for every provider with a known address', () => {
    for (const id of MODEL_PROVIDER_IDS) {
      if (id === LOCAL_PROVIDER_ID || id === OPENAI_COMPLETIONS_PROVIDER_ID) {
        continue;
      }
      expect(MODEL_PROVIDERS[id].defaultBaseUrl, id).toMatch(/^https:\/\//u);
      expect(MODEL_PROVIDERS[id].requiresApiKey, id).toBe(true);
    }
  });

  it('leaves the custom entry blank and keyless, and the local one keyless', () => {
    expect(MODEL_PROVIDERS.openai_completions.defaultBaseUrl).toBe('');
    expect(MODEL_PROVIDERS.openai_completions.requiresApiKey).toBe(false);
    expect(MODEL_PROVIDERS.local.requiresApiKey).toBe(false);
    expect(MODEL_PROVIDERS.local.defaultBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1/u);
  });

  it('skips streamed usage where a compatibility layer rejects it', () => {
    // The three endpoints whose compatibility layers may refuse an unsupported
    // field. A quiet token count is the smaller loss.
    expect(MODEL_PROVIDERS.gemini.streamUsage).toBe(false);
    expect(MODEL_PROVIDERS.anthropic.streamUsage).toBe(false);
    expect(MODEL_PROVIDERS.openai_completions.streamUsage).toBe(false);
    expect(MODEL_PROVIDERS.openai.streamUsage).toBe(true);
    expect(MODEL_PROVIDERS.local.streamUsage).toBe(true);
  });
});

describe('provider ids a document may carry', () => {
  it('keeps the historical ids parseable but not offered', () => {
    expect(PROVIDER_IDS).toContain('llamacpp');
    expect(PROVIDER_IDS).toContain('opencode_go');
    expect(MODEL_PROVIDER_IDS).not.toContain('llamacpp');
    expect(MODEL_PROVIDER_IDS).not.toContain('opencode_go');
    for (const id of HISTORICAL_PROVIDER_IDS) {
      expect(providerIdSchema.safeParse(id).success).toBe(true);
      expect(modelProviderIdSchema.safeParse(id).success).toBe(false);
    }
  });

  it('tells an offered endpoint from history', () => {
    expect(isModelProviderId('local')).toBe(true);
    expect(isModelProviderId('openai')).toBe(true);
    expect(isModelProviderId('llamacpp')).toBe(false);
    expect(isModelProviderId('opencode_go')).toBe(false);
  });

  it('never asks a historical endpoint to skip something it cannot know', () => {
    // A turn recorded by an older build names an endpoint this one does not
    // offer; the transport's generic answer is what keeps that log readable.
    expect(streamUsageFor('llamacpp')).toBe(true);
    expect(streamUsageFor('opencode_go')).toBe(true);
    expect(streamUsageFor('gemini')).toBe(false);
  });

  it('still parses a model pair that names a hosted provider', () => {
    expect(
      agentModelSchema.safeParse({provider: 'openai', model: 'gpt-5-mini'})
        .success,
    ).toBe(true);
    expect(
      agentModelSchema.safeParse({provider: 'openai', model: '  '}).success,
    ).toBe(false);
  });
});
