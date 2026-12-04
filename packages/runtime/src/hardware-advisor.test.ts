/**
 * The advisor's arithmetic, on fixtures rather than on a graphics card.
 *
 * Everything here is provable without a GPU because the OS is a seam: a fake
 * runner answers the same CSV, JSON and outline the real tools do, and the
 * profile, the tier and the commands are checked from that. The case that
 * matters most is the one nobody sees when it breaks — a recommendation whose
 * estimate is above the card's budget is a model server that fills the card and
 * stutters the window — so the table below asserts the subtraction across every
 * card size a person is likely to have.
 */
import {describe, expect, it} from 'vitest';

import type {GpuInfo, HardwareProfile} from '@marimo/protocol';
import {formatVramGb, VRAM_HEADROOM_MB} from '@marimo/protocol';

import {
  detectHardware,
  effectiveVramFor,
  hardwareReport,
  parseNvidiaSmi,
  parseRocmSmi,
  parseSysfsVramTotal,
  parseSystemProfilerDisplays,
  recommendationForTier,
  recommendSetup,
  SETUP_TIER_THRESHOLDS,
  setupRecommendations,
  tierForBudget,
} from './hardware-advisor.js';
import type {CommandRunner} from './hardware-advisor.js';

const NVIDIA = [
  'nvidia-smi',
  '--query-gpu=name,memory.total,memory.free',
  '--format=csv,noheader,nounits',
].join(' ');
const ROCM = 'rocm-smi --showmeminfo vram --json';
const SYSCTL = 'sysctl -n hw.memsize';
const PROFILER = 'system_profiler SPDisplaysDataType';

/** Answers keyed by the command line, so a probe that was not set is absent. */
function runnerFor(
  answers: Readonly<Record<string, string>>,
  calls: string[] = [],
): CommandRunner {
  return async (file, args) => {
    const key = [file, ...args].join(' ');
    calls.push(key);
    return answers[key];
  };
}

/** No tool answered, and no sysfs file exists. */
const emptyProbes = {
  run: runnerFor({}),
  readTextFile: async () => undefined,
};

/** A profile built the way detection would build it, for the table. */
function profileFor(vramTotalMb: number, totalRamMb: number): HardwareProfile {
  const gpus: GpuInfo[] =
    vramTotalMb > 0
      ? [
          {
            name: 'Test GPU',
            vramTotalMb,
            vramFreeMb: vramTotalMb,
            vendor: 'nvidia',
          },
        ]
      : [];
  const effectiveVramMb = vramTotalMb >= VRAM_HEADROOM_MB ? vramTotalMb : 0;
  return {
    platform: 'linux',
    arch: 'x64',
    cpuModel: 'Test CPU',
    totalRamMb,
    availableRamMb: Math.round(totalRamMb / 2),
    gpus,
    effectiveVramMb,
    safeVramBudgetMb: Math.max(0, effectiveVramMb - VRAM_HEADROOM_MB),
  };
}

describe('parseNvidiaSmi', () => {
  it('reads the CSV nvidia-smi writes', () => {
    expect(parseNvidiaSmi('NVIDIA GeForce RTX 3060, 12288, 11000\n')).toEqual([
      {
        name: 'NVIDIA GeForce RTX 3060',
        vramTotalMb: 12_288,
        vramFreeMb: 11_000,
        vendor: 'nvidia',
      },
    ]);
  });

  it('keeps a comma inside the card’s name', () => {
    expect(
      parseNvidiaSmi('NVIDIA RTX A6000, Workstation Edition, 49152, 40000'),
    ).toEqual([
      {
        name: 'NVIDIA RTX A6000, Workstation Edition',
        vramTotalMb: 49_152,
        vramFreeMb: 40_000,
        vendor: 'nvidia',
      },
    ]);
  });

  it('reads a card that reports no figure as absent, not zero', () => {
    expect(parseNvidiaSmi('NVIDIA GeForce RTX 3050, [N/A], [N/A]')).toEqual([
      {
        name: 'NVIDIA GeForce RTX 3050',
        vramTotalMb: null,
        vramFreeMb: null,
        vendor: 'nvidia',
      },
    ]);
  });

  it('ignores lines that are not the CSV', () => {
    expect(parseNvidiaSmi('')).toEqual([]);
    expect(parseNvidiaSmi('No devices were found')).toEqual([]);
    expect(parseNvidiaSmi('one,two')).toEqual([]);
  });
});

