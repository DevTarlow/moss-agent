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
 * A `429` needs a narrower reading than every other status. It is the one
 * status providers use both for a temporary per-minute limit and for an empty
 * account: OpenAI reports both, and Gemini reports a per-minute limit as
 * "Quota exceeded for quota metric … per minute". The generic quota sentences
 * therefore cannot mean a bill on a `429`; only an explicit exhausted balance,
 * insufficient quota or credit, or a request for payment does. Everything else
 * stays `undefined`, so a person who only has to wait is not sent to a billing
 * page.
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
  /insufficient[_ ](?:quota|balance|credits?)|(?:credit|account)[_ ]balance|out of credits?|no credits? remaining|quota (?:exceeded|exhausted)|exceeded (?:your|the) (?:current )?quota|payment required|billing/iu;

/**
 * The billing phrases that are safe to trust on a `429`.
 *
 * The phrases above include `quota exceeded` and `exceeded your current quota`,
 * which Gemini also uses for a per-minute limit. A `429` therefore gets only
 * the phrases that cannot describe a temporary limit: an explicit insufficient
 * quota or balance, an exhausted credit balance, or a request for payment.
 */
const EXHAUSTED_ACCOUNT_SIGNAL =
  /insufficient[_ ](?:quota|balance|credits?)|(?:credit|account)[_ ]balance|out of credits?|no credits? remaining|payment required/iu;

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
 * it appears. A `429` is billing only when the body names an exhausted balance,
 * credit or quota; the generic quota sentences do not decide it there. The
 * other statuses that can mean either are decided by the body; a `403` with no
 * explanation stays `auth`, because the key and the account's access are the
 * two things the person can check.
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
  if (status === 429) {
    if (EXHAUSTED_ACCOUNT_SIGNAL.test(body)) {
      return 'billing';
    }
  } else if (BILLING_SIGNAL.test(body)) {
    return 'billing';
  }
  if (AUTH_SIGNAL.test(body)) {
    return 'auth';
  }
  return status === 403 ? 'auth' : undefined;
}
