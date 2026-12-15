/**
 * The app's own settings: where the model server is, which folders it may work in,
 * and what a turn may spend.
 *
 * A version field rather than a schema, because a settings file is the one
 * document a person may open by hand and the one this build must never quietly
 * rewrite into a shape an older build cannot read. A newer file is refused and
 * left where it is; a file that will not parse is reported by returning the
 * defaults, and the next save is what replaces it — which is safe here only
 * because a settings file holds an address, not a conversation.
 */
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';

import {DEFAULT_MODEL_URL, normaliseEndpoint} from './endpoint.js';
import type {ChannelBinding} from './plugins/channels.js';

/**
 * Version 2 added the two blocks a person can now set from the window: which sampling
 * mode a recognised model runs, and what a turn may spend. Both are absent by default,
 * which is what makes the step additive — a version 1 file reads as this one with the
 * blocks unset, and the write that follows is the migration.
 *
 * Version 3 turned the single `spaceRoot` into a list of spaces. This is the first
 * step that *moved* a field rather than adding one, so it has to carry the value:
 * `spacesFrom` reads a stray `spaceRoot` as the first space, and an install that
 * upgrades finds its folder exactly where it left it rather than being told no
 * folder was ever chosen.
 * Version 4 added named `endpoints` + `defaultEndpointId` so specialist bots can
 * target distinct local or authenticated OpenAI-compatible servers. Version 1–3
 * files carry `modelUrl` forward seamlessly as the default endpoint.
 */
export const SETTINGS_VERSION = 4;

/** One OpenAI-compatible model endpoint a Bot or the default chat can use. */
export interface EndpointConfig {
  id: string;
  name: string;
  url: string;
  /** Optional model id to request; blank lets the server use its loaded model. */
  model?: string;
  /**
   * Secret reference (`env:VAR_NAME` or `keychain:<id>`).
   * Raw API keys are never written to `settings.json`.
   */
  authRef?: string;
  /** Max concurrent requests to this server (1–8, default 1 for local llama.cpp). */
  maxConcurrent?: number;
  samplingMode?: string;
}

/** Resolves a named endpoint, falling back to the default endpoint or `modelUrl`. */
export function endpointIn(
  document: Pick<Settings, 'modelUrl' | 'endpoints' | 'defaultEndpointId'>,
  endpointId?: string,
): EndpointConfig {
  const list = document.endpoints ?? [];
  if (endpointId !== undefined && endpointId.length > 0) {
    const exact = list.find((ep) => ep.id === endpointId);
    if (exact !== undefined) {
      return exact;
    }
  }
  const def =
    document.defaultEndpointId === undefined
      ? list[0]
      : list.find((ep) => ep.id === document.defaultEndpointId) ?? list[0];
  if (def !== undefined) {
    return def;
  }
  return {
    id: 'default',
    name: 'Local Server',
    url: document.modelUrl,
    maxConcurrent: 1,
  };
}

/**
 * One folder the file tools may work in.
 *
 * The id is derived from the path rather than generated, which buys three things at
 * once: reading the same document twice agrees about the id, the same folder added
 * twice is the same space rather than two rows over one directory, and a settings
 * file edited by hand cannot leave an id disagreeing with the path beside it. A
 * conversation records this id, so it must be a function of the thing it names —
 * move the folder and the conversation's space is honestly gone, rather than
 * silently pointing at whatever now sits in that slot.
 */
export interface SpaceSettings {
  id: string;
  /** What the pane calls it: the folder's own name, made unique among the list. */
  name: string;
  path: string;
}

/** A folder's identity, as a filename-safe handle both the log and the pane use. */
export function spaceIdFor(path: string): string {
  return createHash('sha256').update(path).digest('hex').slice(0, 12);
}