describe('parseRocmSmi', () => {
  it('turns the byte counts into MiB and computes the free figure', () => {
    // 16 GiB total, 2 GiB used on a Radeon.
    const output = JSON.stringify({
      card0: {
        'Card series': 'Radeon RX 7800 XT',
        'VRAM Total Memory (B)': '17179869184',
        'VRAM Total Used Memory (B)': '2147483648',
      },
    });
    expect(parseRocmSmi(output)).toEqual([
      {
        name: 'Radeon RX 7800 XT',
        vramTotalMb: 16_384,
        vramFreeMb: 14_336,
        vendor: 'amd',
      },
    ]);
  });

  it('ignores the system block and anything that is not JSON', () => {
    expect(
      parseRocmSmi(
        JSON.stringify({system: {'VRAM Total Memory (B)': '17179869184'}}),
      ),
    ).toEqual([]);
    expect(parseRocmSmi('not json at all')).toEqual([]);
    expect(parseRocmSmi('[]')).toEqual([]);
  });

  it('names a card the tool described without a series', () => {
    expect(
      parseRocmSmi(
        JSON.stringify({
          card1: {'VRAM Total Memory (B)': '8589934592'},
        }),
      ),
    ).toEqual([
      {
        name: 'AMD GPU (card1)',
        vramTotalMb: 8192,
        vramFreeMb: 8192,
        vendor: 'amd',
      },
    ]);
  });
});

describe('parseSysfsVramTotal', () => {
  it('reads bytes as MiB and ignores an empty or zero file', () => {
    expect(parseSysfsVramTotal('17179869184\n')).toBe(16_384);
    expect(parseSysfsVramTotal('')).toBeUndefined();
    expect(parseSysfsVramTotal('0')).toBeUndefined();
    expect(parseSysfsVramTotal('not a number')).toBeUndefined();
  });
});

describe('parseSystemProfilerDisplays', () => {
  const apple = [
    'Graphics/Displays:',
    '',
    '    Apple M3 Max:',
    '',
    '      Chipset Model: Apple M3 Max',
    '      Type: GPU',
    '      Bus: Built-In',
    '      Total Number of Cores: 40',
    '      Vendor: Apple (0x106b)',
    '      Metal Support: Metal 3',
  ].join('\n');

  const intel = [
    'Graphics/Displays:',
    '',
    '    Intel Iris Plus Graphics:',
    '',
    '      Chipset Model: Intel Iris Plus Graphics',
    '      Type: GPU',
    '      Bus: Built-In',
    '      Vendor: Intel (0x8086)',
  ].join('\n');

  it('reads an Apple Silicon chip as unified memory, with no VRAM figure', () => {
    expect(parseSystemProfilerDisplays(apple)).toEqual([
      {
        name: 'Apple M3 Max',
        vramTotalMb: null,
        vramFreeMb: null,
        vendor: 'apple',
      },
    ]);
  });

  it('recognises an Intel integrated GPU as one, with no memory of its own', () => {
    expect(parseSystemProfilerDisplays(intel)).toEqual([
      {
        name: 'Intel Iris Plus Graphics',
        vramTotalMb: null,
        vramFreeMb: null,
        vendor: 'intel',
      },
    ]);
  });

  it('reads two displays as two devices, and nothing as nothing', () => {
    const both = `${apple}\n${intel}`;
    expect(parseSystemProfilerDisplays(both)).toHaveLength(2);
    expect(parseSystemProfilerDisplays('')).toEqual([]);
  });
});

