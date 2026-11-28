/**
 * What a provider's refusal is about: the key, or the account behind it.
 *
 * An HTTP status alone does not settle this. OpenAI reports an exhausted quota
 * as a `429`, Anthropic reports a credit balance as a `400`, DeepSeek and
 * OpenRouter report no credit as a `402`, and a `403` can be a revoked key, a
 * model the account cannot use, or a country the provider does not serve.
 * Providers put the distinction in the body, so that is where it is read; the
 * status is only the fallback for a body that says nothing.
 *
 * The two answers lead to different actions. `auth` is fixed in the key field.
 * `billing` is fixed on the provider's billing page or by choosing another
 * endpoint — sending the person back to a key field they have already used
 * correctly costs them the turn and teaches them the message is wrong.
 *
 * `undefined` is the third answer and has to stay: a rate limit, a bad address
 * and a missing model are failures the endpoint reports in its own words, and
 * dressing them as an account problem would be a worse lie than the generic
 * sentence.
 */

/** What a failed request needs the person to change. */
export type ProviderFailureKind = 'auth' | 'billing';

/**
 * The phrases providers use when the account cannot pay for the request.
 *
 * Kept to phrases rather than a bare `quota`, because a rate limit can mention
 * a quota without anything being wrong with the account. `insufficient_quota`
 * and `insufficient_balance` are the unambiguous codes; the sentences around
 * them carry the same meaning.
 */
const BILLING_SIGNAL =
  /insufficient[_ ](?:quota|balance|credits?)|(?:credit|account) balance|out of credit|quota (?:exceeded|exhausted)|exceeded (?:your|the) (?:current )?quota|payment required|billing/iu;

/**
 * The phrases providers use for a key that is wrong or not allowed.
 *
 * A body that names the key is the only thing that separates Gemini's
 * `400 API_KEY_INVALID` from a request it simply did not like, which is why
 * this is checked for every status rather than only for a `401`.
 */
const AUTH_SIGNAL =
  /invalid[_ ]api[_ ]key|api[_ ]key[_ ]invalid|api key (?:is )?(?:invalid|not valid)|incorrect api key|invalid authentication|unauthorized|authentication (?:failed|error)|no auth credentials|missing (?:an? )?api key|permission[_ ]denied/iu;

/**
 * The kind of account failure a response reports, or nothing it can name.
 *
 * `402` is payment required wherever it appears, and `401` is the key wherever
 * it appears. The statuses that can mean either are decided by the body; a
 * `403` with no explanation stays `auth`, because the key and the account's
 * access are the two things the person can check.
 */
export function providerFailureKind(
  status: number,
  body: string,
): ProviderFailureKind | undefined {
  if (status === 401) {
    return 'auth';
  }
  if (status === 402) {
    return 'billing';
  }
  if (BILLING_SIGNAL.test(body)) {
    return 'billing';
  }
  if (AUTH_SIGNAL.test(body)) {
    return 'auth';
  }
  return status === 403 ? 'auth' : undefined;
}
