/**
 * The app's own settings, which is one thing: where the model server is.
 *
 * A version field rather than a schema, because a settings file is the one
 * document a person may open by hand and the one this build must never quietly
 * rewrite into a shape an older build cannot read. A newer file is refused and
 * left where it is; a file that will not parse is reported by returning the
 * defaults, and the next save is what replaces it — which is safe here only
 * because a settings file holds an address, not a conversation.
 */
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {DEFAULT_MODEL_URL, normaliseEndpoint} from './endpoint.js';

/**
 * Version 2 added the two blocks a person can now set from the window: which sampling
 * mode a recognised model runs, and what a turn may spend. Both are absent by default,
 * which is what makes the step additive — a version 1 file reads as this one with the
 * blocks unset, and the write that follows is the migration.
 */
export const SETTINGS_VERSION = 2;

/**
 * What one turn may spend.
 *
 * Absent fields fall back to the engine's own defaults, so a person who changes one
 * number does not pin the other two at whatever they happened to be that day.
 */
export interface BudgetSettings {
  maxSteps?: number;
  maxToolCalls?: number;
  timeoutMs?: number;
}

/** The bounds a saved budget is held to, and what to say when one is outside them. */
const BUDGET_BOUNDS = {
  maxSteps: {min: 1, max: 40},
  maxToolCalls: {min: 0, max: 64},
  timeoutMs: {min: 30_000, max: 30 * 60_000},
} as const;

export interface Settings {
  version: number;
  /** Where a turn is sent, normalised. */
  modelUrl: string;
  /** The folder the file tools are confined to. Absent means no Space yet. */
  spaceRoot?: string;
  /**
   * Which of a model profile's modes a turn uses.
   *
   * Absent means the profile's own default. A mode that profile does not have falls
   * back to its default rather than to no sampling at all, because a stale setting is
   * not a reason to lose what suits the model.
   */
  samplingMode?: string;
  /** What a turn may spend, where the person has changed it. */
  budgets?: BudgetSettings;
}

export const DEFAULT_SETTINGS: Settings = {
  version: SETTINGS_VERSION,
  modelUrl: DEFAULT_MODEL_URL,
};

export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsError';
  }
}

export class SettingsStore {
  private readonly root: string;
  private cached?: Settings;

  constructor(root: string) {
    this.root = root;
  }

  private path(): string {
    return join(this.root, 'settings.json');
  }

  /**
   * The settings as they stand.
   *
   * Lenient on purpose: the window still opens when the file is damaged, and the
   * person can then fix the address rather than being locked out of the app by a
   * document that only holds an address.
   */
  async load(): Promise<Settings> {
    if (this.cached !== undefined) {
      return this.cached;
    }
    let raw: string;
    try {
      raw = await readFile(this.path(), 'utf8');
    } catch {
      this.cached = {...DEFAULT_SETTINGS};
      return this.cached;
    }

    try {
      const parsed = JSON.parse(raw) as Partial<Settings>;
      const version = typeof parsed.version === 'number' ? parsed.version : 1;
      if (version > SETTINGS_VERSION) {
        // A newer build wrote this. Reading it would be guessing; overwriting it
        // would be worse, so the defaults are used and the file is left alone.
        this.cached = {...DEFAULT_SETTINGS};
        return this.cached;
      }
      const modelUrl =
        typeof parsed.modelUrl === 'string'
          ? normaliseEndpoint(parsed.modelUrl)
          : DEFAULT_MODEL_URL;
      /*
       * A version 1 file has neither block, and reading it as "unset" is the whole
       * migration: nothing is dropped, nothing is guessed, and the next save writes
       * version 2. That is only sound because the step added fields rather than
       * changing one — a step that renamed a field would need to carry it here.
       */
      this.cached = {
        version: SETTINGS_VERSION,
        modelUrl,
        ...(typeof parsed.spaceRoot === 'string' && parsed.spaceRoot.length > 0
          ? {spaceRoot: parsed.spaceRoot}
          : {}),
        ...(typeof parsed.samplingMode === 'string' &&
        parsed.samplingMode.length > 0
          ? {samplingMode: parsed.samplingMode}
          : {}),
        ...(budgetsFrom(parsed.budgets) === undefined
          ? {}
          : {budgets: budgetsFrom(parsed.budgets)}),
      };
      return this.cached;
    } catch {
      this.cached = {...DEFAULT_SETTINGS};
      return this.cached;
    }
  }

