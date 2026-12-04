/**
 * What this computer can run, and the setup it should run.
 *
 * The app owns no chat engine, so it cannot choose a model for the person — but
 * it can read what the machine reports and say which of OpenBMB's MiniCPM
 * setups fits, with the command that starts it. This module is the shape of that
 * answer; the probing and the arithmetic live in
 * `packages/runtime/src/hardware-advisor.ts`, because that is Node's business
 * and this package has no Node by design.
 *
 * **The one number that matters is the headroom.** A desktop compositor and
 * Electron share the graphics card with whatever model is loaded, and a server
 * allowed to fill the card makes the window stutter and then fail. So a
 * recommendation is made against `effectiveVramMb` minus `VRAM_HEADROOM_MB`, and
 * the estimate it reports is never above that budget. The two statements are the
 * same one: at least 1 GB of the card stays free.
 *
 * Nothing here is a download, a process or a setting. The app still ships and
 * starts no chat model; a recommendation is text and a copy button.
 */

/**
 * The VRAM a model setup may not spend.
 *
 * A strict 1024 MB, not a percentage: the compositor and Electron do not scale
 * their demand with the card, so a share would leave a small card with nothing
 * and a large one with room it does not need.
 */
export const VRAM_HEADROOM_MB = 1024;

/** The graphics vendors the probe can recognise. */
export const GPU_VENDORS = [
  'nvidia',
  'amd',
  'apple',
  'intel',
  'unknown',
] as const;

export type GpuVendor = (typeof GPU_VENDORS)[number];

/** One graphics device, as the OS reported it. */
export interface GpuInfo {
  /** The device's own name: "NVIDIA GeForce RTX 3060", "Apple M3 Max". */
  name: string;
  /**
   * The card's total memory, in MiB.
   *
   * Null when the OS reports no dedicated figure — Apple unified memory, an
   * Intel integrated GPU, an AMD card seen only through sysfs without a size.
   */
  vramTotalMb: number | null;
  /** The free figure the driver reported, when it reports one. */
  vramFreeMb: number | null;
  vendor: GpuVendor;
}

/**
 * The machine, as detection found it.
 *
 * A reading rather than a preference, so it is never written to settings. Every
 * number is MiB (1024 × 1024 bytes), which is the unit both `nvidia-smi` and the
 * sysfs files report in.
 */
export interface HardwareProfile {
  /** `process.platform`: `linux`, `darwin`, `win32`, or whatever reports. */
  platform: string;
  arch: string;
  cpuModel: string;
  totalRamMb: number;
  availableRamMb: number;
  gpus: GpuInfo[];
  /**
   * What a model has to work with on the best card, or `0`.
   *
   * The primary discrete GPU's total VRAM, 70% of unified memory on Apple
   * Silicon, or zero when there is no usable graphics card. A card smaller than
   * the headroom alone is reported in `gpus` but counts as zero here: it cannot
   * hold a model and the buffer, so pretending otherwise would break the
   * arithmetic the budget is built on.
   */
  effectiveVramMb: number;
  /** `max(0, effectiveVramMb - VRAM_HEADROOM_MB)`: what a setup may use. */
  safeVramBudgetMb: number;
}

/**
 * The four setups, from the processor to a large card.
 *
 * Ids rather than labels because the card stores neither: the tier a machine
 * matched is recomputed from the profile each time, and the switcher's words are
 * `SETUP_TIER_LABELS`.
 */
export const SETUP_TIER_IDS = [
  'cpu-compact',
  'vram-6-8gb-trio',
  'vram-12gb-moe',
  'vram-16gb-plus',
] as const;

export type SetupTierId = (typeof SETUP_TIER_IDS)[number];

/** The switcher's words, and the badge beside the machine's own reading. */
export const SETUP_TIER_LABELS: Record<SetupTierId, string> = {
  'cpu-compact': 'CPU only',
  'vram-6-8gb-trio': '6–8 GB VRAM',
  'vram-12gb-moe': '12 GB VRAM',
  'vram-16gb-plus': '16 GB+ VRAM',
};

