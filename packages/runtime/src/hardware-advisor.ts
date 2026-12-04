/**
 * The model setup this computer can hold.
 *
 * The app owns no chat engine, so it cannot choose the weights a person runs.
 * What it can do is read what the machine reports and answer which of OpenBMB's
 * MiniCPM setups fits, with the command that starts it — and that is this file.
 * It is the Electron-free half of the Model server card's advice: the parsers,
 * the tier rule and the command builder are pure, and every OS access is a
 * function the caller can replace, so a fixture can prove the arithmetic on a
 * machine that has no card at all.
 *
 * **The one number that matters is 1024.** A desktop compositor and Electron
 * share the card with whatever model is loaded; a server allowed to fill it is
 * a window that stutters and then a failed allocation. So the budget a setup is
 * measured against is the card's total minus `VRAM_HEADROOM_MB`, and the
 * estimate a recommendation reports is never above that budget. The two
 * statements are the same one: at least 1 GB of the card stays free.
 *
 * **Every probe is a read, and a missing tool is an answer.** `nvidia-smi`,
 * `rocm-smi`, the sysfs file, `sysctl` and `system_profiler` are inventory
 * commands run without a shell and with a short timeout; a machine that has
 * none of them is a CPU-only machine, not a failure. The app still starts no
 * server: what this module produces is text and a copy button, and the second
 * port is the person's own second `llama-server`.
 */
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {
  arch as hostArch,
  cpus,
  freemem,
  platform as hostPlatform,
  totalmem,
} from 'node:os';

import type {
  CompanionModelSuggestion,
  GpuInfo,
  GpuVendor,
  HardwareAdvisorReport,
  HardwareProfile,
  ModelSetupRecommendation,
  ModelSuggestion,
  SetupSampling,
  SetupTierId,
} from '@marimo/protocol';
import {formatVramGb, VRAM_HEADROOM_MB} from '@marimo/protocol';

/*
 * A short local name for the shared formatter: the summaries are template
 * strings, and `formatVramGb(...)` five times in one sentence is the sort of
 * length that makes the sentence unreadable in the source.
 */
const formatGb = formatVramGb;

/** Bytes in the MiB every figure here is expressed in. */
export const BYTES_PER_MB = 1024 * 1024;

/**
 * How much of unified memory a model setup may plan to use on Apple Silicon.
 *
 * A share rather than a figure because a Mac's graphics memory *is* its system
 * memory, and macOS will not hand a process all of it. 70% is the number this
 * build plans against, and the 1 GB headroom comes off it afterwards like any
 * other card.
 */
export const APPLE_UNIFIED_MEMORY_SHARE = 0.7;

/**
 * The safe budgets at which each tier begins, in MiB.
 *
 * Expressed against `safeVramBudgetMb`, never the raw total: the whole point is
 * that a 6 GB card and a 7 GB card are the same question once the reserve is
 * taken off, while the raw numbers make them look different.
 */
export const SETUP_TIER_THRESHOLDS = {
  trio: 4500,
  moe: 9500,
  plus: 14500,
} as const;

/** One command, with the timeout it is allowed. */
export type CommandRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<string | undefined>;

/** One file's text, or undefined when it cannot be read. */
export type TextFileReader = (path: string) => Promise<string | undefined>;

/** The seams `detectHardware` takes, all optional and all replaced in tests. */
export interface HardwareProbeOptions {
  platform?: string;
  arch?: string;
  cpuModel?: string;
  totalRamMb?: number;
  availableRamMb?: number;
  run?: CommandRunner;
  readTextFile?: TextFileReader;
}

/** How many `/sys/class/drm/cardN` entries the AMD fallback looks at. */
const SYSFS_CARDS = 8;

const GPU_TIMEOUT_MS = 4_000;
/** `system_profiler` enumerates every display and is the slowest probe here. */
const SYSTEM_PROFILER_TIMEOUT_MS = 8_000;
const SYSCTL_TIMEOUT_MS = 4_000;

const NVIDIA_ARGS = [
  '--query-gpu=name,memory.total,memory.free',
  '--format=csv,noheader,nounits',
] as const;
const ROCM_ARGS = ['--showmeminfo', 'vram', '--json'] as const;

