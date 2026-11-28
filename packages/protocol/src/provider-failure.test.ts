/**
 * What a refused request is about, before either reader words the sentence.
 *
 * The transport and the probe both have to decide whether a provider refused
 * the key or the account, and they have to decide it the same way: a person who
 * reads "update the key" on the card must not read "add credit" in the turn log
 * for the same response. These cases are the shapes the catalogue's providers
 * actually send.
 */
import {describe, expect, it} from 'vitest';

import {providerFailureKind} from './index.js';

describe('a provider’s failure', () => {
  it('reads a 401 as the key, whatever the body says', () => {
    expect(providerFailureKind(401, '')).toBe('auth');
    expect(providerFailureKind(401, 'insufficient_quota')).toBe('auth');
  });

  it('reads payment required as billing', () => {
    expect(providerFailureKind(402, '')).toBe('billing');
    expect(
      providerFailureKind(402, '{"error":{"message":"Insufficient Balance"}}'),
    ).toBe('billing');
  });

  it('reads OpenAI’s quota 429 as the account, not a rate limit', () => {
    expect(
      providerFailureKind(
        429,
        '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
      ),
    ).toBe('billing');
  });

  it('reads an exhausted balance or credit code on a 429 as billing', () => {
    expect(
      providerFailureKind(429, '{"error":{"code":"insufficient_balance"}}'),
    ).toBe('billing');
    expect(
      providerFailureKind(429, '{"error":{"code":"credit_balance_exhausted"}}'),
    ).toBe('billing');
    expect(
      providerFailureKind(429, '{"error":{"message":"No credits remaining"}}'),
    ).toBe('billing');
  });

  it('leaves a per-minute quota on a 429 as a rate limit', () => {
    expect(
      providerFailureKind(
        429,
        `{"error":{"code":429,"message":"Quota exceeded for quota metric ` +
          `'Generate Content API requests per minute' and limit ` +
          `'GenerateContentRequestsPerMinutePerProjectPerRegion' of service ` +
          `'generativelanguage.googleapis.com'.","status":"RESOURCE_EXHAUSTED"}}`,
      ),
    ).toBe(undefined);
    expect(
      providerFailureKind(
        429,
        'Rate limit reached for gpt-4o on tokens per min (TPM): Limit 30000, ' +
          'Used 30000, Requested 500. Please try again in 1s.',
      ),
    ).toBe(undefined);
    expect(
      providerFailureKind(429, '{"error":{"message":"quota exceeded"}}'),
    ).toBe(undefined);
  });

  it('reads Anthropic’s credit sentence on a 400', () => {
    expect(
      providerFailureKind(
        400,
        '{"error":{"message":"Your credit balance is too low to access the API"}}',
      ),
    ).toBe('billing');
  });

  it('reads a 403 with a quota message as billing', () => {
    expect(
      providerFailureKind(403, '{"error":"quota exceeded for this account"}'),
    ).toBe('billing');
  });

  it('reads a 403 that says nothing as the key or the account', () => {
    expect(providerFailureKind(403, 'Forbidden')).toBe('auth');
  });

  it('reads Gemini’s invalid-key 400 as the key', () => {
    expect(
      providerFailureKind(
        400,
        'API_KEY_INVALID: The provided API key is invalid.',
      ),
    ).toBe('auth');
  });

  it('leaves a rate limit, a wrong address and a missing model unnamed', () => {
    expect(
      providerFailureKind(429, 'rate limit reached, try again later'),
    ).toBe(undefined);
    expect(providerFailureKind(404, 'Not Found')).toBe(undefined);
    expect(providerFailureKind(500, 'internal error')).toBe(undefined);
    expect(
      providerFailureKind(400, '{"error":{"message":"model not found"}}'),
    ).toBe(undefined);
  });
});