describe('effectiveVramFor', () => {
  const gpu = (
    vramTotalMb: number | null,
    vendor: GpuInfo['vendor'] = 'nvidia',
  ): GpuInfo => ({
    name: 'Test GPU',
    vramTotalMb,
    vramFreeMb: vramTotalMb,
    vendor,
  });

  it('takes the largest discrete card', () => {
    expect(effectiveVramFor([gpu(6144), gpu(12288)], 'linux', 16_384)).toBe(
      12_288,
    );
  });

  it('takes 70% of unified memory on an Apple Silicon Mac', () => {
    expect(effectiveVramFor([gpu(null, 'apple')], 'darwin', 65_536)).toBe(
      45_875,
    );
  });

  it('counts a card smaller than the headroom as no card', () => {
    expect(effectiveVramFor([gpu(512)], 'linux', 16_384)).toBe(0);
    expect(effectiveVramFor([gpu(null, 'intel')], 'linux', 16_384)).toBe(0);
    expect(effectiveVramFor([], 'linux', 16_384)).toBe(0);
  });
});

describe('detectHardware', () => {
  it('reads a 6 GB card and holds the gigabyte back', async () => {
    const calls: string[] = [];
    const profile = await detectHardware({
      platform: 'linux',
      arch: 'x64',
      cpuModel: 'Test CPU',
      totalRamMb: 16_384,
      availableRamMb: 9_000,
      ...emptyProbes,
      run: runnerFor({[NVIDIA]: 'NVIDIA GeForce RTX 4050, 6144, 5000'}, calls),
    });
    expect(calls[0]).toBe(NVIDIA);
    expect(profile.gpus).toEqual([
      {
        name: 'NVIDIA GeForce RTX 4050',
        vramTotalMb: 6144,
        vramFreeMb: 5000,
        vendor: 'nvidia',
      },
    ]);
    expect(profile.effectiveVramMb).toBe(6144);
    expect(profile.safeVramBudgetMb).toBe(6144 - VRAM_HEADROOM_MB);
    expect(recommendSetup(profile).tier).toBe('vram-6-8gb-trio');
  });

  it('answers CPU-only when every tool is missing', async () => {
    const profile = await detectHardware({
      platform: 'linux',
      arch: 'x64',
      cpuModel: 'Test CPU',
      totalRamMb: 16_384,
      availableRamMb: 8_000,
      ...emptyProbes,
    });
    expect(profile.gpus).toEqual([]);
    expect(profile.effectiveVramMb).toBe(0);
    expect(profile.safeVramBudgetMb).toBe(0);
    const recommendation = recommendSetup(profile);
    expect(recommendation.tier).toBe('cpu-compact');
    expect(recommendation.estimatedVramMb).toBe(0);
    expect(recommendation.headroomRemainingMb).toBe(0);
    expect(recommendation.primaryModel.command).toContain('-ngl 0');
    expect(recommendation.companionModels).toEqual([]);
  });

  it('does not crash when a probe throws instead of answering', async () => {
    const profile = await detectHardware({
      platform: 'linux',
      arch: 'x64',
      cpuModel: 'Test CPU',
      totalRamMb: 16_384,
      availableRamMb: 8_000,
      readTextFile: async () => undefined,
      run: async () => {
        throw new Error('the driver is not installed');
      },
    });
    expect(profile.effectiveVramMb).toBe(0);
  });

  it('falls through to rocm-smi when nvidia-smi does not answer', async () => {
    const profile = await detectHardware({
      platform: 'linux',
      arch: 'x64',
      cpuModel: 'Test CPU',
      totalRamMb: 32_768,
      availableRamMb: 20_000,
      readTextFile: async () => undefined,
      run: runnerFor({
        [ROCM]: JSON.stringify({
          card0: {
            'Card series': 'Radeon RX 7800 XT',
            'VRAM Total Memory (B)': '17179869184',
            'VRAM Total Used Memory (B)': '2147483648',
          },
        }),
      }),
    });
    expect(profile.gpus).toHaveLength(1);
    expect(profile.gpus[0]?.vendor).toBe('amd');
    expect(profile.effectiveVramMb).toBe(16_384);
  });

  it('falls through to the sysfs file when neither AMD tool answers', async () => {
    const profile = await detectHardware({
      platform: 'linux',
      arch: 'x64',
      cpuModel: 'Test CPU',
      totalRamMb: 32_768,
      availableRamMb: 20_000,
      run: runnerFor({}),
      readTextFile: async (path) =>
        path === '/sys/class/drm/card0/device/mem_info_vram_total'
          ? '17179869184'
          : undefined,
    });
    expect(profile.gpus).toEqual([
      {
        name: 'AMD GPU (card0)',
        vramTotalMb: 16_384,
        vramFreeMb: null,
        vendor: 'amd',
      },
    ]);
  });

  it('reads a Mac’s unified memory and adds 70% of it to the budget', async () => {
    const profiler = [
      'Graphics/Displays:',
      '',
      '    Apple M3 Max:',
      '',
      '      Chipset Model: Apple M3 Max',
      '      Vendor: Apple (0x106b)',
    ].join('\n');
    const profile = await detectHardware({
      platform: 'darwin',
      arch: 'arm64',
      cpuModel: 'Apple M3 Max',
      availableRamMb: 40_000,
      run: runnerFor({
        [SYSCTL]: '68719476736',
        [PROFILER]: profiler,
      }),
      readTextFile: async () => undefined,
    });
    expect(profile.totalRamMb).toBe(65_536);
    expect(profile.gpus[0]?.vendor).toBe('apple');
    expect(profile.effectiveVramMb).toBe(45_875);
    expect(profile.safeVramBudgetMb).toBe(45_875 - VRAM_HEADROOM_MB);
  });

  it('keeps an injected RAM figure over the one sysctl reports', async () => {
    const profile = await detectHardware({
      platform: 'darwin',
      arch: 'arm64',
      cpuModel: 'Apple M2',
      totalRamMb: 16_384,
      availableRamMb: 8_000,
      run: runnerFor({
        [SYSCTL]: '68719476736',
        [PROFILER]:
          'Graphics/Displays:\n\n    Apple M2:\n\n      Chipset Model: Apple M2',
      }),
      readTextFile: async () => undefined,
    });
    expect(profile.totalRamMb).toBe(16_384);
    expect(profile.effectiveVramMb).toBe(Math.round(16_384 * 0.7));
  });
});