function runOnce(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * The real command runner.
 *
 * A failure is `undefined`, not an exception: a probe that is not installed, a
 * driver that will not answer and a command that times out are all "this
 * machine did not tell us", which the caller already handles.
 */
const defaultRun: CommandRunner = async (file, args, timeoutMs) => {
  try {
    return await runOnce(file, args, timeoutMs);
  } catch {
    return undefined;
  }
};

const defaultReadTextFile: TextFileReader = async (path) => {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
};

function bytesToMb(bytes: number): number {
  return Math.round(bytes / BYTES_PER_MB);
}

/** A number the OS wrote as either a JSON number or a numeric string. */
function numberFrom(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

/** A non-empty string field, trimmed; anything else is absent. */
function textFrom(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * One MiB figure from an `nvidia-smi` cell.
 *
 * Some cards report `[N/A]` or `[Not Supported]` for one of the two memory
 * fields, and the CSV keeps that text rather than a number. It is absent, not
 * zero: a card whose free memory is unknown has not told us it has none.
 */
function smiMb(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^(?:\[?\s*n\/a\s*\]?|not supported|unknown)$/iu.test(trimmed)) {
    return null;
  }
  const parsed = numberFrom(trimmed);
  return parsed === undefined ? null : Math.max(0, Math.round(parsed));
}

/**
 * `nvidia-smi --query-gpu=name,memory.total,memory.free --format=csv`.
 *
 * The name may itself contain a comma on a multi-GPU workstation, so the last
 * two fields are read from the end rather than the third field from the start:
 * a name read short is still a name, while a memory figure read from the wrong
 * column is a deck of numbers for a card nobody has.
 */
export function parseNvidiaSmi(output: string): GpuInfo[] {
  const gpus: GpuInfo[] = [];
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const fields = line.split(',');
    if (fields.length < 3) {
      continue;
    }
    const name = fields
      .slice(0, fields.length - 2)
      .join(',')
      .trim();
    if (name.length === 0) {
      continue;
    }
    gpus.push({
      name,
      vramTotalMb: smiMb(fields[fields.length - 2]),
      vramFreeMb: smiMb(fields[fields.length - 1]),
      vendor: 'nvidia',
    });
  }
  return gpus;
}

/**
 * `rocm-smi --showmeminfo vram --json`.
 *
 * The bytes are decimal values in strings, and the free figure is computed from
 * the used one because that is the only pair the tool reports. A card whose
 * total is absent is skipped: `rocm-smi` answers about the system and about
 * every card in one object, and only the ones with a VRAM block are cards this
 * question is about.
 */
export function parseRocmSmi(output: string): GpuInfo[] {
  let document: unknown;
  try {
    document = JSON.parse(output);
  } catch {
    return [];
  }
  if (
    typeof document !== 'object' ||
    document === null ||
    Array.isArray(document)
  ) {
    return [];
  }
  const gpus: GpuInfo[] = [];
  for (const [key, value] of Object.entries(
    document as Record<string, unknown>,
  )) {
    /*
     * The tool answers about the whole system as well as about each card, and
     * the system block has no VRAM of its own. Only `cardN` is a graphics
     * device here.
     */
    if (!/^card\d+$/iu.test(key)) {
      continue;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      continue;
    }
    const card = value as Record<string, unknown>;
    const totalBytes = numberFrom(card['VRAM Total Memory (B)']);
    if (totalBytes === undefined || totalBytes <= 0) {
      continue;
    }
    const usedBytes = numberFrom(card['VRAM Total Used Memory (B)']) ?? 0;
    const freeBytes = Math.max(0, totalBytes - usedBytes);
    gpus.push({
      name:
        textFrom(card['Card series']) ??
        textFrom(card['Card model']) ??
        textFrom(card['Card SKU']) ??
        `AMD GPU (${key})`,
      vramTotalMb: bytesToMb(totalBytes),
      vramFreeMb: bytesToMb(freeBytes),
      vendor: 'amd',
    });
  }
  return gpus;
}

/** The sysfs VRAM total, in bytes, as MiB. */
export function parseSysfsVramTotal(text: string): number | undefined {
  const bytes = numberFrom(text);
  if (bytes === undefined || bytes <= 0) {
    return undefined;
  }
  return bytesToMb(bytes);
}

/**
 * `system_profiler SPDisplaysDataType`, as the GPUs it lists.
 *
 * The output is an indented outline rather than a format: a device is a line
 * ending in a colon, and its facts are lines under it. The vendor comes from
 * the chipset name as well as the `Vendor:` line, because an Apple Silicon Mac
 * reports a chipset (`Apple M3 Max`) and no dedicated memory at all — the
 * unified-memory budget is what replaces a VRAM total there.
 */
export function parseSystemProfilerDisplays(output: string): GpuInfo[] {
  const gpus: GpuInfo[] = [];
  let current: {name: string; vendor?: string} | undefined;

  const flush = (): void => {
    if (current === undefined) {
      return;
    }
    const haystack = `${current.name} ${current.vendor ?? ''}`;
    const vendor: GpuVendor = /apple/iu.test(haystack)
      ? 'apple'
      : /nvidia|geforce|quadro/iu.test(haystack)
        ? 'nvidia'
        : /amd|radeon/iu.test(haystack)
          ? 'amd'
          : /intel/iu.test(haystack)
            ? 'intel'
            : 'unknown';
    gpus.push({
      name: current.name,
      vramTotalMb: null,
      vramFreeMb: null,
      vendor,
    });
    current = undefined;
  };

  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const indent = line.length - trimmed.length;
    if (trimmed.endsWith(':') && indent >= 4) {
      flush();
      const name = trimmed.slice(0, -1).trim();
      if (name.length > 0) {
        current = {name};
      }
      continue;
    }
    if (current === undefined) {
      continue;
    }
    const chipset = /^chipset model:\s*(.+)$/iu.exec(trimmed);
    if (chipset !== null) {
      current.name = chipset[1].trim();
      continue;
    }
    const vendor = /^vendor:\s*(.+)$/iu.exec(trimmed);
    if (vendor !== null) {
      current.vendor = vendor[1].trim();
    }
  }
  flush();
  return gpus;
}

