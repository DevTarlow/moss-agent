/**
 * Choosing the model a turn runs on, and deciding what to do when it cannot.
 *
 * This is the one place that turns a chat's route, the routing block and a
 * message into a resolved endpoint. It sits beside the probe rather than inside
 * it: the probe answers "is this endpoint alive", and the router answers "which
 * endpoint should be asked at all".
 *
 * **Off is the endpoint the person chose.** With routing disabled the router
 * makes the same call the app made before this existed, with no extra probe and
 * no recorded route, so a version 8 settings file cannot tell the difference.
 *
 * **A resume never re-chooses.** The pending turn already froze a pair and its
 * harness hash, and the engine refuses a resume whose hash moved. So a resume
 * resolves the recorded pair again (the address may have changed) and nothing
 * else, which is also why a chat cannot fail over in the middle of a card.
 *
 * **Failover happens before the turn is written.** Each candidate is verified —
 * a local probe, or a provider's `/models` — and the first one that answers
 * becomes the pair in `turn.started`. A candidate that refused is named in the
 * sentence the chat shows when every one of them refused. There is deliberately
 * no mid-turn swap: the frozen spec names the pair, and a reasoning model's
 * replayed content is not portable to another provider.
 */
import {
  activeModelEndpoint,
  classifyTurn,
  isModelProviderId,
  LOCAL_PROVIDER_ID,
  MODEL_TIER_LABELS,
  routeCandidates,
  routeOf,
  tierIsAssigned,
} from '@marimo/protocol';
import type {
  AgentModel,
  ModelRoute,
  ModelServerSettings,
  ModelTier,
  RoutingSettings,
  TierChoice,
  TurnRoute,
} from '@marimo/protocol';

import type {ResolvedModelEndpoint} from '../model-server.js';

/** What a turn asks the router for: the message, the chat, and where it is. */
export interface RouteIntent {
  /** The chat's pinned route; absent or `auto` means classify this message. */
  route?: ModelRoute;
  text?: string;
  attachments?: number;
  readOnly?: boolean;
  /**
   * The replayed conversation plus the message, estimated in tokens.
   *
   * The long-context rule needs a size, and the router is the right place to
   * ask it: a rule that never fires because nothing measured the conversation
   * would be a switch with no effect.
   */
  contextTokens?: number;
  /**
   * The pair a pending turn already froze.
   *
   * A resume must resolve this pair, not a newly chosen one: the engine refuses
   * a resume whose harness hash changed, and a card answered an hour later
   * should not silently answer from a different model.
   */
  pinned?: AgentModel;
  /**
   * A call that is not a turn — a summary, a review, a helper.
   *
   * It asks for the ordinary model with no verification and no recorded route:
   * its prompt is not the person's message, so classifying it would be a guess,
   * and failing over is not what a background look is for.
   */
  background?: boolean;
}

export interface ModelRouterOptions {
  /** The settings the router decides from, read per turn. */
  readSettings: () => Promise<{
    modelServer: ModelServerSettings;
    routing: RoutingSettings;
  }>;
  /** One pair, resolved. The app supplies the probe's `resolvePair`. */
  resolvePair: (
    pair: TierChoice,
    options: {verify: boolean},
  ) => Promise<ResolvedModelEndpoint>;
  /**
   * The endpoint the person chose, exactly as a turn resolved before routing.
   *
   * The off switch must not merely be equivalent to the old behaviour; it uses
   * the same call, so the probe's own caching and its local-per-turn rule are
   * unchanged. Absent in a test, which resolves the active pair directly.
   */
  resolveActive?: () => Promise<ResolvedModelEndpoint>;
  now?: () => number;
}

/** How long a refused endpoint is tried last rather than first. */
const DEGRADED_MS = 10 * 60 * 1000;

export class ModelRouter {
  /**
   * Endpoints that refused during a turn, until a while has passed.
   *
   * Only a credential or billing refusal is worth remembering: those are facts
   * about the account that will not fix themselves between two turns, and trying
   * them first every time turns a routing feature into a slow way to fail. A
   * transport error is not remembered, because the next turn's verification asks
   * the endpoint again.
   */
  private readonly degraded = new Map<
    string,
    {until: number; reason: string}
  >();

  constructor(private readonly options: ModelRouterOptions) {}

