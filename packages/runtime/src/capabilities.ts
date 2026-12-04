/**
 * Turning the vision row into an endpoint, or into nothing.
 *
 * The same pre-turn probe the model card uses, because a capability is one more
 * way of naming a model and a second way would drift. An absent row is not a
 * failure: it means "whoever answers the turn", which is every install that
 * never set one.
 */
import type {Capabilities, VisionChoice} from '@marimo/protocol';

import type {ResolvedModelEndpoint} from './model-server.js';

/** The endpoint a resolved capability always is: one that answered. */
export type ReadyEndpoint = Extract<ResolvedModelEndpoint, {ok: true}>;

export interface CapabilityResolveOptions {
  capabilities: Capabilities;
  /** The probe, injected so this is testable without a server. */
  resolvePair: (
    pair: VisionChoice,
    options: {verify: boolean},
  ) => Promise<ResolvedModelEndpoint>;
}

/**
 * The endpoint the vision row names, or undefined.
 *
 * Undefined is returned for both "the person did not set it" and "the endpoint
 * refused" — the two are the same decision for the caller (do the default), and
 * a refusal that produced a broken turn would be worse than a quiet fall back to
 * the model already answering. The Settings card is where a refusing endpoint is
 * explained, because that is where it was typed.
 */
export async function resolveVision(
  options: CapabilityResolveOptions,
): Promise<ReadyEndpoint | undefined> {
  const pair = options.capabilities.vision;
  if (pair === undefined) {
    return undefined;
  }
  const resolved = await options.resolvePair(pair, {verify: true});
  return resolved.ok ? resolved : undefined;
}
