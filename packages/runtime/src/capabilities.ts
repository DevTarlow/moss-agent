/**
 * Turning a capability row into an endpoint, or into nothing.
 *
 * The same probe and the same pre-turn verification the router uses, because a
 * capability is one more way of naming a model and a second way would drift. An
 * absent row is not a failure: for `vision` it means the chat model, and for
 * `image` it means there is no tool to offer.
 */
import type {Capabilities, TierChoice} from '@marimo/protocol';

import type {ResolvedModelEndpoint} from './model-server.js';

/** The endpoint a resolved capability always is: one that answered. */
export type ReadyEndpoint = Extract<ResolvedModelEndpoint, {ok: true}>;

/** The jobs that are not conversations. */
export const CAPABILITY_KINDS = ['vision', 'image'] as const;

export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];

export interface CapabilityResolveOptions {
  capabilities: Capabilities;
  /** The probe, injected so this is testable without a server. */
  resolvePair: (
    pair: TierChoice,
    options: {verify: boolean},
  ) => Promise<ResolvedModelEndpoint>;
}

/**
 * The endpoint a capability names, or undefined.
 *
 * Undefined is returned for both "the person did not set this" and "the endpoint
 * that was set refused" — the two are the same decision for the caller (do the
 * default), and a refusal that produced a broken tool would be worse than a
 * quiet fall back to the model already answering. The Settings card is where a
 * refusing endpoint is explained, because that is where it was typed.
 */
export async function resolveCapability(
  kind: CapabilityKind,
  options: CapabilityResolveOptions,
): Promise<ReadyEndpoint | undefined> {
  const pair = options.capabilities[kind];
  if (pair === undefined) {
    return undefined;
  }
  const resolved = await options.resolvePair(pair, {verify: true});
  return resolved.ok ? resolved : undefined;
}