/**
 * The folder a conversation works in, and the one case where there is none.
 *
 * A conversation records the space it was started in, so that is the answer — and a
 * space that has since been forgotten is an *answer* rather than a gap to fill in:
 * `undefined`, no file tools, and a pane that says so. Falling back to the selected
 * space here was a silent relocation. A conversation whose folder was gone edited
 * whichever project happened to be selected, while the rail filed it under "No
 * folder" and the file pane showed the first space: three answers to one question,
 * and the one that touches files was the wrong one.
 *
 * A conversation that names *no* space is a different case. It was written before
 * spaces existed, so it inherits the selected one — which is also the rule a
 * throwaway install with a folder and no conversations relies on.
 *
 * Lives here rather than in the app because it is a rule about the settings
 * document, and a rule in the main process is a rule no test can reach.
 */
export function workspaceIn(
  document: Pick<Settings, 'spaces' | 'activeSpaceId'>,
  spaceId: string | undefined,
): string | undefined {
  if (spaceId !== undefined) {
    return document.spaces.find((space) => space.id === spaceId)?.path;
  }
  const selected = document.activeSpaceId ?? document.spaces[0]?.id;
  return document.spaces.find((space) => space.id === selected)?.path;
}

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

/**
 * The bounds a saved budget is held to, and what to say when one is outside them.
 *
 * Exported because the driver's own backstop has to sit above these: a ceiling under the
 * largest settable one is a ceiling that fires first and a setting that does nothing.
 */
export const BUDGET_BOUNDS = {
  maxSteps: {min: 1, max: 40},
  maxToolCalls: {min: 0, max: 64},
  timeoutMs: {min: 30_000, max: 30 * 60_000},
} as const;

export interface PluginPreference {
  enabled: boolean;
  /** Required for space-local plugins before code is ever loaded. */
  approved?: boolean;
  /** Entry-file SHA-256 the approval was granted for; a changed file needs reapproval. */
  fingerprint?: string;
  config?: Record<string, unknown>;
}

export interface Settings {
  version: number;
  /** Where a turn is sent, normalised. */
  modelUrl: string;
  /**
   * The folders a conversation may work in, in the order the pane draws them.
   *
   * A list, because a person works on more than one project and a single folder
   * made every conversation a conversation about whichever folder was chosen
   * last. Empty means none has been chosen, and then a turn has no file tools.
   */
  spaces: SpaceSettings[];
  /**
   * Which space a new conversation lands in.
   *
   * Absent means the first one, so a list whose selected space was removed still
   * answers the question rather than leaving the composer with no folder to write
   * in. It never names a space that is not in `spaces`.
   */
  activeSpaceId?: string;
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
  /**
   * Per-plugin enablement, approval, and config. Built-ins are keyed by plugin name;
   * discovered plugins are keyed by absolute entry path so same-name plugins in
   * different Spaces stay separate.
   */
  plugins?: Record<string, PluginPreference>;
  /** Named model endpoints for multi-model / specialist-bot routing. */
  endpoints?: EndpointConfig[];
  /** Which endpoint new conversations and bots without an override use. */
  defaultEndpointId?: string;
  /** External channel pairings (e.g. Discord DMs/channels), deny-by-default. */
  channels?: ChannelBinding[];
  /**
   * Which way the window is lit.
   *
   * Absent means `system`, so a file written before this existed reads as one that
   * follows the desktop — which is what it did. The value is applied by the main process
   * through Electron's own `themeSource` rather than by a class on the document, because
   * that is the switch `prefers-color-scheme` answers to: the stylesheet keeps each
   * palette in one block, and a second copy of every colour is how the two themes come to
   * disagree.
   */
  theme?: ThemeMode;
  /**
   * The two side panes: how wide the person dragged them, and whether they are open.
   *
   * A window's own frame, remembered for the same reason the theme is — it is the app's
   * shape rather than a conversation's, so it belongs to the document and not to any log.
   */
  panes?: PaneSettings;
}

/** Light, dark, or whatever the desktop is set to. */
export type ThemeMode = 'system' | 'light' | 'dark';