describe('tierForBudget', () => {
  it('maps the safe budget, never the raw total', () => {
    expect(tierForBudget(0)).toBe('cpu-compact');
    expect(tierForBudget(SETUP_TIER_THRESHOLDS.trio - 1)).toBe('cpu-compact');
    expect(tierForBudget(SETUP_TIER_THRESHOLDS.trio)).toBe('vram-6-8gb-trio');
    expect(tierForBudget(SETUP_TIER_THRESHOLDS.moe - 1)).toBe(
      'vram-6-8gb-trio',
    );
    expect(tierForBudget(SETUP_TIER_THRESHOLDS.moe)).toBe('vram-12gb-moe');
    expect(tierForBudget(SETUP_TIER_THRESHOLDS.plus - 1)).toBe('vram-12gb-moe');
    expect(tierForBudget(SETUP_TIER_THRESHOLDS.plus)).toBe('vram-16gb-plus');
  });
});

describe('the 1 GB headroom invariant', () => {
  const cards = [
    0, 512, 1024, 2048, 4096, 6144, 8192, 10_240, 11_264, 12_288, 16_384,
    24_576, 49_152,
  ];
  const rams = [4_096, 8_192, 16_384, 65_536];

  it('never estimates above the budget, on any card and any RAM', () => {
    for (const card of cards) {
      for (const ram of rams) {
        const profile = profileFor(card, ram);
        const recommendation = recommendSetup(profile);
        expect(
          recommendation.estimatedVramMb,
          `card ${String(card)} MB / RAM ${String(ram)} MB`,
        ).toBeLessThanOrEqual(profile.safeVramBudgetMb);
        expect(recommendation.headroomRemainingMb).toBe(
          profile.effectiveVramMb - recommendation.estimatedVramMb,
        );
        if (profile.effectiveVramMb > 0) {
          expect(recommendation.headroomRemainingMb).toBeGreaterThanOrEqual(
            VRAM_HEADROOM_MB,
          );
        }
      }
    }
  });

  it('previews the four setups, and says when one does not fit', () => {
    const small = profileFor(6144, 16_384);
    const tiers = setupRecommendations(small);
    expect(tiers.map((entry) => entry.tier)).toEqual([
      'cpu-compact',
      'vram-6-8gb-trio',
      'vram-12gb-moe',
      'vram-16gb-plus',
    ]);
    const plus = tiers[3];
    expect(plus?.estimatedVramMb).toBeGreaterThan(small.safeVramBudgetMb);
    expect(plus?.headroomRemainingMb).toBeLessThan(VRAM_HEADROOM_MB);
  });
});