/**
 * Where a companion model's row goes, when the app has a row for it.
 *
 * `capabilities.vision` is Settings → Capabilities → Reading pictures, and
 * `routing.quick` is the Quick tier. The app has no other row a second server
 * can fill, which is why the OCR model has none.
 */
export type CompanionRoutingTarget = 'capabilities.vision' | 'routing.quick';

/** The model that answers, with the command that starts it. */
export interface ModelSuggestion {
  /** The OpenBMB name, as the panel and the guide spell it. */
  name: string;
  /** The quantization, and the projector when the model needs one. */
  quant: string;
  /** What it is for, in the words of the app's own settings. */
  role: string;
  /** A copy-ready `llama-server` command, newline-separated. */
  command: string;
  /** Why this one, and what it costs the machine. */
  notes: string;
}

/** A second model, when the setup runs more than one server. */
export interface CompanionModelSuggestion {
  name: string;
  quant: string;
  role: string;
  /**
   * The command for this server.
   *
   * Optional because not every companion is one the app starts — the OCR model
   * is an alternative for the same port rather than a third process.
   */
  command?: string;
  /** The Settings row this server answers for, when there is one. */
  routingTarget?: CompanionRoutingTarget;
  /**
   * The address a capability or routing row would be pointed at.
   *
   * The address the recommendation already put in `command`, spelled as the
   * settings block stores it, so the card can write the same address it tells
   * the person to start.
   */
  baseUrl?: string;
}

/**
 * OpenBMB's sampling advice for MiniCPM in llama.cpp.
 *
 * `min_p` is the one with a consequence: llama.cpp's own default is a small
 * probability floor, and a tiny model under one can fall into a repetition
 * loop. The transport deliberately sends no sampling values — the endpoint's
 * own defaults are the better answer for a model it is actually serving — so
 * these travel as server flags and as this note, never as a request field.
 */
export interface SetupSampling {
  temperature: number;
  topP: number;
  minP: number;
  /** One sentence a person can act on. */
  note: string;
}

/** The setup a machine should run, and what it costs. */
export interface ModelSetupRecommendation {
  tier: SetupTierId;
  /** The plain-English headline, e.g. "12 GB VRAM — MiniCPM5-15B-A2.5B MoE". */
  title: string;
  /** One or two sentences: why this fits, and what stays free. */
  summary: string;
  /** Total VRAM the whole setup is estimated to hold. */
  estimatedVramMb: number;
  /**
   * `effectiveVramMb - estimatedVramMb`.
   *
   * At least `VRAM_HEADROOM_MB` for the recommendation detection chose — the
   * budget is what makes that true. A preview of a tier the machine cannot run
   * is the only case where this goes negative, and it is how the card says so.
   */
  headroomRemainingMb: number;
  primaryModel: ModelSuggestion;
  companionModels: CompanionModelSuggestion[];
  sampling: SetupSampling;
}

/** Everything `hardware.detect` answers. */
export interface HardwareAdvisorReport {
  /** What the machine reported. */
  profile: HardwareProfile;
  /** The setup detection chose for it. */
  recommendation: ModelSetupRecommendation;
  /** All four, in `SETUP_TIER_IDS` order, so the card can compare them. */
  tiers: ModelSetupRecommendation[];
}

/**
 * A MiB figure as the sentence around it says it: `11 GB`, `4.9 GB`.
 *
 * Shared with the runtime because the recommendation's own sentences and the
 * card's facts line must round the same number the same way; a second formatter
 * in the window is how "12 GB" and "11.7 GB" end up describing one card.
 */
export function formatVramGb(mb: number): string {
  const value = mb / 1024;
  const digits = Math.abs(value) >= 100 ? 0 : 1;
  return `${value.toFixed(digits).replace(/\.0$/u, '')} GB`;
}