/**
 * How wide the two side panes are, and whether they are open.
 *
 * An absent width means "the stylesheet decides", which is also the responsive answer: a
 * window nobody has dragged keeps the three steps the container queries draw, and the first
 * drag replaces them with a number the person chose. Collapsed is stored separately from
 * wide so that hiding the rail and bringing it back returns the width it had, rather than a
 * width re-derived from zero.
 *
 * Additive, like the theme: a file written before this existed reads as a window that has
 * never been dragged, which is what it was.
 */
export interface PaneSettings {
  railWidth?: number;
  inspectorWidth?: number;
  railCollapsed?: boolean;
  inspectorCollapsed?: boolean;
}

/**
 * The bounds a pane width is held to, and the floor under the conversation.
 *
 * Here rather than beside the drag for the same reason `BUDGET_BOUNDS` is here: the file and
 * the window have to be held to one set of numbers, and the read of a hand-edited document
 * is the one place both go through.
 */
export const PANE_BOUNDS = {
  rail: {min: 180, max: 460},
  inspector: {min: 200, max: 560},
} as const;

/** The conversation keeps this much, whatever the two side panes ask for. */
export const CHAT_MIN_PX = 380;

/** Which side of the conversation a pane sits on. */
export type PaneSide = 'rail' | 'inspector';

/**
 * A width a drag is allowed to produce.
 *
 * `room` is what is left of the window once the other pane, the drag lines and the
 * conversation's own minimum are taken out, so a wide rail on a narrow window stops where it
 * would start eating the chat rather than at its own maximum. The floor wins over the
 * ceiling: a window too narrow for one minimum-sized pane at least lays out the same way
 * every time, which a negative width would not.
 */
export function paneWidth(side: PaneSide, wanted: number, room: number): number {
  const {min, max} = PANE_BOUNDS[side];
  const ceiling = Math.max(min, Math.min(max, Math.round(room)));
  return Math.max(min, Math.min(ceiling, Math.round(wanted)));
}

/** A width from a document that may have been edited by hand. */
function paneWidthFrom(candidate: unknown): number | undefined {
  return typeof candidate === 'number' &&
    Number.isFinite(candidate) &&
    candidate > 0
    ? Math.round(candidate)
    : undefined;
}

/** The pane layout a document holds, or nothing when it says nothing. */
export function panesFrom(candidate: unknown): PaneSettings | undefined {
  if (typeof candidate !== 'object' || candidate === null) {
    return undefined;
  }
  const raw = candidate as Record<string, unknown>;
  const rail = paneWidthFrom(raw.railWidth);
  const inspector = paneWidthFrom(raw.inspectorWidth);
  const panes: PaneSettings = {
    ...(rail === undefined ? {} : {railWidth: rail}),
    ...(inspector === undefined ? {} : {inspectorWidth: inspector}),
    ...(typeof raw.railCollapsed === 'boolean'
      ? {railCollapsed: raw.railCollapsed}
      : {}),
    ...(typeof raw.inspectorCollapsed === 'boolean'
      ? {inspectorCollapsed: raw.inspectorCollapsed}
      : {}),
  };
  return Object.keys(panes).length === 0 ? undefined : panes;
}

/** A theme from a document that may have been edited by hand. */
export function themeFrom(candidate: unknown): ThemeMode | undefined {
  return candidate === 'light' || candidate === 'dark' || candidate === 'system'
    ? candidate
    : undefined;
}