describe('the recommended commands', () => {
  it('hold the 12 GB card under the budget with the two-server split', () => {
    const profile = profileFor(12_288, 65_536);
    const recommendation = recommendSetup(profile);
    expect(recommendation.tier).toBe('vram-12gb-moe');
    expect(recommendation.title).toContain('MiniCPM5-15B-A2.5B');
    expect(recommendation.estimatedVramMb).toBeLessThanOrEqual(
      profile.safeVramBudgetMb,
    );
    expect(recommendation.headroomRemainingMb).toBeGreaterThanOrEqual(
      VRAM_HEADROOM_MB,
    );
    const command = recommendation.primaryModel.command;
    expect(command.startsWith('llama-server \\')).toBe(true);
    expect(command).toContain('-m MiniCPM5-15B-A2.5B-Q4_K_M.gguf');
    expect(command).toContain('-c 16384');
    expect(command).toContain('-fa on');
    expect(command).toContain('-ngl 99');
    expect(command).toContain('-ctk q8_0 -ctv q8_0');
    expect(command).toContain('--jinja --host 127.0.0.1 --port 8080');
    expect(command).toContain('--min-p 0.0');
    expect(recommendation.companionModels).toHaveLength(1);
    const vision = recommendation.companionModels[0];
    expect(vision?.name).toBe('MiniCPM-V 4.7 1B');
    expect(vision?.routingTarget).toBe('capabilities.vision');
    expect(vision?.baseUrl).toBe('http://127.0.0.1:8081/v1');
    expect(vision?.command).toContain('--port 8081');
    expect(vision?.command).toContain('--mmproj');
    expect(vision?.command).toContain('-ctk q8_0 -ctv q8_0');
  });

  it('keeps every command one paste-able invocation', () => {
    const profile = profileFor(12_288, 65_536);
    for (const recommendation of setupRecommendations(profile)) {
      const commands = [
        recommendation.primaryModel.command,
        ...recommendation.companionModels.flatMap((entry) =>
          entry.command === undefined ? [] : [entry.command],
        ),
      ];
      for (const command of commands) {
        const lines = command.split('\n');
        expect(lines[0]).toBe('llama-server \\');
        for (const line of lines.slice(0, -1)) {
          expect(line.endsWith('\\')).toBe(true);
        }
        expect(lines[lines.length - 1]?.endsWith('\\')).toBe(false);
      }
    }
  });

  it('shrinks the MoE window on a machine with less than 24 GB of RAM', () => {
    const tight = recommendSetup(profileFor(12_288, 16_384));
    expect(tight.primaryModel.command).toContain('-c 8192');
    expect(tight.summary).toContain('under 24 GB');
    const room = recommendSetup(profileFor(12_288, 65_536));
    expect(room.primaryModel.command).toContain('-c 16384');
  });

  it('leaves the second server out when the card cannot hold it', () => {
    const recommendation = recommendSetup(profileFor(11_264, 65_536));
    expect(recommendation.tier).toBe('vram-12gb-moe');
    expect(recommendation.companionModels).toEqual([]);
    expect(recommendation.summary).toContain('not enough room');
    expect(recommendation.estimatedVramMb).toBeLessThanOrEqual(
      profileFor(11_264, 65_536).safeVramBudgetMb,
    );
  });

  it('picks the 1B model when the CPU-only machine has under 8 GB of RAM', () => {
    const recommendation = recommendSetup(profileFor(0, 4_096));
    expect(recommendation.primaryModel.name).toBe('MiniCPM5-1B');
    expect(recommendation.primaryModel.command).toContain(
      'MiniCPM5-1B-Q4_K_M.gguf',
    );
    expect(recommendation.title).toContain('MiniCPM5-1B');
    expect(recommendation.summary).toContain('under 8 GB');
  });

  it('uses the 35B vision model only when the card can hold both', () => {
    const large = recommendSetup(profileFor(49_152, 65_536));
    expect(large.companionModels[0]?.name).toBe('MiniCPM-V 4.7 35B-A3B');
    expect(large.estimatedVramMb).toBeLessThanOrEqual(49_152 - 1024);

    const standard = recommendSetup(profileFor(24_576, 65_536));
    expect(standard.primaryModel.quant).toBe('Q8_0');
    expect(standard.companionModels[0]?.name).toBe('MiniCPM-V 4.7 1B');

    const sixteen = recommendSetup(profileFor(16_384, 65_536));
    expect(sixteen.primaryModel.quant).toBe('Q6_K');
    expect(sixteen.estimatedVramMb).toBeLessThanOrEqual(16_384 - 1024);
  });

  it('names OpenBMB’s sampling advice in the metadata', () => {
    const recommendation = recommendSetup(profileFor(12_288, 65_536));
    expect(recommendation.sampling).toMatchObject({
      temperature: 1,
      topP: 0.95,
      minP: 0,
    });
    expect(recommendation.sampling.note).toContain('min_p 0');
    expect(recommendation.sampling.note).toContain('repetition');
    expect(recommendation.sampling.note).toContain('sends no sampling');
  });

  it('describes a tier that does not fit without pretending it does', () => {
    const profile = profileFor(6144, 16_384);
    const noCard = recommendationForTier(profile, 'vram-16gb-plus');
    expect(noCard.tier).toBe('vram-16gb-plus');
    expect(noCard.headroomRemainingMb).toBeLessThan(0);
    expect(noCard.summary).toContain('leaves');
  });
});