/**
 * What a model has to work with on this machine, in MiB.
 *
 * The largest discrete card's total, or 70% of unified memory on an Apple
 * Silicon Mac, or zero. A card whose total is under the headroom alone counts
 * as zero: there is no setup that could use it and still leave the desktop its
 * gigabyte, so it is not a graphics card for this purpose.
 */
export function effectiveVramFor(
  gpus: readonly GpuInfo[],
  platform: string,
  totalRamMb: number,
): number {
  if (platform === 'darwin' && gpus.some((gpu) => gpu.vendor === 'apple')) {
    return Math.max(0, Math.round(totalRamMb * APPLE_UNIFIED_MEMORY_SHARE));
  }
  let largest = 0;
  for (const gpu of gpus) {
    const total = gpu.vramTotalMb ?? 0;
    if (total > largest) {
      largest = total;
    }
  }
  return largest >= VRAM_HEADROOM_MB ? largest : 0;
}

async function readSysfsGpus(readTextFile: TextFileReader): Promise<GpuInfo[]> {
  const gpus: GpuInfo[] = [];
  for (let index = 0; index < SYSFS_CARDS; index += 1) {
    const path = `/sys/class/drm/card${String(index)}/device/mem_info_vram_total`;
    const totalMb = parseSysfsVramTotal((await readTextFile(path)) ?? '');
    if (totalMb === undefined) {
      continue;
    }
    gpus.push({
      name: `AMD GPU (card${String(index)})`,
      vramTotalMb: totalMb,
      vramFreeMb: null,
      vendor: 'amd',
    });
  }
  return gpus;
}

function cpuName(): string {
  const model = cpus()[0]?.model.trim();
  return model !== undefined && model.length > 0 ? model : 'unknown processor';
}

/**
 * One probe, as the empty answer when anything at all goes wrong.
 *
 * The default runner already answers `undefined` rather than throwing, but the
 * runner is a seam a caller or a test can replace — and "detection never
 * crashes" has to hold for the seam as well as for this build's own commands.
 */
async function ask(
  run: CommandRunner,
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  try {
    return (await run(file, args, timeoutMs)) ?? '';
  } catch {
    return '';
  }
}

/**
 * Read this machine, asking the OS the way each platform answers.
 *
 * macOS never asks `nvidia-smi` (an Apple Silicon Mac has no such tool and the
 * question is unified memory), Windows asks only NVIDIA, and Linux tries the
 * AMD tools after NVIDIA so a Radeon is not answered as "no card". Every probe
 * that fails is simply absent from the answer.
 */