export const DEFAULT_SETTINGS: Settings = {
  version: SETTINGS_VERSION,
  modelUrl: DEFAULT_MODEL_URL,
  spaces: [],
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
      /*
       * `spaceRoot` is a version 2 field read here on purpose rather than typed on
       * `Settings`: this build does not store it and must still read it, which is
       * the carry the version 3 note above describes.
       */
      const parsed = JSON.parse(raw) as Partial<Settings> & {spaceRoot?: unknown};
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
       * the current version. That is only sound because those steps added fields
       * rather than changing one — which is why the space step, the one that did
       * move a field, passes the old `spaceRoot` in to be carried.
       */
      const spaces = spacesFrom(parsed.spaces, parsed.spaceRoot);
      const activeId = activeIn(spaces, parsed.activeSpaceId);
      const endpoints = endpointsFrom(parsed.endpoints);
      const defaultEndpointId =
        typeof parsed.defaultEndpointId === 'string' &&
        endpoints.some((ep) => ep.id === parsed.defaultEndpointId)
          ? parsed.defaultEndpointId
          : endpoints[0]?.id;
      const effectiveModelUrl =
        defaultEndpointId === undefined
          ? modelUrl
          : (endpoints.find((ep) => ep.id === defaultEndpointId)?.url ?? modelUrl);
      this.cached = {
        version: SETTINGS_VERSION,
        modelUrl: effectiveModelUrl,
        spaces,
        ...(activeId === undefined ? {} : {activeSpaceId: activeId}),
        ...(typeof parsed.samplingMode === 'string' &&
        parsed.samplingMode.length > 0
          ? {samplingMode: parsed.samplingMode}
          : {}),
        ...(budgetsFrom(parsed.budgets) === undefined
          ? {}
          : {budgets: budgetsFrom(parsed.budgets)}),
        ...(pluginsFrom(parsed.plugins) === undefined
          ? {}
          : {plugins: pluginsFrom(parsed.plugins)}),
        ...(endpoints.length === 0 ? {} : {endpoints}),
        ...(defaultEndpointId === undefined ? {} : {defaultEndpointId}),
        ...(channelsFrom(parsed.channels) === undefined
          ? {}
          : {channels: channelsFrom(parsed.channels)}),
        ...(themeFrom(parsed.theme) === undefined
          ? {}
          : {theme: themeFrom(parsed.theme)}),
        ...(panesFrom(parsed.panes) === undefined
          ? {}
          : {panes: panesFrom(parsed.panes)}),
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
    /**
     * Replaces the whole list, because a list is the thing being changed — a merge
     * would leave a space the person removed sitting in the document.
     */
    spaces?: Array<{name?: string; path: string}>;
    /** An explicit empty string clears the selection and the first space answers. */
    activeSpaceId?: string;
    /** An explicit empty string clears the choice and the profile's default returns. */
    samplingMode?: string;
    /** Merged with what is stored; an explicit number is held to its bounds. */
    budgets?: BudgetSettings;
    /** Merged by preference key; stores enablement, approval, config, and fingerprint. */
    plugins?: Record<string, PluginPreference>;
    /** Replaces the list of paired external channel bindings. */
    channels?: ChannelBinding[];
    /** Light, dark or system; `system` is stored as the choice it is. */
    theme?: ThemeMode;
    /**
     * Replaces the whole block, because a width that was reset is a width that is gone —
     * a merge could not express one.
     */
    panes?: PaneSettings;
  }): Promise<Settings> {
    const current = await this.load();
    const spaces = patch.spaces === undefined ? current.spaces : spacesFrom(patch.spaces, undefined);
    const wanted =
      patch.activeSpaceId === undefined
        ? current.activeSpaceId
        : patch.activeSpaceId.trim().length === 0
          ? undefined
          : patch.activeSpaceId;
    const activeId = activeIn(spaces, wanted);
    const plugins =
      patch.plugins === undefined
        ? current.plugins
        : {...(current.plugins ?? {}), ...patch.plugins};
    const nextModelUrl =
      patch.modelUrl === undefined
        ? current.modelUrl
        : normaliseEndpoint(patch.modelUrl);
    /*
     * A theme is one of three words, and a word the app does not know is not written:
     * a hand-edited `theme: "purple"` leaves the stored choice as it was rather than
     * storing a value that reads back as nothing and lights the window as something
     * else.
     */
    const chosenTheme =
      patch.theme === undefined
        ? current.theme
        : (themeFrom(patch.theme) ?? current.theme);
    const nextPanes =
      patch.panes === undefined ? current.panes : panesFrom(patch.panes);
    const nextEndpoints =
      patch.modelUrl !== undefined && current.endpoints !== undefined
        ? current.endpoints.map((ep) =>
            ep.id === (current.defaultEndpointId ?? current.endpoints?.[0]?.id)
              ? {...ep, url: nextModelUrl}
              : ep,
          )
        : current.endpoints;

    return this.commit({
      version: SETTINGS_VERSION,
      modelUrl: nextModelUrl,
      spaces,
      ...(activeId === undefined ? {} : {activeSpaceId: activeId}),
      ...(clearedOr(patch.samplingMode, current.samplingMode) === undefined
        ? {}
        : {samplingMode: clearedOr(patch.samplingMode, current.samplingMode)}),
      ...(mergedBudgets(current.budgets, patch.budgets) === undefined
        ? {}
        : {budgets: mergedBudgets(current.budgets, patch.budgets)}),
      ...(plugins === undefined || Object.keys(plugins).length === 0
        ? {}
        : {plugins}),
      ...(nextEndpoints === undefined || nextEndpoints.length === 0
        ? {}
        : {endpoints: nextEndpoints}),
      ...(current.defaultEndpointId === undefined
        ? {}
        : {defaultEndpointId: current.defaultEndpointId}),
      ...(patch.channels === undefined
        ? current.channels === undefined || current.channels.length === 0
          ? {}
          : {channels: current.channels}
        : channelsFrom(patch.channels) === undefined
          ? {}
          : {channels: channelsFrom(patch.channels)}),
      ...(chosenTheme === undefined ? {} : {theme: chosenTheme}),
      ...(nextPanes === undefined ? {} : {panes: nextPanes}),
    });
  }

  /** Adds or updates a named model endpoint. */
  async upsertEndpoint(endpoint: {
    id?: string;
    name: string;
    url: string;
    model?: string;
    authRef?: string;
    maxConcurrent?: number;
    samplingMode?: string;
  }): Promise<Settings> {
    const current = await this.load();
    const url = normaliseEndpoint(endpoint.url);
    const name = endpoint.name.trim();
    if (name.length === 0) {
      throw new SettingsError('An endpoint needs a name.');
    }
    const maxConcurrent =
      endpoint.maxConcurrent === undefined
        ? 1
        : Math.max(1, Math.min(8, Math.trunc(endpoint.maxConcurrent)));
    const id =
      endpoint.id !== undefined && endpoint.id.trim().length > 0
        ? endpoint.id.trim()
        : slugEndpointId(name, current.endpoints ?? []);
    const baseList: EndpointConfig[] =
      current.endpoints !== undefined && current.endpoints.length > 0
        ? [...current.endpoints]
        : [
            {
              id: 'default',
              name: 'Local Server',
              url: current.modelUrl,
              maxConcurrent: 1,
            },
          ];
    const clean: EndpointConfig = {
      id,
      name,
      url,
      maxConcurrent,
      ...(endpoint.model !== undefined && endpoint.model.trim().length > 0
        ? {model: endpoint.model.trim()}
        : {}),
      ...(endpoint.authRef !== undefined && endpoint.authRef.trim().length > 0
        ? {authRef: endpoint.authRef.trim()}
        : {}),
      ...(endpoint.samplingMode !== undefined &&
      endpoint.samplingMode.trim().length > 0
        ? {samplingMode: endpoint.samplingMode.trim()}
        : {}),
    };
    const existingIdx = baseList.findIndex((ep) => ep.id === id);
    if (existingIdx >= 0) {
      baseList[existingIdx] = clean;
    } else {
      baseList.push(clean);
    }
    const defaultEndpointId = current.defaultEndpointId ?? baseList[0]?.id;
    const defaultUrl =
      baseList.find((ep) => ep.id === defaultEndpointId)?.url ?? current.modelUrl;
    return this.commit({
      ...current,
      version: SETTINGS_VERSION,
      modelUrl: defaultUrl,
      endpoints: baseList,
      ...(defaultEndpointId === undefined ? {} : {defaultEndpointId}),
    });
  }

  /** Removes a named model endpoint (never deletes the last remaining endpoint). */
  async removeEndpoint(endpointId: string): Promise<Settings> {
    const current = await this.load();
    const list = current.endpoints ?? [];
    const remaining = list.filter((ep) => ep.id !== endpointId);
    if (remaining.length === list.length) {
      return current;
    }
    const nextDefault =
      current.defaultEndpointId === endpointId
        ? remaining[0]?.id
        : current.defaultEndpointId;
    const nextUrl =
      (nextDefault === undefined
        ? undefined
        : remaining.find((ep) => ep.id === nextDefault)?.url) ??
      remaining[0]?.url ??
      current.modelUrl;
    return this.commit({
      ...current,
      version: SETTINGS_VERSION,
      modelUrl: nextUrl,
      ...(remaining.length === 0 ? {endpoints: undefined} : {endpoints: remaining}),
      ...(nextDefault === undefined
        ? {defaultEndpointId: undefined}
        : {defaultEndpointId: nextDefault}),
    });
  }

  /** Selects which endpoint is used by default across conversations and bots. */
  async setDefaultEndpoint(endpointId: string): Promise<Settings> {
    const current = await this.load();
    const target = (current.endpoints ?? []).find((ep) => ep.id === endpointId);
    if (target === undefined) {
      return current;
    }
    return this.commit({
      ...current,
      version: SETTINGS_VERSION,
      modelUrl: target.url,
      defaultEndpointId: target.id,
    });
  }

  /**
   * Adds a folder to the list and selects it.
   *
   * Selecting it is the point: somebody who has just chosen a folder is about to
   * work in it, and leaving the selection where it was would put the next
   * conversation in the previous project. Adding the same folder twice answers
   * with the document as it stands rather than with two rows over one directory,
   * which falls out of the id being a function of the path.
   */
  async addSpace(path: string): Promise<Settings> {
    const current = await this.load();
    const id = spaceIdFor(path);
    if (current.spaces.some((space) => space.id === id)) {
      return current;
    }
    const spaces = [
      ...current.spaces,
      {id, name: nameFor(path, current.spaces), path},
    ];
    return this.commit({
      version: SETTINGS_VERSION,
      modelUrl: current.modelUrl,
      spaces,
      activeSpaceId: id,
      ...(current.samplingMode === undefined
        ? {}
        : {samplingMode: current.samplingMode}),
      ...(current.budgets === undefined ? {} : {budgets: current.budgets}),
      ...(current.plugins === undefined ? {} : {plugins: current.plugins}),
      ...(current.endpoints === undefined ? {} : {endpoints: current.endpoints}),
      ...(current.defaultEndpointId === undefined
        ? {}
        : {defaultEndpointId: current.defaultEndpointId}),
      ...(current.channels === undefined || current.channels.length === 0
        ? {}
        : {channels: current.channels}),
    });
  }

  /**
   * Forgets a folder. It is removed from the list and nothing on disk is touched —
   * a settings file that deleted somebody's project would be the worst thing in it.
   */
  async removeSpace(spaceId: string): Promise<Settings> {
    const current = await this.load();
    const spaces = current.spaces.filter((space) => space.id !== spaceId);
    if (spaces.length === current.spaces.length) {
      return current;
    }
    const activeId = activeIn(
      spaces,
      current.activeSpaceId === spaceId ? undefined : current.activeSpaceId,
    );
    return this.commit({
      version: SETTINGS_VERSION,
      modelUrl: current.modelUrl,
      spaces,
      ...(activeId === undefined ? {} : {activeSpaceId: activeId}),
      ...(current.samplingMode === undefined
        ? {}
        : {samplingMode: current.samplingMode}),
      ...(current.budgets === undefined ? {} : {budgets: current.budgets}),
      ...(current.plugins === undefined ? {} : {plugins: current.plugins}),
      ...(current.endpoints === undefined ? {} : {endpoints: current.endpoints}),
      ...(current.defaultEndpointId === undefined
        ? {}
        : {defaultEndpointId: current.defaultEndpointId}),
      ...(current.channels === undefined || current.channels.length === 0
        ? {}
        : {channels: current.channels}),
    });
  }

  /**
   * Renames a space.
   *
   * Only the label changes. The id is derived from the path, so a rename cannot make a
   * conversation's record of the folder it works in disagree with the folder — which is
   * why this is a name and not a move.
   */
  async renameSpace(spaceId: string, name: string): Promise<Settings> {
    const current = await this.load();
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      return current;
    }
    if (!current.spaces.some((space) => space.id === spaceId)) {
      return current;
    }
    return this.commit({
      ...current,
      spaces: current.spaces.map((space) =>
        space.id === spaceId ? {...space, name: trimmed} : space,
      ),
    });
  }

  /**
   * Moves a space to a position in the list.
   *
   * The array's order is the rail's order, so this is the whole of "reorder": no order
   * field, no index beside the document, and every id stays exactly where it was because
   * an id is a hash of a path rather than a position. `toIndex` is the index the space
   * should end up at, which is what a drag onto a row means.
   */
  async moveSpace(spaceId: string, toIndex: number): Promise<Settings> {
    const current = await this.load();
    const from = current.spaces.findIndex((space) => space.id === spaceId);
    if (from === -1 || !Number.isFinite(toIndex)) {
      return current;
    }
    const to = Math.max(
      0,
      Math.min(current.spaces.length - 1, Math.trunc(toIndex)),
    );
    if (to === from) {
      return current;
    }
    const moved = current.spaces[from];
    if (moved === undefined) {
      return current;
    }
    const spaces = current.spaces.filter((space) => space.id !== spaceId);
    spaces.splice(to, 0, moved);
    return this.commit({...current, spaces});
  }

  /** The one place a document is written, and the one place a newer file is refused. */
  private async commit(next: Settings): Promise<Settings> {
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

    await mkdir(this.root, {recursive: true});
    await writeFile(this.path(), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    this.cached = next;
    return next;
  }
}

