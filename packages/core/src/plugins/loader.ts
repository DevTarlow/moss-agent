/**
 * Plugin discovery and safe ESM loading.
 *
 * Plugins can live in two places on disk:
 * - User plugins: `<dataDir>/plugins/<folder>/moss-plugin.json`
 * - Space-local plugins: `<space>/.agents/plugins/<folder>/moss-plugin.json`
 *
 * Space-local plugins are ALWAYS quarantined (`requiresApproval: true`) until the
 * person explicitly approves and enables them in Settings — opening a folder must
 * never execute arbitrary code automatically.
 */
import {createHash} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import {join, resolve, relative} from 'node:path';
import {pathToFileURL} from 'node:url';

import {z} from 'zod';

import type {MossPlugin} from './kernel.js';

export type PluginOrigin = 'builtin' | 'user' | 'space';

export const pluginManifestSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]*$/u, 'Plugin name must be lowercase slug.'),
  version: z.string().min(1).optional(),
  description: z.string().max(240).optional(),
  /** Relative ESM entry file inside the plugin directory, e.g. `./index.mjs`. */
  main: z.string().min(1),
});

export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export interface DiscoveredPlugin {
  name: string;
  version?: string;
  description?: string;
  origin: PluginOrigin;
  /** Absolute path to the plugin entry file (absent for built-ins). */
  entryPath?: string;
  /** SHA-256 of the entry file's exact bytes; approval is tied to this content. */
  entryHash?: string;
  /** True for space-local plugins until explicitly approved by the user. */
  requiresApproval: boolean;
  /** Set if the manifest itself failed validation. */
  manifestError?: string;
}

/**
 * The identity a plugin's preference is stored under.
 *
 * Built-ins use their name because there is exactly one of each. Discovered plugins
 * use the absolute entry path, so two Spaces with the same plugin name are two rows
 * with two approvals instead of one approval shared by whichever loaded first.
 */
export function pluginPreferenceKey(
  plugin: Pick<DiscoveredPlugin, 'name' | 'entryPath'>,
): string {
  return plugin.entryPath ?? plugin.name;
}

export type PluginApprovalState =
  | 'not-required'
  | 'approved'
  | 'unapproved'
  | 'modified';

/**
 * Why a plugin's stored approval does or does not cover its current entry file.
 *
 * `modified` is separate from `unapproved` because an edit to a plugin somebody
 * already approved is not a new folder. Settings needs to say the entry file
 * changed and ask for re-approval instead of showing the first-time Approve label
 * while local plugin iteration silently stops the plugin.
 */
export function pluginApprovalState(
  plugin: Pick<DiscoveredPlugin, 'requiresApproval' | 'entryHash'>,
  pref: {approved?: boolean; fingerprint?: string} | undefined,
): PluginApprovalState {
  if (!plugin.requiresApproval) {
    return 'not-required';
  }
  if (pref?.approved !== true) {
    return 'unapproved';
  }
  if (plugin.entryHash !== undefined && pref.fingerprint === plugin.entryHash) {
    return 'approved';
  }
  return 'modified';
}

/**
 * Whether a discovered plugin may run under a stored preference.
 *
 * Space-local plugins need an explicit approval, and that approval is valid only for
 * the entry file content that was approved. Editing the file changes the hash and
 * forces the person to approve what is now there. User plugins are not quarantined.
 */
export function pluginApprovalMatches(
  plugin: Pick<DiscoveredPlugin, 'requiresApproval' | 'entryHash'>,
  pref: {approved?: boolean; fingerprint?: string} | undefined,
): boolean {
  return pluginApprovalState(plugin, pref) === 'approved';
}

/**
 * Scans a plugins directory (`<dataDir>/plugins` or `<space>/.agents/plugins`)
 * for valid `moss-plugin.json` manifests without executing any code yet.
 */
export async function discoverPluginsIn(
  root: string,
  origin: 'user' | 'space',
): Promise<DiscoveredPlugin[]> {
  let entries;
  try {
    entries = await readdir(root, {withFileTypes: true});
  } catch {
    return [];
  }

  const found: DiscoveredPlugin[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dir = join(root, entry.name);
    const manifestPath = join(dir, 'moss-plugin.json');
    let raw: string;
    try {
      raw = await readFile(manifestPath, 'utf8');
    } catch {
      continue;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      found.push({
        name: entry.name,
        origin,
        requiresApproval: origin === 'space',
        manifestError: 'moss-plugin.json is not valid JSON.',
      });
      continue;
    }

    const parsed = pluginManifestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      found.push({
        name: entry.name,
        origin,
        requiresApproval: origin === 'space',
        manifestError:
          issue === undefined
            ? 'Invalid moss-plugin.json.'
            : `${issue.path.join('.') || 'manifest'}: ${issue.message}`,
      });
      continue;
    }

    const entryPath = resolve(dir, parsed.data.main);
    const rel = relative(dir, entryPath);
    if (rel.startsWith('..') || rel.length === 0) {
      found.push({
        name: parsed.data.name,
        origin,
        requiresApproval: origin === 'space',
        manifestError: 'Plugin `main` path must stay inside its own folder.',
      });
      continue;
    }

    let entryHash: string;
    try {
      const entrySource = await readFile(entryPath);
      entryHash = createHash('sha256').update(entrySource).digest('hex');
    } catch {
      found.push({
        name: parsed.data.name,
        origin,
        requiresApproval: origin === 'space',
        manifestError: 'Plugin entry file could not be read.',
      });
      continue;
    }

    found.push({
      name: parsed.data.name,
      ...(parsed.data.version === undefined
        ? {}
        : {version: parsed.data.version}),
      ...(parsed.data.description === undefined
        ? {}
        : {description: parsed.data.description}),
      origin,
      entryPath,
      entryHash,
      requiresApproval: origin === 'space',
    });
  }

  return found.sort((a, b) => a.name.localeCompare(b.name));
}

let loadGeneration = 0;

/**
 * Dynamically imports a discovered ESM plugin module and validates its `MossPlugin`
 * contract (`name` + `apply` function).
 */
export async function loadPluginModule(
  discovered: DiscoveredPlugin,
): Promise<MossPlugin> {
  if (discovered.entryPath === undefined) {
    throw new Error(`Plugin "${discovered.name}" has no entry file to load.`);
  }
  loadGeneration += 1;
  const href = `${pathToFileURL(discovered.entryPath).href}?v=${String(loadGeneration)}`;
  const mod = (await import(href)) as {
    default?: unknown;
    plugin?: unknown;
    apply?: unknown;
    name?: unknown;
    inject?: unknown;
  };

  const candidate =
    mod.default !== undefined
      ? mod.default
      : mod.plugin !== undefined
        ? mod.plugin
        : typeof mod.apply === 'function'
          ? {
              name: typeof mod.name === 'string' ? mod.name : discovered.name,
              inject: Array.isArray(mod.inject) ? mod.inject : undefined,
              apply: mod.apply,
            }
          : undefined;

  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    typeof (candidate as {apply?: unknown}).apply !== 'function'
  ) {
    throw new Error(
      `Plugin "${discovered.name}" must export an object with an apply(ctx, config) function.`,
    );
  }

  const typed = candidate as MossPlugin;
  return {
    name: discovered.name,
    ...(discovered.version === undefined ? {} : {version: discovered.version}),
    ...(discovered.description === undefined
      ? {}
      : {description: discovered.description}),
    ...(typed.inject === undefined ? {} : {inject: typed.inject}),
    apply: typed.apply.bind(typed),
  };
}