export async function detectHardware(
  options: HardwareProbeOptions = {},
): Promise<HardwareProfile> {
  const run = options.run ?? defaultRun;
  const readTextFile = options.readTextFile ?? defaultReadTextFile;
  const platform = options.platform ?? hostPlatform();
  const architecture = options.arch ?? hostArch();
  const cpuModel = options.cpuModel ?? cpuName();

  let totalRamMb = options.totalRamMb ?? bytesToMb(totalmem());
  const availableRamMb = options.availableRamMb ?? bytesToMb(freemem());

  let gpus: GpuInfo[] = [];
  if (platform === 'darwin') {
    /*
     * `sysctl` is the source of truth for a Mac's memory, and it is read before
     * the display list so the 70% figure is computed from the machine rather
     * than from whatever the caller already had.
     */
    const memoryBytes = numberFrom(
      (
        await ask(run, 'sysctl', ['-n', 'hw.memsize'], SYSCTL_TIMEOUT_MS)
      ).trim(),
    );
    if (
      options.totalRamMb === undefined &&
      memoryBytes !== undefined &&
      memoryBytes > 0
    ) {
      totalRamMb = bytesToMb(memoryBytes);
    }
    gpus = parseSystemProfilerDisplays(
      await ask(
        run,
        'system_profiler',
        ['SPDisplaysDataType'],
        SYSTEM_PROFILER_TIMEOUT_MS,
      ),
    );
  } else if (platform === 'linux' || platform === 'win32') {
    gpus = parseNvidiaSmi(
      await ask(run, 'nvidia-smi', NVIDIA_ARGS, GPU_TIMEOUT_MS),
    );
    if (gpus.length === 0 && platform === 'linux') {
      gpus = parseRocmSmi(
        await ask(run, 'rocm-smi', ROCM_ARGS, GPU_TIMEOUT_MS),
      );
      if (gpus.length === 0) {
        gpus = await readSysfsGpus(readTextFile);
      }
    }
  }

  const effectiveVramMb = effectiveVramFor(gpus, platform, totalRamMb);
  return {
    platform,
    arch: architecture,
    cpuModel,
    totalRamMb: Math.max(0, Math.round(totalRamMb)),
    availableRamMb: Math.max(0, Math.round(availableRamMb)),
    gpus,
    effectiveVramMb,
    safeVramBudgetMb: Math.max(0, effectiveVramMb - VRAM_HEADROOM_MB),
  };
}

/* -------------------------------------------------------------------------- */
/* The setup catalogue                                                        */
/* -------------------------------------------------------------------------- */

/*
 * The estimates below are MiB for the whole stack, weights and KV cache
 * together, rounded up rather than down: a recommendation that just fits on
 * paper is one that stutters in practice.
 */
const MODEL_MB = {
  mini2B: 1600,
  mini1B: 900,
  vision1B: 1200,
  ocr: 900,
  moe15Bq4: 8400,
  moe15Bq6: 12_000,
  moe15Bq8: 15_500,
  vision35B: 20_000,
} as const;

const CACHE_MB = {
  /** The 2B model's KV cache at 16K, quantized. */
  small: 500,
  /** The MoE's KV cache at 8K and at 16K. */
  moeShort: 400,
  moeLong: 600,
  /** A 15B Q6/Q8 model's KV cache at 16K. */
  large: 800,
  /** The second server's own cache and the allocator's slack. */
  overhead: 300,
} as const;

const TRIO_MB =
  MODEL_MB.mini2B + CACHE_MB.small + MODEL_MB.vision1B + CACHE_MB.overhead;
const MOE_ALONE_8K_MB = MODEL_MB.moe15Bq4 + CACHE_MB.moeShort;
const MOE_VISION_8K_MB =
  MODEL_MB.moe15Bq4 + CACHE_MB.moeShort + MODEL_MB.vision1B + CACHE_MB.overhead;
const MOE_VISION_16K_MB =
  MODEL_MB.moe15Bq4 + CACHE_MB.moeLong + MODEL_MB.vision1B + CACHE_MB.overhead;
const PLUS_Q6_MB =
  MODEL_MB.moe15Bq6 + CACHE_MB.large + MODEL_MB.vision1B + CACHE_MB.overhead;
const PLUS_Q8_MB =
  MODEL_MB.moe15Bq8 + CACHE_MB.large + MODEL_MB.vision1B + CACHE_MB.overhead;
const PLUS_35B_MB =
  MODEL_MB.moe15Bq8 + CACHE_MB.large + MODEL_MB.vision35B + CACHE_MB.overhead;

/** The GGUF names the OpenBMB repositories use, so the command pastes back. */
const FILES = {
  mini2B: 'MiniCPM5-2B-Q4_K_M.gguf',
  mini1B: 'MiniCPM5-1B-Q4_K_M.gguf',
  moe15Bq4: 'MiniCPM5-15B-A2.5B-Q4_K_M.gguf',
  moe15Bq6: 'MiniCPM5-15B-A2.5B-Q6_K.gguf',
  moe15Bq8: 'MiniCPM5-15B-A2.5B-Q8_0.gguf',
  vision1B: 'MiniCPM-V-4.7-1B-Q4_K_M.gguf',
  vision1BProjector: 'MiniCPM-V-4.7-1B-mmproj-F16.gguf',
  ocr: 'MiniCPM-OCR-1.0-Q4_K_M.gguf',
  ocrProjector: 'MiniCPM-OCR-1.0-mmproj-F16.gguf',
  vision35B: 'MiniCPM-V-4.7-35B-A3B-Q4_K_M.gguf',
  vision35BProjector: 'MiniCPM-V-4.7-35B-A3B-mmproj-F16.gguf',
} as const;