/**
 * The spaces a document names, and the folder a version 2 file named.
 *
 * Every entry keeps only what can be trusted: a path that is a string, and an id
 * derived from that path rather than read from the file, so a hand-edited id cannot
 * disagree with the folder beside it. Duplicates collapse, because they would draw
 * as two rows over one directory and only one of them could be selected.
 */
function spacesFrom(
  value: unknown,
  legacyRoot: unknown,
): SpaceSettings[] {
  const kept: SpaceSettings[] = [];
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry !== 'object' || entry === null) {
        continue;
      }
      const record = entry as Record<string, unknown>;
      const path = typeof record.path === 'string' ? record.path.trim() : '';
      if (path.length === 0) {
        continue;
      }
      const id = spaceIdFor(path);
      if (kept.some((space) => space.id === id)) {
        continue;
      }
      const name =
        typeof record.name === 'string' && record.name.trim().length > 0
          ? record.name.trim()
          : nameFor(path, kept);
      kept.push({id, name, path});
    }
  }
  /* The carry: one folder in a version 1 or 2 file becomes the first space. */
  if (
    kept.length === 0 &&
    typeof legacyRoot === 'string' &&
    legacyRoot.trim().length > 0
  ) {
    const path = legacyRoot.trim();
    kept.push({id: spaceIdFor(path), name: nameFor(path, kept), path});
  }
  return kept;
}

