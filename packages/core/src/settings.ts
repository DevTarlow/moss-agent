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

export const SETTINGS_VERSION = 1;

export interface Settings {
  version: number;
  /** Where a turn is sent, normalised. */
  modelUrl: string;
  /** The folder the file tools are confined to. Absent means no Space yet. */
  spaceRoot?: string;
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
      this.cached = {
        version: SETTINGS_VERSION,
        modelUrl,
        ...(typeof parsed.spaceRoot === 'string' && parsed.spaceRoot.length > 0
          ? {spaceRoot: parsed.spaceRoot}
          : {}),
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
    };
    await mkdir(this.root, {recursive: true});
    await writeFile(this.path(), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    this.cached = next;
    return next;
  }
}