describe('formatVramGb', () => {
  it('rounds to the unit a person reads', () => {
    expect(formatVramGb(12_288)).toBe('12 GB');
    expect(formatVramGb(3600)).toBe('3.5 GB');
    expect(formatVramGb(45_875)).toBe('44.8 GB');
    expect(formatVramGb(0)).toBe('0 GB');
  });
});

describe('hardwareReport', () => {
  it('answers the machine, its setup, and all four tiers', async () => {
    const report = await hardwareReport({
      platform: 'linux',
      arch: 'x64',
      cpuModel: 'Test CPU',
      totalRamMb: 65_536,
      availableRamMb: 40_000,
      ...emptyProbes,
      run: runnerFor({[NVIDIA]: 'NVIDIA GeForce RTX 3060, 12288, 11000'}),
    });
    expect(report.profile.effectiveVramMb).toBe(12_288);
    expect(report.recommendation.tier).toBe('vram-12gb-moe');
    expect(report.tiers).toHaveLength(4);
    const same = report.tiers.find(
      (entry) => entry.tier === report.recommendation.tier,
    );
    expect(same).toEqual(report.recommendation);
    expect(report.recommendation.headroomRemainingMb).toBeGreaterThanOrEqual(
      VRAM_HEADROOM_MB,
    );
  });
});
