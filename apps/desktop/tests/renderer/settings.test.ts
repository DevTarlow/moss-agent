import {describe, expect, it} from 'vitest';

import type {BotProfile} from '@moss/core';
import {botsUsingPlugin} from '../../src/renderer/SettingsCard';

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