/** The address the second server answers on, as the settings block stores it. */
const VISION_BASE_URL = 'http://127.0.0.1:8081/v1';
const VISION_PORT = 8081;
const PRIMARY_PORT = 8080;

/** OpenBMB's advice, shared by every tier. */
const SAMPLING: SetupSampling = {
  temperature: 1,
  topP: 0.95,
  minP: 0,
  note:
    'OpenBMB recommends temperature 1.0, top_p 0.95 and min_p 0.0 for MiniCPM ' +
    'in llama.cpp. min_p 0 turns off the probability floor that can make a ' +
    'small model fall into a repetition loop; the app sends no sampling ' +
    'values of its own, so the flags on the command are what apply.',
};

/** The tier a safe budget falls in. */
export function tierForBudget(safeVramBudgetMb: number): SetupTierId {
  if (safeVramBudgetMb < SETUP_TIER_THRESHOLDS.trio) {
    return 'cpu-compact';
  }
  if (safeVramBudgetMb < SETUP_TIER_THRESHOLDS.moe) {
    return 'vram-6-8gb-trio';
  }
  if (safeVramBudgetMb < SETUP_TIER_THRESHOLDS.plus) {
    return 'vram-12gb-moe';
  }
  return 'vram-16gb-plus';
}

interface ServerCommandOptions {
  model: string;
  mmproj?: string;
  contextTokens: number;
  /** Whether the layers go on the card. False is `-ngl 0` and no KV flags. */
  gpu: boolean;
  port: number;
  /** Whether to add OpenBMB's sampling flags. */
  sampling?: boolean;
}

/**
 * One copy-ready `llama-server` invocation, one argument group per line.
 *
 * The trailing backslashes are joined here rather than left to CSS, because the
 * string is what the copy button puts on the clipboard: a command wrapped by the
 * panel's width would paste as several commands.
 */
function serverCommand(options: ServerCommandOptions): string {
  const lines: string[] = [`  -m ${options.model}`];
  if (options.mmproj !== undefined) {
    lines.push(`  --mmproj ${options.mmproj}`);
  }
  lines.push(
    `  -c ${String(options.contextTokens)}${options.gpu ? ' -ngl 99' : ' -ngl 0'}`,
  );
  if (options.gpu) {
    lines.push('  -fa on');
    lines.push('  -ctk q8_0 -ctv q8_0');
  }
  lines.push(`  --jinja --host 127.0.0.1 --port ${String(options.port)}`);
  if (options.sampling === true) {
    lines.push('  --temp 1.0 --top-p 0.95 --min-p 0.0');
  }
  const continued = lines.map((line, index) =>
    index === lines.length - 1 ? line : `${line} \\`,
  );
  return ['llama-server \\', ...continued].join('\n');
}

function headroomFor(
  profile: HardwareProfile,
  estimatedVramMb: number,
): number {
  return profile.effectiveVramMb - estimatedVramMb;
}

/**
 * What the CPU-only tier says about the card it does not have.
 *
 * A machine with no card, a machine whose driver reports none, and a machine
 * with a card too small to hold a model and the reserve are three different
 * facts that lead to one recommendation; saying which one it is stops the
 * person wondering why their graphics card was ignored.
 */
function cpuVramNote(profile: HardwareProfile): string {
  if (profile.effectiveVramMb > 0) {
    return (
      `The ${formatGb(profile.effectiveVramMb)} of VRAM this computer reports ` +
      'is left entirely to the desktop, so nothing is spent from it.'
    );
  }
  if (profile.gpus.length > 0) {
    return (
      'The graphics this computer reports has no usable dedicated memory, so ' +
      'the model stays on the processor.'
    );
  }
  return 'There is no graphics card to reserve VRAM from.';
}