  /**
   * Writes a change.
   *
   * The file is re-read first, so a newer version written by another build while
   * this window was open is a refusal rather than a replacement.
   */
  async save(patch: {
    modelUrl?: string;
    spaceRoot?: string;
    /** An explicit empty string clears the choice and the profile's default returns. */
    samplingMode?: string;
    /** Merged with what is stored; an explicit number is held to its bounds. */
    budgets?: BudgetSettings;
  }): Promise<Settings> {
    const current = await this.load();
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.path(), 'utf8'));
    } catch {
      raw = undefined;
    }
    if (
      typeof raw === 'object' &&
      raw !== null &&
      typeof (raw as {version?: unknown}).version === 'number' &&
      (raw as {version: number}).version > SETTINGS_VERSION
    ) {
      throw new SettingsError(
        'A newer version of Moss Agent wrote this settings file. This build ' +
          'will not overwrite it.',
      );
    }

    const next: Settings = {
      version: SETTINGS_VERSION,
      modelUrl:
        patch.modelUrl === undefined
          ? current.modelUrl
          : normaliseEndpoint(patch.modelUrl),
      // An explicit empty string clears the Space; undefined keeps it.
      ...(patch.spaceRoot === undefined
        ? current.spaceRoot === undefined
          ? {}
          : {spaceRoot: current.spaceRoot}
        : patch.spaceRoot.length === 0
          ? {}
          : {spaceRoot: patch.spaceRoot}),
      ...(clearedOr(patch.samplingMode, current.samplingMode) === undefined
        ? {}
        : {samplingMode: clearedOr(patch.samplingMode, current.samplingMode)}),
      ...(mergedBudgets(current.budgets, patch.budgets) === undefined
        ? {}
        : {budgets: mergedBudgets(current.budgets, patch.budgets)}),
    };
    await mkdir(this.root, {recursive: true});
    await writeFile(this.path(), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    this.cached = next;
    return next;
  }
}

/** The sampling mode after a patch, where an empty string means "no choice". */
function clearedOr(
  patched: string | undefined,
  current: string | undefined,
): string | undefined {
  if (patched === undefined) {
    return current;
  }
  const trimmed = patched.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/** A stored budget block, keeping only numbers, so a hand-edited file cannot inject. */
function budgetsFrom(value: unknown): BudgetSettings | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const block: BudgetSettings = {};
  for (const key of ['maxSteps', 'maxToolCalls', 'timeoutMs'] as const) {
    const number = record[key];
    if (typeof number === 'number' && Number.isFinite(number)) {
      block[key] = Math.round(number);
    }
  }
  return Object.keys(block).length === 0 ? undefined : block;
}

/**
 * The budgets after a patch, held to their bounds.
 *
 * The bounds are refused rather than clamped: a person who typed 5,000 steps meant
 * something, and quietly storing 40 would leave the field and the file disagreeing
 * about what the app will do.
 */
function mergedBudgets(
  current: BudgetSettings | undefined,
  patch: BudgetSettings | undefined,
): BudgetSettings | undefined {
  if (patch === undefined) {
    return current;
  }
  const merged: BudgetSettings = {...current};
  for (const key of ['maxSteps', 'maxToolCalls', 'timeoutMs'] as const) {
    const value = patch[key];
    if (value === undefined) {
      continue;
    }
    if (!Number.isFinite(value)) {
      throw new SettingsError(`${key} must be a number.`);
    }
    const {min, max} = BUDGET_BOUNDS[key];
    if (value < min || value > max) {
      throw new SettingsError(
        `${key} must be between ${String(min)} and ${String(max)}.`,
      );
    }
    merged[key] = Math.round(value);
  }
  return Object.keys(merged).length === 0 ? undefined : merged;
}
