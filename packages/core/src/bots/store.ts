/**
 * Persistent store for specialist Bots and their private white-box memory files.
 *
 * Each Bot is stored as `<root>/<botId>.json` with its own human-editable Markdown
 * memory at `<root>/<botId>/memory.md`. Ids are validated as lowercase slugs so a
 * renderer-supplied id can never escape the folder.
 */
import {createHash} from 'node:crypto';
import {mkdir, readFile, readdir, rm, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {z} from 'zod';

import {MemoryStore} from '../memory/memory.js';
import type {PermissionPreset} from '../plugins/policy.js';
import type {BudgetSettings} from '../settings.js';
import {
  BOT_ACCENT_COLORS,
  DEFAULT_BOT_ID,
  DEFAULT_MOSS_BOT,
  type BotAccentColor,
  type BotProfile,
} from './presets.js';

const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/u;

export const MAX_BOT_INSTRUCTIONS_CHARS = 4000;

export function isBotId(candidate: string): boolean {
  return BOT_ID_PATTERN.test(candidate);
}

const botProfileSchema = z.object({
  id: z.string().regex(BOT_ID_PATTERN),
  name: z.string().min(1).max(48),
  role: z.string().max(80).default(''),
  avatar: z.object({
    glyph: z.string().min(1).max(4),
    color: z.enum(
      BOT_ACCENT_COLORS as unknown as [BotAccentColor, ...BotAccentColor[]],
    ),
  }),
  instructions: z.string().max(MAX_BOT_INSTRUCTIONS_CHARS).default(''),
  isMain: z.boolean().default(false),
  defaultSpaceId: z.string().min(1).optional(),
  endpointId: z.string().min(1).optional(),
  samplingMode: z.string().min(1).optional(),
  permissionPreset: z
    .enum(['read-only', 'ask-writes', 'workspace-auto'])
    .default('ask-writes'),
  enabledPlugins: z.array(z.string().min(1)).default([]),
  budgets: z
    .object({
      maxSteps: z.number().int().min(1).max(40).optional(),
      maxToolCalls: z.number().int().min(0).max(64).optional(),
      timeoutMs: z.number().int().min(30_000).max(30 * 60_000).optional(),
    })
    .optional(),
  archived: z.boolean().optional(),
});

export class BotStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BotStoreError';
  }
}

export interface CreateBotInput {
  id?: string;
  name: string;
  role?: string;
  avatar?: {glyph?: string; color?: BotAccentColor};
  instructions?: string;
  isMain?: boolean;
  defaultSpaceId?: string;
  endpointId?: string;
  samplingMode?: string;
  permissionPreset?: PermissionPreset;
  enabledPlugins?: string[];
  budgets?: BudgetSettings;
}

export interface UpdateBotPatch {
  name?: string;
  role?: string;
  avatar?: {glyph?: string; color?: BotAccentColor};
  instructions?: string;
  isMain?: boolean;
  /** Empty string clears the default space. */
  defaultSpaceId?: string;
  /** Empty string clears the endpoint override. */
  endpointId?: string;
  /** Empty string clears the sampling mode override. */
  samplingMode?: string;
  permissionPreset?: PermissionPreset;
  enabledPlugins?: string[];
  budgets?: BudgetSettings;
  archived?: boolean;
}

