/**
 * The advisor's copy, and the one write it makes.
 *
 * The write is the part worth a test of its own: it repoints an address that
 * may already be somebody's provider, a routing tier or the picture maker, and
 * the failure is not an error message — it is a conversation sent somewhere the
 * person did not choose. So every refusal is checked here, and so is the
 * absence of `active` from the patch: a button about pictures must not move the
 * model that answers turns.
 */
import {describe, expect, it} from 'vitest';

import {defaultStoredSettings} from '@marimo/runtime';
import {recommendationForTier, recommendSetup} from '@marimo/runtime';
import type {
  CompanionModelSuggestion,
  HardwareProfile,
  ModelServerStatus,
  PublicSettings,
  StoredSettings,
} from '@marimo/protocol';

import {settingsForWindow} from '../src/main/public-settings.js';
import {
  describeBudget,
  describeFit,
  describeHardware,
  secondPortApplied,
  secondPortPatch,
} from '../src/renderer/hardware-copy.js';

function liveStatus(): ModelServerStatus {
  return {
    state: 'ready',
    provider: 'local',
    url: 'http://127.0.0.1:8080/v1',
    model: 'm',
    models: ['m'],
    contextTokens: 32_768,
    contextSource: 'server',
    tools: true,
    leftOver: [],
  };
}

/** A real settings payload, with the test's own changes woven in. */
function settingsWith(
  change: (settings: StoredSettings) => void = () => undefined,
): PublicSettings {
  const settings = defaultStoredSettings();
  change(settings);
  return settingsForWindow({
    settings,
    encryptionAvailable: true,
    modelKey: {state: 'absent'},
    modelServer: liveStatus(),
    profiles: [],
    activeProfileId: 'p1',
  });
}

function profileWith(
  overrides: Partial<HardwareProfile> = {},
): HardwareProfile {
  return {
    platform: 'linux',
    arch: 'x64',
    cpuModel: 'Test CPU',
    totalRamMb: 65_536,
    availableRamMb: 40_000,
    gpus: [],
    effectiveVramMb: 0,
    safeVramBudgetMb: 0,
    ...overrides,
  };
}

const companion: CompanionModelSuggestion = {
  name: 'MiniCPM-V 4.7 1B',
  quant: 'Q4_K_M + mmproj',
  role: 'Screen and image vision — Capabilities → Reading pictures',
  command: 'llama-server --port 8081',
  routingTarget: 'capabilities.vision',
  baseUrl: 'http://127.0.0.1:8081/v1',
};

describe('describeHardware', () => {
  it('names a discrete card, its VRAM and the system RAM', () => {
    const profile = profileWith({
      gpus: [
        {
          name: 'NVIDIA GeForce RTX 3060',
          vramTotalMb: 12_288,
          vramFreeMb: 11_000,
          vendor: 'nvidia',
        },
      ],
      effectiveVramMb: 12_288,
      safeVramBudgetMb: 11_264,
    });
    expect(describeHardware(profile)).toBe(
      'NVIDIA GeForce RTX 3060 · 12 GB VRAM · 64 GB system RAM',
    );
  });

  it('describes a Mac by its unified memory rather than twice', () => {
    const profile = profileWith({
      platform: 'darwin',
      arch: 'arm64',
      gpus: [
        {
          name: 'Apple M3 Max',
          vramTotalMb: null,
          vramFreeMb: null,
          vendor: 'apple',
        },
      ],
      effectiveVramMb: 45_875,
      safeVramBudgetMb: 44_851,
    });
    expect(describeHardware(profile)).toBe(
      'Apple M3 Max · 64 GB unified memory · about 44.8 GB for models',
    );
  });

  it('says a machine has no usable card, and which one it ignored', () => {
    expect(describeHardware(profileWith())).toBe(
      'No usable graphics card · 64 GB system RAM',
    );
    expect(
      describeHardware(
        profileWith({
          gpus: [
            {
              name: 'Intel Iris Plus Graphics',
              vramTotalMb: null,
              vramFreeMb: null,
              vendor: 'intel',
            },
          ],
        }),
      ),
    ).toBe(
      'Intel Iris Plus Graphics · no usable dedicated VRAM · 64 GB system RAM',
    );
  });
});

describe('describeBudget', () => {
  it('spells out the 1 GB that is held back', () => {
    expect(
      describeBudget(
        profileWith({effectiveVramMb: 12_288, safeVramBudgetMb: 11_264}),
      ),
    ).toBe('12 GB − 1 GB held back for the desktop = 11 GB safe VRAM budget');
  });

  it('says there is no budget on a CPU-only machine', () => {
    expect(describeBudget(profileWith())).toContain('No VRAM budget');
  });
});

