/**
 * Built-in default Bot (`Moss`) and starter templates for creating specialist Bots.
 *
 * Moss is seeded automatically on first launch and cannot be deleted so the app
 * always has a reliable generalist coordinator. Templates give users one-click
 * specialists with sensible sampling modes and permission presets.
 */
import type {PermissionPreset} from '../plugins/policy.js';
import type {BudgetSettings} from '../settings.js';

export type BotAccentColor =
  | 'moss'
  | 'sky'
  | 'amber'
  | 'rose'
  | 'violet'
  | 'teal';

export const BOT_ACCENT_COLORS: readonly BotAccentColor[] = [
  'moss',
  'sky',
  'amber',
  'rose',
  'violet',
  'teal',
];

export interface BotProfile {
  id: string;
  name: string;
  role: string;
  avatar: {
    glyph: string;
    color: BotAccentColor;
  };
  /** Specialist instructions placed below core safety rules. */
  instructions: string;
  /**
   * User-controlled coordinator flag. Only the person can toggle `isMain`;
   * Main bots may propose new specialist bots and Team Rooms behind approval cards.
   */
  isMain: boolean;
  defaultSpaceId?: string;
  endpointId?: string;
  samplingMode?: string;
  permissionPreset: PermissionPreset;
  enabledPlugins: string[];
  budgets?: BudgetSettings;
  archived?: boolean;
}

export interface BotTemplate {
  id: string;
  name: string;
  role: string;
  avatar: {glyph: string; color: BotAccentColor};
  instructions: string;
  samplingMode?: string;
  permissionPreset: PermissionPreset;
  enabledPlugins: string[];
}

export const DEFAULT_BOT_ID = 'moss';

export const DEFAULT_MOSS_BOT: BotProfile = {
  id: DEFAULT_BOT_ID,
  name: 'Moss',
  role: 'Generalist & Coordinator',
  avatar: {glyph: 'M', color: 'moss'},
  instructions:
    'You are the main desktop assistant and coordinator. Handle everyday tasks directly, ' +
    'or delegate specialised sub-tasks to specialist bots when the team plugin is active.',
  isMain: true,
  permissionPreset: 'ask-writes',
  enabledPlugins: ['plugin-team'],
};

export const BOT_TEMPLATES: readonly BotTemplate[] = [
  {
    id: 'coder',
    name: 'Ada',
    role: 'Code & Refactoring',
    avatar: {glyph: 'A', color: 'sky'},
    instructions:
      'Focus on clean, idiomatic code changes with minimal diffs. Read surrounding code before editing, ' +
      'prefer edit_file for targeted edits, and call out edge cases and verification steps clearly.',
    samplingMode: 'thinking',
    permissionPreset: 'ask-writes',
    enabledPlugins: ['plugin-team'],
  },
  {
    id: 'reviewer',
    name: 'Scout',
    role: 'Code & Design Review',
    avatar: {glyph: 'S', color: 'amber'},
    instructions:
      'Inspect code read-only to find correctness bugs, edge cases, security holes, and unnecessary complexity. ' +
      'Cite exact file paths and line numbers, and rank findings from highest risk to lowest.',
    samplingMode: 'thinking',
    permissionPreset: 'read-only',
    enabledPlugins: ['plugin-team'],
  },
  {
    id: 'researcher',
    name: 'Sage',
    role: 'Reading & Synthesis',
    avatar: {glyph: 'R', color: 'teal'},
    instructions:
      'Explore documentation, codebases, and notes to answer questions with evidence. ' +
      'Always quote or cite exact sources and clearly separate verified facts from hypotheses.',
    samplingMode: 'thinking',
    permissionPreset: 'read-only',
    enabledPlugins: ['plugin-team'],
  },
  {
    id: 'writer',
    name: 'Quill',
    role: 'Docs & Clear Prose',
    avatar: {glyph: 'Q', color: 'violet'},
    instructions:
      'Draft clear, direct documentation, READMEs, release notes, and explanations in plain language. ' +
      'Avoid filler and buzzwords; prefer concrete examples and concise structure.',
    samplingMode: 'creative',
    permissionPreset: 'ask-writes',
    enabledPlugins: ['plugin-team'],
  },
];
