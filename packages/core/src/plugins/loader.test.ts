import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {PluginHost} from './kernel.js';
import {discoverPluginsIn, loadPluginModule} from './loader.js';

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

    const loaded = await loadPluginModule(good!);
    const host = new PluginHost();
    const status = await host.mount(loaded);
    expect(status.state).toBe('active');
    expect(await host.promptSections({})).toEqual(['Hello from dynamic plugin!']);
  });
});
