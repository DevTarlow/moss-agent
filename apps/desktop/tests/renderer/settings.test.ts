import {describe, expect, it} from 'vitest';

import type {BotProfile} from '@moss/core';
import {
  botsUsingPlugin,
  pluginActionLabel,
  pluginModifiedNotice,
} from '../../src/renderer/SettingsCard';

const bot = (id: string, enabledPlugins: string[]): BotProfile => ({
  id,
  name: id,
  role: '',
  avatar: {glyph: id.slice(0, 1).toUpperCase(), color: 'moss'},
  instructions: '',
  isMain: id === 'moss',
  permissionPreset: 'ask-writes',
  enabledPlugins,
});

describe('Settings plugin bot counts', () => {
  it('counts the bots whose own allowlist contains the plugin', () => {
    const bots = [
      bot('moss', ['plugin-team', 'plugin-shell']),
      bot('ada', ['plugin-team']),
    ];
    expect(botsUsingPlugin(bots, 'plugin-shell')).toBe(1);
    expect(botsUsingPlugin(bots, 'plugin-web')).toBe(0);
  });
});

describe('Settings plugin approval prompts', () => {
  it('names re-approval when an approved entry file changed', () => {
    const modified = {
      enabled: true,
      approved: false,
      requiresApproval: true,
      modified: true,
    };
    expect(pluginModifiedNotice(modified)).toBe(
      'Plugin modified — re-approve to run the edited entry file.',
    );
    expect(pluginActionLabel(modified)).toBe('Re-approve & enable');

    expect(
      pluginModifiedNotice({modified: false}),
    ).toBeUndefined();
    expect(
      pluginActionLabel({
        enabled: false,
        approved: false,
        requiresApproval: true,
        modified: false,
      }),
    ).toBe('Approve & enable');
    expect(
      pluginActionLabel({
        enabled: true,
        approved: true,
        requiresApproval: true,
        modified: false,
      }),
    ).toBe('Disable');
  });
});
