import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {PluginHost} from './kernel.js';
import {
  discoverPluginsIn,
  loadPluginModule,
  pluginApprovalMatches,
  pluginApprovalState,
  pluginPreferenceKey,
} from './loader.js';

const temps: string[] = [];

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir !== undefined) {
      await rm(dir, {recursive: true, force: true});
    }
  }
});

describe('Plugin discovery and loading', () => {
  it('discovers valid manifests, quarantines space plugins, rejects path escape, and loads ESM', async () => {
    const root = await mkdtemp(join(tmpdir(), 'moss-plugins-'));
    temps.push(root);

    const goodDir = join(root, 'hello');
    await mkdir(goodDir, {recursive: true});
    await writeFile(
      join(goodDir, 'moss-plugin.json'),
      JSON.stringify({
        name: 'hello-plugin',
        version: '0.1.0',
        description: 'Adds a prompt note',
        main: './index.mjs',
      }),
      'utf8',
    );
    await writeFile(
      join(goodDir, 'index.mjs'),
      `export default {
        name: 'hello-plugin',
        apply(ctx) {
          ctx.contributePrompt(() => 'Hello from dynamic plugin!');
        }
      };\n`,
      'utf8',
    );

    const escapeDir = join(root, 'bad');
    await mkdir(escapeDir, {recursive: true});
    await writeFile(
      join(escapeDir, 'moss-plugin.json'),
      JSON.stringify({name: 'escape', main: '../../evil.mjs'}),
      'utf8',
    );

    const discovered = await discoverPluginsIn(root, 'space');
    expect(discovered).toHaveLength(2);

    const bad = discovered.find((p) => p.name === 'escape');
    expect(bad?.manifestError).toContain('stay inside its own folder');

    const good = discovered.find((p) => p.name === 'hello-plugin');
    expect(good?.requiresApproval).toBe(true);
    expect(good?.manifestError).toBeUndefined();
    expect(good?.entryHash).toMatch(/^[0-9a-f]{64}$/);

    const loaded = await loadPluginModule(good!);
    const host = new PluginHost();
    const status = await host.mount(loaded);
    expect(status.state).toBe('active');
    expect(await host.promptSections({})).toEqual(['Hello from dynamic plugin!']);
  });


  it('keys same-name plugins by path and invalidates approval when the entry changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'moss-plugin-hash-'));
    temps.push(root);
    const make = async (folder: string, source: string) => {
      const dir = join(root, folder);
      await mkdir(dir, {recursive: true});
      await writeFile(
        join(dir, 'moss-plugin.json'),
        JSON.stringify({name: 'shared-name', main: './index.mjs'}),
        'utf8',
      );
      await writeFile(join(dir, 'index.mjs'), source, 'utf8');
      return dir;
    };
    const first = await make('space-one', 'export default {name: "shared-name", apply() {}};\n');
    await make('space-two', 'export default {name: "shared-name", apply() {}};\n');

    const discovered = await discoverPluginsIn(root, 'space');
    const one = discovered.find((p) =>
      p.entryPath?.includes('space-one'),
    )!;
    const two = discovered.find((p) =>
      p.entryPath?.includes('space-two'),
    )!;
    expect(one.name).toBe(two.name);
    expect(pluginPreferenceKey(one)).not.toBe(pluginPreferenceKey(two));

    // Approval is looked up by path, so one Space's preference cannot answer for the other.
    const prefs = {
      [pluginPreferenceKey(one)]: {approved: true, fingerprint: one.entryHash},
    };
    expect(
      pluginApprovalMatches(one, prefs[pluginPreferenceKey(one)]),
    ).toBe(true);
    expect(
      pluginApprovalMatches(two, prefs[pluginPreferenceKey(two)]),
    ).toBe(false);
    expect(
      pluginApprovalState(two, prefs[pluginPreferenceKey(two)]),
    ).toBe('unapproved');

    // Editing the entry file changes the hash, so the old approval no longer matches.
    await writeFile(
      join(first, 'index.mjs'),
      'export default {name: "shared-name", apply() { console.log("changed"); }};\n',
      'utf8',
    );
    const edited = (await discoverPluginsIn(root, 'space')).find((p) =>
      p.entryPath?.includes('space-one'),
    )!;
    expect(edited.entryHash).not.toBe(one.entryHash);
    expect(
      pluginApprovalMatches(edited, prefs[pluginPreferenceKey(edited)]),
    ).toBe(false);
    expect(
      pluginApprovalState(edited, prefs[pluginPreferenceKey(edited)]),
    ).toBe('modified');
  });
});