function cpuRecommendation(profile: HardwareProfile): ModelSetupRecommendation {
  const lowRam = profile.totalRamMb < 8192;
  const name = lowRam ? 'MiniCPM5-1B' : 'MiniCPM5-2B';
  const file = lowRam ? FILES.mini1B : FILES.mini2B;
  const ram = lowRam ? '0.9' : '1.6';
  const command = serverCommand({
    model: file,
    contextTokens: 8192,
    gpu: false,
    port: PRIMARY_PORT,
    sampling: true,
  });
  const primaryModel: ModelSuggestion = {
    name,
    quant: 'Q4_K_M',
    role: 'The chat model — Standard, Quick and Deep',
    command,
    notes:
      `The model runs on the processor: -ngl 0 keeps a small card out of it, ` +
      `and the 8K window keeps the KV cache small. On Linux, grant ` +
      `Read the screen tree so a bot can work a desktop app without vision ` +
      `VRAM; the card under Capabilities & computer use says what is ` +
      `installed.`,
  };
  return {
    tier: 'cpu-compact',
    title: lowRam
      ? 'CPU only — MiniCPM5-1B (Q4_K_M)'
      : 'CPU only — MiniCPM5-2B (Q4_K_M)',
    summary:
      `No usable graphics card, so the model runs on the processor and system ` +
      `memory. ${name} holds about ${ram} GB of RAM at 8K context, which keeps ` +
      `the floating companion quick to answer and leaves the rest of the ` +
      `desktop alone. ${cpuVramNote(profile)}` +
      (lowRam
        ? ' This machine reports under 8 GB of RAM, which is why the 1B model is the one recommended.'
        : ''),
    estimatedVramMb: 0,
    headroomRemainingMb: headroomFor(profile, 0),
    primaryModel,
    companionModels: [],
    sampling: SAMPLING,
  };
}

function visionCompanion(
  role: string,
  baseUrl: string = VISION_BASE_URL,
): CompanionModelSuggestion {
  return {
    name: 'MiniCPM-V 4.7 1B',
    quant: 'Q4_K_M + mmproj',
    role,
    command: serverCommand({
      model: FILES.vision1B,
      mmproj: FILES.vision1BProjector,
      contextTokens: 4096,
      gpu: true,
      port: VISION_PORT,
    }),
    routingTarget: 'capabilities.vision',
    baseUrl,
  };
}

function trioRecommendation(
  profile: HardwareProfile,
): ModelSetupRecommendation {
  const estimatedVramMb = TRIO_MB;
  const headroomRemainingMb = headroomFor(profile, estimatedVramMb);
  const companions: CompanionModelSuggestion[] = [
    visionCompanion(
      'Screen and image vision — Capabilities → Reading pictures',
    ),
    {
      /*
       * An alternative for the same port, not a third process: the app has no
       * OCR row, so pointing the pictures row at this one instead is the way to
       * use it.
       */
      name: 'MiniCPM-OCR 1.0',
      quant: 'Q4_K_M + mmproj',
      role:
        'Optional dense-text reader for terminals and scanned documents — ' +
        'point Reading pictures here instead of the 1B model when that is ' +
        'what you need',
      command: serverCommand({
        model: FILES.ocr,
        mmproj: FILES.ocrProjector,
        contextTokens: 4096,
        gpu: true,
        port: VISION_PORT,
      }),
    },
  ];
  return {
    tier: 'vram-6-8gb-trio',
    title: '6–8 GB VRAM — Compact Trio (MiniCPM5-2B + MiniCPM-V 4.7 1B)',
    summary:
      `${formatGb(profile.effectiveVramMb)} of VRAM leaves ` +
      `${formatGb(profile.safeVramBudgetMb)} after the 1 GB held back for the ` +
      `desktop. The 2B brain at 16K and the 1B vision server together hold ` +
      `about ${formatGb(estimatedVramMb)}, leaving about ` +
      `${formatGb(headroomRemainingMb)} free for the compositor and Electron. ` +
      'Only one of the two picture servers needs to run, and either fits in ' +
      'the same place.',
    estimatedVramMb,
    headroomRemainingMb,
    primaryModel: {
      name: 'MiniCPM5-2B',
      quant: 'Q4_K_M',
      role: 'The chat model — Standard and Deep',
      command: serverCommand({
        model: FILES.mini2B,
        contextTokens: 16_384,
        gpu: true,
        port: PRIMARY_PORT,
        sampling: true,
      }),
      notes:
        'A picture you attach goes to the vision server on :8081. A screenshot ' +
        'a turn takes with Look at the screen goes to this chat model, so on ' +
        'Linux grant Read the screen tree for GUI control; this model has no ' +
        'projector of its own.',
    },
    companionModels: companions,
    sampling: SAMPLING,
  };
}

