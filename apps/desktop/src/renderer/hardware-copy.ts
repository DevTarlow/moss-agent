/**
 * The sentences the hardware advisor draws, and the one write it makes.
 *
 * Held apart from the component for the reason `model-copy.ts` is: these are
 * the decisions worth testing without a DOM — which card the machine has, how
 * the budget is said, whether a preview fits, and whether the second port is
 * still free to point at. The component is then only the drawing.
 *
 * The apply helper is the careful one. The app has one local address in
 * settings, so a second local server is the generic OpenAI-compatible entry;
 * that entry may already be somebody's provider, a routing tier or the picture
 * maker, and repointing it blind would quietly send a conversation somewhere
 * else. Every one of those cases is a refusal with a sentence, never a write.
 */
import {
  formatVramGb,
  modelAddressIsLoopback,
  OPENAI_COMPLETIONS_PROVIDER_ID,
  VRAM_HEADROOM_MB,
} from '@marimo/protocol';
import type {
  CompanionModelSuggestion,
  HardwareProfile,
  ModelSetupRecommendation,
  PublicSettings,
  SettingsPatch,
} from '@marimo/protocol';

/**
 * The machine as one line: what card, how much of it, how much RAM.
 *
 * A Mac is not described as a card plus system memory twice: its graphics
 * memory *is* its memory, so the line says how much is unified and how much of
 * it the advisor counts as the GPU budget.
 */
export function describeHardware(profile: HardwareProfile): string {
  const parts: string[] = [];
  const usable = profile.gpus.filter(
    (gpu) =>
      gpu.vendor === 'apple' || (gpu.vramTotalMb ?? 0) >= VRAM_HEADROOM_MB,
  );
  const named = usable.length > 0 ? usable : profile.gpus;
  const apple = named.find((gpu) => gpu.vendor === 'apple');

  if (named.length === 0) {
    parts.push('No usable graphics card');
  } else {
    parts.push(named.map((gpu) => gpu.name).join(' + '));
  }

  if (apple !== undefined) {
    parts.push(`${formatVramGb(profile.totalRamMb)} unified memory`);
    parts.push(`about ${formatVramGb(profile.effectiveVramMb)} for models`);
    return parts.join(' · ');
  }

  if (profile.effectiveVramMb > 0) {
    parts.push(`${formatVramGb(profile.effectiveVramMb)} VRAM`);
  } else if (profile.gpus.length > 0) {
    parts.push('no usable dedicated VRAM');
  }
  parts.push(`${formatVramGb(profile.totalRamMb)} system RAM`);
  return parts.join(' · ');
}

/** The subtraction, spelled out so the 1 GB is not a hidden number. */
export function describeBudget(profile: HardwareProfile): string {
  if (profile.effectiveVramMb === 0) {
    return 'No VRAM budget: the model runs on the processor and system memory.';
  }
  return (
    `${formatVramGb(profile.effectiveVramMb)} − ` +
    `${formatVramGb(VRAM_HEADROOM_MB)} held back for the desktop = ` +
    `${formatVramGb(profile.safeVramBudgetMb)} safe VRAM budget`
  );
}

/** Whether a tier the card is previewing can actually run on this machine. */
export function fitsBudget(
  recommendation: ModelSetupRecommendation,
  profile: HardwareProfile,
): boolean {
  return recommendation.estimatedVramMb <= profile.safeVramBudgetMb;
}

/**
 * What the selected setup costs, or why it does not fit.
 *
 * A preview of a larger tier is the one honest way to show what a better card
 * would buy; saying the shortfall in the same sentence is what stops it reading
 * as a recommendation for this machine.
 */
export function describeFit(
  recommendation: ModelSetupRecommendation,
  profile: HardwareProfile,
): string {
  if (profile.effectiveVramMb === 0 && recommendation.estimatedVramMb === 0) {
    return 'The model uses system RAM and no VRAM.';
  }
  if (!fitsBudget(recommendation, profile)) {
    const needed = recommendation.estimatedVramMb;
    const budget = profile.safeVramBudgetMb;
    return (
      `This setup needs about ${formatVramGb(needed)}; this computer has ` +
      `${formatVramGb(budget)} safe (${formatVramGb(needed - budget)} short), ` +
      'so it will not fit.'
    );
  }
  return (
    `This setup holds about ${formatVramGb(recommendation.estimatedVramMb)} ` +
    `of the ${formatVramGb(profile.safeVramBudgetMb)} safe budget, leaving ` +
    `about ${formatVramGb(recommendation.headroomRemainingMb)} free for the ` +
    'desktop.'
  );
}

/** A write, or the sentence saying why there is none. */
export type SecondPortPlan =
  {ok: true; patch: SettingsPatch} | {ok: false; problem: string};

/**
 * The patch that points the pictures row (and Quick) at the second server.
 *
 * The custom endpoint has to be free: an entry already answering a turn, a
 * routing tier or the picture maker is somebody's choice, and this helper's
 * job is one click for a fresh install rather than a reassignment. `active` is
 * never in the patch, so the chat endpoint stays on :8080. Quick is written
 * only when routing is already on and has no Quick model — switching routing
 * on by itself would change where turns go for a button about pictures.
 */
export function secondPortPatch(
  settings: PublicSettings,
  companion: CompanionModelSuggestion,
): SecondPortPlan {
  const baseUrl = companion.baseUrl;
  if (baseUrl === undefined) {
    return {
      ok: false,
      problem: 'This setup names no second address to point a row at.',
    };
  }
  if (settings.modelServer.active === OPENAI_COMPLETIONS_PROVIDER_ID) {
    return {
      ok: false,
      problem:
        'The OpenAI-compatible entry is the endpoint answering turns. ' +
        'Change the source back to This computer first.',
    };
  }
  const custom = settings.modelServer.configs[OPENAI_COMPLETIONS_PROVIDER_ID];
  if (custom.url.trim().length > 0 && !modelAddressIsLoopback(custom.url)) {
    return {
      ok: false,
      problem:
        `The OpenAI-compatible entry is already used for ${custom.url}. ` +
        'Clear or change that address first.',
    };
  }
  const inUse = [
    settings.routing.tiers.quick,
    settings.routing.tiers.standard,
    settings.routing.tiers.deep,
    settings.capabilities.image,
  ].some((choice) => choice?.provider === OPENAI_COMPLETIONS_PROVIDER_ID);
  if (inUse) {
    return {
      ok: false,
      problem:
        'The OpenAI-compatible entry already answers a routing tier or the ' +
        'picture tool. Move that row first, then apply this.',
    };
  }

  const patch: SettingsPatch = {
    modelServer: {configs: {openai_completions: {url: baseUrl}}},
    capabilities: {
      vision: {provider: OPENAI_COMPLETIONS_PROVIDER_ID, model: ''},
    },
  };
  if (settings.routing.enabled && settings.routing.tiers.quick === undefined) {
    patch.routing = {
      tiers: {quick: {provider: OPENAI_COMPLETIONS_PROVIDER_ID, model: ''}},
    };
  }
  return {ok: true, patch};
}

/** Whether the helper's write has already landed. */
export function secondPortApplied(
  settings: PublicSettings,
  companion: CompanionModelSuggestion,
): boolean {
  const baseUrl = companion.baseUrl;
  if (baseUrl === undefined) {
    return false;
  }
  const custom = settings.modelServer.configs[OPENAI_COMPLETIONS_PROVIDER_ID];
  return (
    settings.capabilities.vision?.provider === OPENAI_COMPLETIONS_PROVIDER_ID &&
    custom.url === baseUrl
  );
}