/** The selected space, or nothing when it names a space the list does not have. */
function activeIn(
  spaces: readonly SpaceSettings[],
  candidate: unknown,
): string | undefined {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return undefined;
  }
  return spaces.some((space) => space.id === candidate) ? candidate : undefined;
}

/**
 * What the pane calls a folder.
 *
 * The folder's own name, which is what somebody recognises, made unique only when
 * it has to be — two checkouts both called `src` say more as `api/src` and
 * `web/src` than as `src` and `src (2)`.
 */
function nameFor(path: string, kept: readonly SpaceSettings[]): string {
  const base = basename(path) || path;
  if (!kept.some((space) => space.name === base)) {
    return base;
  }
  const parent = basename(dirname(path));
  const qualified = parent.length === 0 ? base : `${parent}/${base}`;
  if (!kept.some((space) => space.name === qualified)) {
    return qualified;
  }
  return `${qualified} (${spaceIdFor(path).slice(0, 4)})`;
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

function pluginsFrom(
  value: unknown,
): Record<string, PluginPreference> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const out: Record<string, PluginPreference> = {};
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    if (typeof rec.enabled !== 'boolean') {
      continue;
    }
    out[name] = {
      enabled: rec.enabled,
      ...(typeof rec.approved === 'boolean' ? {approved: rec.approved} : {}),
      ...(typeof rec.fingerprint === 'string' && rec.fingerprint.length > 0
        ? {fingerprint: rec.fingerprint}
        : {}),
      ...(typeof rec.config === 'object' &&
      rec.config !== null &&
      !Array.isArray(rec.config)
        ? {config: rec.config as Record<string, unknown>}
        : {}),
    };
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function endpointsFrom(value: unknown): EndpointConfig[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: EndpointConfig[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const rawUrl = typeof rec.url === 'string' ? rec.url.trim() : '';
    if (id.length === 0 || name.length === 0 || rawUrl.length === 0 || seen.has(id)) {
      continue;
    }
    let url: string;
    try {
      url = normaliseEndpoint(rawUrl);
    } catch {
      continue;
    }
    seen.add(id);
    const maxConcurrent =
      typeof rec.maxConcurrent === 'number' && Number.isFinite(rec.maxConcurrent)
        ? Math.max(1, Math.min(8, Math.trunc(rec.maxConcurrent)))
        : 1;
    out.push({
      id,
      name,
      url,
      maxConcurrent,
      ...(typeof rec.model === 'string' && rec.model.trim().length > 0
        ? {model: rec.model.trim()}
        : {}),
      ...(typeof rec.authRef === 'string' && rec.authRef.trim().length > 0
        ? {authRef: rec.authRef.trim()}
        : {}),
      ...(typeof rec.samplingMode === 'string' && rec.samplingMode.trim().length > 0
        ? {samplingMode: rec.samplingMode.trim()}
        : {}),
    });
  }
  return out;
}

function slugEndpointId(name: string, existing: readonly EndpointConfig[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-|-$/gu, '')
      .slice(0, 24) || 'endpoint';
  if (!existing.some((ep) => ep.id === base)) {
    return base;
  }
  for (let idx = 2; idx < 100; idx += 1) {
    const candidate = `${base}-${String(idx)}`;
    if (!existing.some((ep) => ep.id === candidate)) {
      return candidate;
    }
  }
  return `${base}-${createHash('sha256').update(name + String(Date.now())).digest('hex').slice(0, 6)}`;
}

function channelsFrom(value: unknown): ChannelBinding[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out: ChannelBinding[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const channelType = typeof rec.channelType === 'string' ? rec.channelType.trim() : '';
    const targetKind = rec.targetKind === 'room' ? 'room' : rec.targetKind === 'bot' ? 'bot' : undefined;
    const targetId = typeof rec.targetId === 'string' ? rec.targetId.trim() : '';
    if (
      id.length === 0 ||
      channelType.length === 0 ||
      targetKind === undefined ||
      targetId.length === 0 ||
      seen.has(id)
    ) {
      continue;
    }
    seen.add(id);
    const allowedSenderIds = Array.isArray(rec.allowedSenderIds)
      ? rec.allowedSenderIds
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim())
      : [];
    const allowedChannelIds = Array.isArray(rec.allowedChannelIds)
      ? rec.allowedChannelIds
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim())
      : undefined;
    out.push({
      id,
      channelType,
      targetKind,
      targetId,
      allowedSenderIds,
      ...(typeof rec.spaceId === 'string' && rec.spaceId.trim().length > 0
        ? {spaceId: rec.spaceId.trim()}
        : {}),
      ...(allowedChannelIds !== undefined && allowedChannelIds.length > 0
        ? {allowedChannelIds}
        : {}),
    });
  }
  return out.length === 0 ? undefined : out;
}