function moeRecommendation(profile: HardwareProfile): ModelSetupRecommendation {
  const ramTight = profile.totalRamMb < 24_576;
  let estimatedVramMb: number;
  let withVision: boolean;
  let contextTokens: number;
  if (profile.safeVramBudgetMb >= MOE_VISION_16K_MB && !ramTight) {
    estimatedVramMb = MOE_VISION_16K_MB;
    withVision = true;
    contextTokens = 16_384;
  } else if (profile.safeVramBudgetMb >= MOE_VISION_8K_MB) {
    estimatedVramMb = MOE_VISION_8K_MB;
    withVision = true;
    contextTokens = 8192;
  } else {
    estimatedVramMb = MOE_ALONE_8K_MB;
    withVision = false;
    contextTokens = 8192;
  }
  const headroomRemainingMb = headroomFor(profile, estimatedVramMb);
  const contextLabel = contextTokens === 16_384 ? '16K' : '8K';
  const summaryParts = [
    `${formatGb(profile.effectiveVramMb)} of VRAM leaves ` +
      `${formatGb(profile.safeVramBudgetMb)} after the 1 GB held back for the ` +
      `desktop.`,
    'The 15B MoE keeps about 8.2 GB of weights in memory but runs only 2.5B ' +
      'parameters per token, so a 12 GB card answers quickly.',
    `At ${contextLabel} context the setup holds about ` +
      `${formatGb(estimatedVramMb)}, leaving about ` +
      `${formatGb(headroomRemainingMb)} free.`,
  ];
  if (!withVision) {
    summaryParts.push(
      'There is not enough room for a second vision server on this card: a ' +
        'picture attached to a chat reaches this text-only model, so use Read ' +
        'the screen tree on Linux for screen work, or the Compact Trio if ' +
        'pictures matter more than the larger brain.',
    );
  } else if (ramTight) {
    summaryParts.push(
      'This machine has under 24 GB of RAM, so the window is 8K — the system ' +
        'half of the memory budget, not the card.',
    );
  }
  const companions: CompanionModelSuggestion[] = withVision
    ? [
        visionCompanion(
          'Screen and image vision — Capabilities → Reading pictures; Quick ' +
            'when routing is on',
        ),
      ]
    : [];
  return {
    tier: 'vram-12gb-moe',
    title: withVision
      ? '12 GB VRAM — MiniCPM5-15B-A2.5B MoE + Vision routing'
      : '12 GB VRAM — MiniCPM5-15B-A2.5B MoE',
    summary: summaryParts.join(' '),
    estimatedVramMb,
    headroomRemainingMb,
    primaryModel: {
      name: 'MiniCPM5-15B-A2.5B',
      quant: 'Q4_K_M',
      role: 'The chat model — Standard and Deep',
      command: serverCommand({
        model: FILES.moe15Bq4,
        contextTokens,
        gpu: true,
        port: PRIMARY_PORT,
        sampling: true,
      }),
      notes:
        'Only 2.5B of the 15B parameters are active per token, which is what ' +
        'makes a 12 GB card comfortable. A screenshot a turn takes with Look ' +
        'at the screen still goes to this chat model; on Linux, Read the ' +
        'screen tree needs no vision VRAM.' +
        (withVision
          ? ' A picture you attach goes to the vision server on :8081.'
          : ''),
    },
    companionModels: companions,
    sampling: SAMPLING,
  };
}

