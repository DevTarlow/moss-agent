/**
 * The plugin folders, read the way the guide says they are.
 *
 * One folder per plugin, each holding `plugin.json`. Nothing here executes
 * anything: the store answers "which plugins exist, and what is wrong with the
 * ones that cannot be read". A malformed plugin is *listed* with its problem
 * rather than skipped, because a person who put a folder there and cannot see
 * it has no way to fix it.
 */
import {readFile, readdir, stat} from 'node:fs/promises';
import {join} from 'node:path';

import {
  pluginManifestSchema,
  type PluginManifest,
} from '@marimo/protocol';

/** One folder, whether it is a usable plugin or a problem to show. */
export interface PluginRecord {
  /** The manifest name when it is valid, otherwise the folder's name. */
  id: string;
  /** The folder's own name, which is also the expected manifest name. */
  folder: string;
  path: string;
  manifest?: PluginManifest;
  problems: string[];
}

export class PluginStore {
  constructor(private readonly root: string) {}

  /**
   * Every folder under the plugin root.
   *
   * Dot-directories are skipped, for the same reason the skill store skips
   * them: a half-written replacement is moved to one and must not come back.
   */
  async list(): Promise<PluginRecord[]> {
    let entries;
    try {
      entries = await readdir(this.root, {withFileTypes: true});
    } catch (failure) {
      if (isMissing(failure)) {
        return [];
      }
      throw failure;
    }

    const records: PluginRecord[] = [];
    for (const entry of [...entries].sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) {
        continue;
      }
      records.push(await this.read(entry.name, join(this.root, entry.name)));
    }

    /*
     * A name is the identity: enabling one folder and silently enabling a
     * second with the same name is how a plugin would become a coin toss. Both
     * are shown, neither is loadable.
     */
    const byName = new Map<string, PluginRecord[]>();
    for (const record of records) {
      const key = record.manifest?.name ?? record.id;
      const list = byName.get(key) ?? [];
      list.push(record);
      byName.set(key, list);
    }
    for (const [name, list] of byName) {
      if (list.length > 1) {
        for (const record of list) {
          record.manifest = undefined;
          record.problems.push(
            `Another plugin folder uses the name "${name}". Rename one of them.`,
          );
        }
      }
    }
    return records;
  }

  /** One folder by its manifest name, for the add button. */
  async find(name: string): Promise<PluginRecord | undefined> {
    return (await this.list()).find((record) => record.id === name);
  }

  /** The folders of a plugin's read-only skills. */
  async skillsOf(record: PluginRecord): Promise<string[]> {
    if (record.manifest?.contributes.skills !== true) {
      return [];
    }
    const root = join(record.path, 'skills');
    let entries;
    try {
      entries = await readdir(root, {withFileTypes: true});
    } catch {
      return [];
    }
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) {
        continue;
      }
      const file = join(root, entry.name, 'SKILL.md');
      try {
        if ((await stat(file)).isFile()) {
          names.push(entry.name);
        }
      } catch {
        // A folder without a SKILL.md is not a skill; the card lists the rest.
      }
    }
    return names.sort();
  }

  private async read(folder: string, path: string): Promise<PluginRecord> {
    const file = join(path, 'plugin.json');
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      return {
        id: folder,
        folder,
        path,
        problems: ['There is no plugin.json in this folder.'],
      };
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return {
        id: folder,
        folder,
        path,
        problems: ['plugin.json is not valid JSON.'],
      };
    }

    const manifestVersion =
      typeof raw === 'object' && raw !== null
        ? (raw as {manifestVersion?: unknown}).manifestVersion
        : undefined;
    if (typeof manifestVersion === 'number' && manifestVersion > 1) {
      return {
        id: folder,
        folder,
        path,
        problems: [
          `This plugin needs a newer Marimo Bot (manifest version ${String(manifestVersion)}).`,
        ],
      };
    }

    const parsed = pluginManifestSchema.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return {
        id: folder,
        folder,
        path,
        problems: [
          first === undefined
            ? 'plugin.json is not a valid manifest.'
            : `plugin.json: ${first.path.join('.')} ${first.message}`.trim(),
        ],
      };
    }

    if (parsed.data.name !== folder) {
      return {
        id: folder,
        folder,
        path,
        manifest: parsed.data,
        problems: [
          `The folder is called "${folder}" but the manifest names "${parsed.data.name}". They have to match.`,
        ],
      };
    }

    return {
      id: parsed.data.name,
      folder,
      path,
      manifest: parsed.data,
      problems: [],
    };
  }
}

function isMissing(failure: unknown): boolean {
  return (
    typeof failure === 'object' &&
    failure !== null &&
    (failure as {code?: unknown}).code === 'ENOENT'
  );
}