describe('describeFit', () => {
  it('confirms a setup the machine can hold, with the headroom left', () => {
    const profile = profileWith({
      gpus: [
        {
          name: 'NVIDIA GeForce RTX 3060',
          vramTotalMb: 12_288,
          vramFreeMb: 11_000,
          vendor: 'nvidia',
        },
      ],
      effectiveVramMb: 12_288,
      safeVramBudgetMb: 11_264,
    });
    const text = describeFit(recommendSetup(profile), profile);
    expect(text).toContain('holds about 10.3 GB');
    expect(text).toContain('leaving about 1.7 GB free');
  });

  it('says a preview does not fit and by how much', () => {
    const profile = profileWith({
      gpus: [
        {
          name: 'NVIDIA GeForce RTX 4050',
          vramTotalMb: 6144,
          vramFreeMb: 5000,
          vendor: 'nvidia',
        },
      ],
      effectiveVramMb: 6144,
      safeVramBudgetMb: 5120,
    });
    const preview = recommendationForTier(profile, 'vram-16gb-plus');
    const text = describeFit(preview, profile);
    expect(text).toContain('will not fit');
    expect(text).toContain('short');
  });

  it('says a CPU setup spends no VRAM', () => {
    const profile = profileWith();
    expect(describeFit(recommendSetup(profile), profile)).toBe(
      'The model uses system RAM and no VRAM.',
    );
  });
});

describe('secondPortPatch', () => {
  it('points a free custom entry at the second server', () => {
    const plan = secondPortPatch(settingsWith(), companion);
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.patch.modelServer).toEqual({
      configs: {openai_completions: {url: 'http://127.0.0.1:8081/v1'}},
    });
    expect(plan.patch.capabilities).toEqual({
      vision: {provider: 'openai_completions', model: ''},
    });
    // The chat endpoint is not the helper's to move.
    expect(plan.patch.modelServer).not.toHaveProperty('active');
    // Routing is off, so Quick is not switched on behind the person's back.
    expect(plan.patch.routing).toBeUndefined();
  });

  it('fills Quick too when routing is already on and has no Quick model', () => {
    const plan = secondPortPatch(
      settingsWith((settings) => {
        settings.routing.enabled = true;
      }),
      companion,
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.patch.routing).toEqual({
      tiers: {quick: {provider: 'openai_completions', model: ''}},
    });
  });

  it('leaves an assigned Quick model alone', () => {
    const plan = secondPortPatch(
      settingsWith((settings) => {
        settings.routing.enabled = true;
        settings.routing.tiers.quick = {provider: 'openai', model: 'mini'};
      }),
      companion,
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.patch.routing).toBeUndefined();
  });

  it('refuses to repoint a custom entry that is a real provider', () => {
    const plan = secondPortPatch(
      settingsWith((settings) => {
        settings.modelServer.configs.openai_completions.url =
          'https://api.example.com/v1';
      }),
      companion,
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) {
      return;
    }
    expect(plan.problem).toContain('already used for');
  });

  it('refuses when the custom entry is the endpoint answering turns', () => {
    const plan = secondPortPatch(
      settingsWith((settings) => {
        settings.modelServer.active = 'openai_completions';
      }),
      companion,
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) {
      return;
    }
    expect(plan.problem).toContain('answering turns');
  });

  it('refuses when a routing tier already uses the custom entry', () => {
    const plan = secondPortPatch(
      settingsWith((settings) => {
        settings.routing.tiers.deep = {
          provider: 'openai_completions',
          model: 'big',
        };
      }),
      companion,
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) {
      return;
    }
    expect(plan.problem).toContain('routing tier');
  });

  it('refuses when the picture maker already uses the custom entry', () => {
    const plan = secondPortPatch(
      settingsWith((settings) => {
        settings.capabilities.image = {
          provider: 'openai_completions',
          model: 'paint',
        };
      }),
      companion,
    );
    expect(plan.ok).toBe(false);
  });

  it('refuses a setup with no second address', () => {
    const plan = secondPortPatch(settingsWith(), {
      ...companion,
      baseUrl: undefined,
    });
    expect(plan.ok).toBe(false);
  });
});

describe('secondPortApplied', () => {
  it('is true only once the pictures row answers on that address', () => {
    expect(secondPortApplied(settingsWith(), companion)).toBe(false);
    const applied = settingsWith((settings) => {
      settings.modelServer.configs.openai_completions.url =
        'http://127.0.0.1:8081/v1';
      settings.capabilities.vision = {
        provider: 'openai_completions',
        model: '',
      };
    });
    expect(secondPortApplied(applied, companion)).toBe(true);
  });
});