function plusRecommendation(
  profile: HardwareProfile,
): ModelSetupRecommendation {
  let estimatedVramMb: number;
  let primary: ModelSuggestion;
  let companion: CompanionModelSuggestion;
  if (profile.safeVramBudgetMb >= PLUS_35B_MB) {
    estimatedVramMb = PLUS_35B_MB;
    primary = {
      name: 'MiniCPM5-15B-A2.5B',
      quant: 'Q8_0',
      role: 'The chat model — Standard and Deep',
      command: serverCommand({
        model: FILES.moe15Bq8,
        contextTokens: 16_384,
        gpu: true,
        port: PRIMARY_PORT,
        sampling: true,
      }),
      notes:
        'Q8_0 is as close to the unquantized model as a GGUF gets. MiniCPM-o ' +
        '4.5 is the alternative if you want one server that also handles audio; ' +
        'this build has no audio row, so it is a swap for the same port.',
    };
    companion = {
      name: 'MiniCPM-V 4.7 35B-A3B',
      quant: 'Q4_K_M + mmproj',
      role: 'High-precision pictures — Capabilities → Reading pictures',
      command: serverCommand({
        model: FILES.vision35B,
        mmproj: FILES.vision35BProjector,
        contextTokens: 8192,
        gpu: true,
        port: VISION_PORT,
      }),
      routingTarget: 'capabilities.vision',
      baseUrl: VISION_BASE_URL,
    };
  } else if (profile.safeVramBudgetMb >= PLUS_Q8_MB) {
    estimatedVramMb = PLUS_Q8_MB;
    primary = {
      name: 'MiniCPM5-15B-A2.5B',
      quant: 'Q8_0',
      role: 'The chat model — Standard and Deep',
      command: serverCommand({
        model: FILES.moe15Bq8,
        contextTokens: 16_384,
        gpu: true,
        port: PRIMARY_PORT,
        sampling: true,
      }),
      notes:
        'The larger card buys the higher-precision quantization rather than a ' +
        'larger model: Q8_0 keeps what the 15B MoE knows while the active 2.5B ' +
        'keeps generation quick.',
    };
    companion = visionCompanion(
      'Screen and image vision — Capabilities → Reading pictures',
    );
  } else {
    estimatedVramMb = PLUS_Q6_MB;
    primary = {
      name: 'MiniCPM5-15B-A2.5B',
      quant: 'Q6_K',
      role: 'The chat model — Standard and Deep',
      command: serverCommand({
        model: FILES.moe15Bq6,
        contextTokens: 16_384,
        gpu: true,
        port: PRIMARY_PORT,
        sampling: true,
      }),
      notes:
        'Q6_K is the step between Q4_K_M and Q8_0 that a 16 GB card can hold: ' +
        'noticeably less loss than 4-bit without the 8-bit model’s size.',
    };
    companion = visionCompanion(
      'Screen and image vision — Capabilities → Reading pictures',
    );
  }
  const headroomRemainingMb = headroomFor(profile, estimatedVramMb);
  return {
    tier: 'vram-16gb-plus',
    title: `16 GB+ VRAM — MiniCPM5-15B-A2.5B (${primary.quant}) + ${companion.name}`,
    summary:
      `${formatGb(profile.effectiveVramMb)} of VRAM leaves ` +
      `${formatGb(profile.safeVramBudgetMb)} after the 1 GB held back for the ` +
      `desktop. The 15B MoE at ${primary.quant} and the ${companion.name} ` +
      `picture server hold about ${formatGb(estimatedVramMb)}, leaving about ` +
      `${formatGb(headroomRemainingMb)} free. A picture a chat attaches goes ` +
      'to the picture server; a screenshot a turn takes stays with the chat ' +
      'model.',
    estimatedVramMb,
    headroomRemainingMb,
    primaryModel: primary,
    companionModels: [companion],
    sampling: SAMPLING,
  };
}

/**
 * One tier's recommendation for this machine.
 *
 * The same function answers the detected tier and a preview of another one, so
 * the card cannot describe a setup with words the machine's own answer would
 * not use. A tier that does not fit still answers — with a headroom below the
 * reserve, or below zero for a preview — because that is how the card can say
 * so.
 */
export function recommendationForTier(
  profile: HardwareProfile,
  tier: SetupTierId,
): ModelSetupRecommendation {
  switch (tier) {
    case 'cpu-compact':
      return cpuRecommendation(profile);
    case 'vram-6-8gb-trio':
      return trioRecommendation(profile);
    case 'vram-12gb-moe':
      return moeRecommendation(profile);
    case 'vram-16gb-plus':
      return plusRecommendation(profile);
  }
}

/** The recommendation detection chose for this machine. */
export function recommendSetup(
  profile: HardwareProfile,
): ModelSetupRecommendation {
  return recommendationForTier(
    profile,
    tierForBudget(profile.safeVramBudgetMb),
  );
}

/** All four tiers, in `SETUP_TIER_IDS` order, for the card's switcher. */
export function setupRecommendations(
  profile: HardwareProfile,
): ModelSetupRecommendation[] {
  return [
    recommendationForTier(profile, 'cpu-compact'),
    recommendationForTier(profile, 'vram-6-8gb-trio'),
    recommendationForTier(profile, 'vram-12gb-moe'),
    recommendationForTier(profile, 'vram-16gb-plus'),
  ];
}

/**
 * What `hardware.detect` answers: the machine, its setup, and the four to compare.
 *
 * Detection is safe by construction — each probe catches its own failure — so
 * this async wrapper never rejects for a machine that has no tools; only a
 * programming error would, and the caller's own catch is still the one that
 * turns that into a sentence.
 */
export async function hardwareReport(
  options: HardwareProbeOptions = {},
): Promise<HardwareAdvisorReport> {
  const profile = await detectHardware(options);
  return {
    profile,
    recommendation: recommendSetup(profile),
    tiers: setupRecommendations(profile),
  };
}
