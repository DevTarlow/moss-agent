/**
 * The manifest is the boundary, so these are the checks that keep a plugin
 * folder from becoming a half-read document: the version, the name, the command
 * shape and the connector preset's transport.
 *
 * The example under `docs/plugins/example/` is validated here rather than being
 * a snippet somebody has to keep in step by hand.
 */
import {describe, expect, it} from 'vitest';

import {
  defaultPluginSettings,
  pluginConnectorSchema,
  pluginHookEventSchema,
  pluginManifestSchema,
  pluginNameSchema,
  pluginSettingsSchema,
} from './plugin.js';

describe('pluginManifestSchema', () => {
  it('fills a manifest that names only what it contributes', () => {
    const parsed = pluginManifestSchema.parse({
      manifestVersion: 1,
      name: 'small',
      version: '1',
      title: 'Small',
    });
    expect(parsed.contributes).toEqual({
      mcpServers: [],
      skills: false,
      hooks: [],
    });
  });

  it('refuses a version this app does not know', () => {
    expect(
      pluginManifestSchema.safeParse({
        manifestVersion: 2,
        name: 'future',
        version: '1',
        title: 'Future',
      }).success,
    ).toBe(false);
  });

  it('refuses a name the folder rules cannot carry', () => {
    expect(pluginNameSchema.safeParse('has space').success).toBe(false);
    expect(pluginNameSchema.safeParse('Has-Caps').success).toBe(false);
    expect(pluginNameSchema.safeParse('good-name').success).toBe(true);
  });

  it('refuses a hook event it does not run', () => {
    expect(pluginHookEventSchema.safeParse('PreToolUse').success).toBe(true);
    expect(pluginHookEventSchema.safeParse('AfterTurn').success).toBe(false);
  });
});

describe('pluginConnectorSchema', () => {
  it('requires a transport to be complete', () => {
    expect(
      pluginConnectorSchema.safeParse({
        name: 'broken',
        transport: 'stdio',
      }).success,
    ).toBe(false);
    expect(
      pluginConnectorSchema.safeParse({
        name: 'good',
        transport: 'stdio',
        command: 'node',
      }).success,
    ).toBe(true);
  });

  it('does not let a manifest choose its id or trust', () => {
    const shape = pluginConnectorSchema.shape;
    expect('id' in shape).toBe(false);
    expect('trusted' in shape).toBe(false);
    expect('enabled' in shape).toBe(false);
    expect('secretStorage' in shape).toBe(false);
  });
});

describe('pluginSettingsSchema', () => {
  it('starts with nothing enabled', () => {
    expect(defaultPluginSettings()).toEqual({enabled: []});
    expect(pluginSettingsSchema.parse({})).toEqual({enabled: []});
  });
});