export class BotStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private profilePath(botId: string): string {
    if (!isBotId(botId)) {
      throw new BotStoreError(`"${botId}" is not a valid bot id.`);
    }
    return join(this.root, `${botId}.json`);
  }

  /** Dedicated MemoryStore directory for one specialist Bot (`<root>/<botId>/memory.md`). */
  memoryStoreFor(botId: string): MemoryStore {
    if (!isBotId(botId)) {
      throw new BotStoreError(`"${botId}" is not a valid bot id.`);
    }
    return new MemoryStore(join(this.root, botId));
  }

  /** Ensures the built-in Moss bot exists on disk. */
  async ensureDefault(): Promise<BotProfile> {
    const existing = await this.get(DEFAULT_BOT_ID);
    if (existing !== undefined) {
      return existing;
    }
    await this.writeProfile(DEFAULT_MOSS_BOT);
    return {...DEFAULT_MOSS_BOT};
  }

  async list(): Promise<BotProfile[]> {
    await this.ensureDefault();
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return [{...DEFAULT_MOSS_BOT}];
    }

    const bots: BotProfile[] = [];
    for (const file of names) {
      if (!file.endsWith('.json')) {
        continue;
      }
      const id = file.slice(0, -'.json'.length);
      if (!isBotId(id)) {
        continue;
      }
      const profile = await this.get(id);
      if (profile !== undefined) {
        bots.push(profile);
      }
    }

    return bots.sort((left, right) => {
      if (left.id === DEFAULT_BOT_ID) return -1;
      if (right.id === DEFAULT_BOT_ID) return 1;
      if (left.isMain !== right.isMain) return left.isMain ? -1 : 1;
      return left.name.localeCompare(right.name);
    });
  }

  async get(botId: string): Promise<BotProfile | undefined> {
    if (!isBotId(botId)) {
      return undefined;
    }
    try {
      const raw = await readFile(this.profilePath(botId), 'utf8');
      const parsed = botProfileSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        return undefined;
      }
      return cleanProfile(parsed.data);
    } catch {
      return undefined;
    }
  }

  async create(input: CreateBotInput): Promise<BotProfile> {
    const existing = await this.list();
    const name = input.name.trim();
    if (name.length === 0) {
      throw new BotStoreError('A bot needs a name.');
    }
    const id =
      input.id !== undefined && input.id.trim().length > 0
        ? input.id.trim().toLowerCase()
        : slugBotId(name, existing);
    if (!isBotId(id)) {
      throw new BotStoreError(
        `"${id}" is not a valid bot id (use lowercase letters, numbers, - or _).`,
      );
    }
    if (existing.some((bot) => bot.id === id)) {
      throw new BotStoreError(`A bot with id "${id}" already exists.`);
    }

    const glyph =
      (input.avatar?.glyph?.trim() || name.slice(0, 1).toUpperCase() || 'B').slice(
        0,
        2,
      );
    const color: BotAccentColor =
      input.avatar?.color !== undefined &&
      BOT_ACCENT_COLORS.includes(input.avatar.color)
        ? input.avatar.color
        : BOT_ACCENT_COLORS[existing.length % BOT_ACCENT_COLORS.length] ?? 'sky';

    const candidate: BotProfile = {
      id,
      name: name.slice(0, 48),
      role: (input.role ?? '').trim().slice(0, 80),
      avatar: {glyph, color},
      instructions: (input.instructions ?? '')
        .trim()
        .slice(0, MAX_BOT_INSTRUCTIONS_CHARS),
      isMain: input.isMain === true,
      ...(input.defaultSpaceId !== undefined &&
      input.defaultSpaceId.trim().length > 0
        ? {defaultSpaceId: input.defaultSpaceId.trim()}
        : {}),
      ...(input.endpointId !== undefined && input.endpointId.trim().length > 0
        ? {endpointId: input.endpointId.trim()}
        : {}),
      ...(input.samplingMode !== undefined &&
      input.samplingMode.trim().length > 0
        ? {samplingMode: input.samplingMode.trim()}
        : {}),
      permissionPreset: input.permissionPreset ?? 'ask-writes',
      enabledPlugins: [...new Set(input.enabledPlugins ?? ['plugin-team'])],
      ...(input.budgets === undefined ? {} : {budgets: input.budgets}),
    };

    const parsed = botProfileSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new BotStoreError(
        parsed.error.issues[0]?.message ?? 'Invalid bot configuration.',
      );
    }
    const clean = cleanProfile(parsed.data);
    await this.writeProfile(clean);
    return clean;
  }

  async update(botId: string, patch: UpdateBotPatch): Promise<BotProfile> {
    const current =
      (await this.get(botId)) ??
      (botId === DEFAULT_BOT_ID ? await this.ensureDefault() : undefined);
    if (current === undefined) {
      throw new BotStoreError(`There is no bot called "${botId}".`);
    }

    const name =
      patch.name === undefined ? current.name : patch.name.trim().slice(0, 48);
    if (name.length === 0) {
      throw new BotStoreError('A bot needs a name.');
    }

    const optionalString = (
      next: string | undefined,
      prev: string | undefined,
    ): string | undefined => {
      if (next === undefined) {
        return prev;
      }
      const trimmed = next.trim();
      return trimmed.length === 0 ? undefined : trimmed;
    };

    const defaultSpaceId = optionalString(
      patch.defaultSpaceId,
      current.defaultSpaceId,
    );
    const endpointId = optionalString(patch.endpointId, current.endpointId);
    const samplingMode = optionalString(
      patch.samplingMode,
      current.samplingMode,
    );

    const updated: BotProfile = {
      id: current.id,
      name,
      role:
        patch.role === undefined
          ? current.role
          : patch.role.trim().slice(0, 80),
      avatar: {
        glyph: (
          patch.avatar?.glyph?.trim() ||
          current.avatar.glyph ||
          name.slice(0, 1).toUpperCase()
        ).slice(0, 2),
        color:
          patch.avatar?.color !== undefined &&
          BOT_ACCENT_COLORS.includes(patch.avatar.color)
            ? patch.avatar.color
            : current.avatar.color,
      },
      instructions:
        patch.instructions === undefined
          ? current.instructions
          : patch.instructions.trim().slice(0, MAX_BOT_INSTRUCTIONS_CHARS),
      isMain: patch.isMain === undefined ? current.isMain : patch.isMain,
      ...(defaultSpaceId === undefined ? {} : {defaultSpaceId}),
      ...(endpointId === undefined ? {} : {endpointId}),
      ...(samplingMode === undefined ? {} : {samplingMode}),
      permissionPreset: patch.permissionPreset ?? current.permissionPreset,
      enabledPlugins:
        patch.enabledPlugins === undefined
          ? current.enabledPlugins
          : [...new Set(patch.enabledPlugins)],
      ...(patch.budgets === undefined
        ? current.budgets === undefined
          ? {}
          : {budgets: current.budgets}
        : {budgets: patch.budgets}),
      ...(patch.archived === undefined
        ? current.archived === undefined
          ? {}
          : {archived: current.archived}
        : {archived: patch.archived}),
    };

    const parsed = botProfileSchema.safeParse(updated);
    if (!parsed.success) {
      throw new BotStoreError(
        parsed.error.issues[0]?.message ?? 'Invalid bot update.',
      );
    }
    const clean = cleanProfile(parsed.data);
    await this.writeProfile(clean);
    return clean;
  }

  async remove(botId: string): Promise<void> {
    if (botId === DEFAULT_BOT_ID) {
      throw new BotStoreError('The default Moss bot cannot be deleted.');
    }
    const path = this.profilePath(botId);
    await unlink(path).catch((error: {code?: string}) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
    await rm(join(this.root, botId), {recursive: true, force: true}).catch(
      () => undefined,
    );
  }

  private async writeProfile(profile: BotProfile): Promise<void> {
    await mkdir(this.root, {recursive: true});
    await writeFile(
      this.profilePath(profile.id),
      `${JSON.stringify(profile, null, 2)}\n`,
      'utf8',
    );
  }
}

function cleanProfile(data: z.infer<typeof botProfileSchema>): BotProfile {
  return {
    id: data.id,
    name: data.name,
    role: data.role,
    avatar: data.avatar,
    instructions: data.instructions,
    isMain: data.isMain,
    ...(data.defaultSpaceId === undefined
      ? {}
      : {defaultSpaceId: data.defaultSpaceId}),
    ...(data.endpointId === undefined ? {} : {endpointId: data.endpointId}),
    ...(data.samplingMode === undefined
      ? {}
      : {samplingMode: data.samplingMode}),
    permissionPreset: data.permissionPreset,
    enabledPlugins: data.enabledPlugins,
    ...(data.budgets === undefined ? {} : {budgets: data.budgets}),
    ...(data.archived === undefined ? {} : {archived: data.archived}),
  };
}

function slugBotId(name: string, existing: readonly BotProfile[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-|-$/gu, '')
      .slice(0, 24) || 'bot';
  if (!existing.some((bot) => bot.id === base)) {
    return base;
  }
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base}-${String(i)}`;
    if (!existing.some((bot) => bot.id === candidate)) {
      return candidate;
    }
  }
  return `${base}-${createHash('sha256').update(name + String(Date.now())).digest('hex').slice(0, 6)}`;
}