  async resolve(intent: RouteIntent = {}): Promise<ResolvedModelEndpoint> {
    const settings = await this.options.readSettings();
    const active = activeModelEndpoint(settings.modelServer);
    const activePair: TierChoice = {
      provider: active.provider,
      model: active.model,
    };

    if (!settings.routing.enabled) {
      return await (this.options.resolveActive?.() ??
        this.options.resolvePair(activePair, {verify: false}));
    }

    if (intent.pinned !== undefined) {
      if (!isModelProviderId(intent.pinned.provider)) {
        return {
          ok: false,
          problem:
            `The model that started this turn is ${intent.pinned.provider}, ` +
            'which this build no longer offers. Start the turn again from a ' +
            'chat on an endpoint in Settings → Model server.',
        };
      }
      return await this.options.resolvePair(
        {provider: intent.pinned.provider, model: intent.pinned.model},
        {verify: true},
      );
    }

    if (intent.background === true) {
      /*
       * A background call — a memory review, or a helper doing work for a
       * planning turn — follows its own preference. That is the "strong main,
       * light sub" arrangement: the turn can be on Deep while the helper it
       * hands a piece of work to is on Quick. A tier the person did not assign
       * falls back to Standard, exactly as an Auto turn does.
       */
      const preferred = settings.routing.rules.background;
      const ordinary =
        settings.routing.tiers[preferred] ??
        settings.routing.tiers.standard ??
        activePair;
      return await this.options.resolvePair(ordinary, {verify: false});
    }

    const requested = routeOf(intent.route);
    let tier: ModelTier;
    let reason: string;
    let auto = false;
    if (requested === 'auto') {
      const decision = classifyTurn(
        {
          text: intent.text ?? '',
          attachments: intent.attachments ?? 0,
          readOnly: intent.readOnly === true,
          ...(intent.contextTokens === undefined
            ? {}
            : {contextTokens: intent.contextTokens}),
        },
        {
          rules: settings.routing.rules,
          longContextTokens: settings.routing.longContextTokens,
        },
      );
      tier = decision.tier;
      reason = decision.reason;
      auto = true;
    } else {
      tier = requested;
      reason = `this chat asks for ${MODEL_TIER_LABELS[tier]}`;
    }

    /*
     * A tier with no model of its own is not a promise this can keep. Standard
     * always has one — the active endpoint — so an unset Quick or Deep lands
     * there, and the recorded route says Standard rather than claiming a model
     * the person never assigned.
     */
    if (!tierIsAssigned(tier, settings.routing)) {
      reason = `${MODEL_TIER_LABELS[tier]} has no model, so Standard answered`;
      tier = 'standard';
    }

    const candidates = routeCandidates(tier, settings.routing, activePair);
    const primary = candidates[0] ?? activePair;
    const healthy = candidates.filter(
      (pair) => this.degradedReason(pair) === undefined,
    );
    const skipped = candidates.filter(
      (pair) => this.degradedReason(pair) !== undefined,
    );
    const failures: string[] = [];

    /*
     * The memo is a hint rather than a wall: the skipped pairs are tried after
     * the healthy ones, so a stale memory of a refusal can make a turn slower
     * but cannot make it impossible.
     */
    for (const pair of [...healthy, ...skipped]) {
      const resolved = await this.options.resolvePair(pair, {verify: true});
      if (resolved.ok) {
        return {
          ...resolved,
          route: answeredRoute(pair, {
            tier,
            reason,
            auto,
            routing: settings.routing,
            primary,
          }),
        };
      }
      failures.push(`${labelOf(pair)}: ${resolved.problem}`);
    }

    return {
      ok: false,
      problem: `No model answered. ${failures.join(' ')}`,
    };
  }

  /**
   * Remembers an endpoint that refused a key or an account.
   *
   * The engine reports the pair it actually ran on, which for the local
   * endpoint is the model the server served rather than the blank a tier may
   * hold — so the key is the provider there. One local server is one endpoint.
   */
  markFailed(
    model: {provider: string; model: string},
    code: string | undefined,
  ): void {
    if (code !== 'model-auth' && code !== 'model-billing') {
      return;
    }
    this.degraded.set(keyOf(model), {
      until: (this.options.now?.() ?? Date.now()) + DEGRADED_MS,
      reason:
        code === 'model-auth'
          ? 'it refused the key'
          : 'the account is out of credit',
    });
  }

  /** The reason this pair is being tried last, or why it no longer is. */
  private degradedReason(pair: TierChoice): string | undefined {
    const key = keyOf(pair);
    const entry = this.degraded.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if ((this.options.now?.() ?? Date.now()) >= entry.until) {
      this.degraded.delete(key);
      return undefined;
    }
    return entry.reason;
  }
}

/**
 * The identity a memo is kept under.
 *
 * The local endpoint is one process whatever model a tier typed beside it, so
 * its key is the provider; two hosted models of one provider are two entries.
 */
function keyOf(pair: {provider: string; model: string}): string {
  return pair.provider === LOCAL_PROVIDER_ID
    ? LOCAL_PROVIDER_ID
    : `${pair.provider}\u0000${pair.model}`;
}

/** How a failed candidate is named in the sentence a person reads. */
function labelOf(pair: TierChoice): string {
  if (pair.provider === LOCAL_PROVIDER_ID) {
    return 'This computer';
  }
  return pair.model.length > 0
    ? `${pair.provider}/${pair.model}`
    : pair.provider;
}

/**
 * The route a turn records once one of its candidates answered.
 *
 * `tier` names the tier the *answer* came from, not the one that was asked for.
 * A fallback that answered while the route still said Deep would put a model in
 * the transcript badge that never ran; the requested tier and the pair that
 * answered instead stay in the reason.
 */
function answeredRoute(
  pair: TierChoice,
  request: {
    tier: ModelTier;
    reason: string;
    auto: boolean;
    routing: RoutingSettings;
    primary: TierChoice;
  },
): TurnRoute {
  const answered = tierOfCandidate(pair, request);
  if (samePair(pair, request.primary)) {
    return {tier: answered, reason: request.reason, auto: request.auto};
  }
  return {
    tier: answered,
    reason:
      `${request.reason}; failed over from ` +
      `${MODEL_TIER_LABELS[request.tier]} to ${MODEL_TIER_LABELS[answered]} ` +
      `(${labelOf(pair)})`,
    auto: request.auto,
  };
}

/**
 * Which tier a candidate pair belongs to.
 *
 * The candidates are the requested tier, Standard, then the active endpoint.
 * Checking the requested tier first keeps a Deep that shares Standard's pair
 * labelled Deep; anything else that answered — the Standard pair or the final
 * endpoint fallback — is Standard, which is the tier the app would have used
 * before routing existed.
 */
function tierOfCandidate(
  pair: TierChoice,
  request: {
    tier: ModelTier;
    routing: RoutingSettings;
  },
): ModelTier {
  if (request.tier !== 'standard') {
    const requested = request.routing.tiers[request.tier];
    if (requested !== undefined && samePair(pair, requested)) {
      return request.tier;
    }
  }
  return 'standard';
}

function samePair(left: TierChoice, right: TierChoice): boolean {
  return left.provider === right.provider && left.model === right.model;
}
