/**
 * The moss's menu.
 *
 * The entries are data, so they are asserted as data: the three commands, the
 * Space picker with the current one ticked, and Quit last. A menu is one of the
 * few places where the wrong order is not cosmetic — a Space picker below Quit
 * reads as part of leaving.
 */
import {describe, expect, it} from 'vitest';

import {companionMenu} from '../src/main/companion-menu.js';

describe('the companion menu', () => {
  it('offers the workspace, settings, the Spaces, hiding, and quitting last', () => {
    const items = companionMenu({
      spaces: [
        {id: 'a', name: 'project'},
        {id: 'b', name: 'notes'},
      ],
      activeWorkspaceId: 'b',
    });

    expect(items.map((item) => item.id ?? item.label ?? item.type)).toEqual([
      'workspace',
      'settings',
      'separator',
      'Switch Space',
      'separator',
      'hide',
      'quit',
    ]);
    const spaces = items.find((item) => item.label === 'Switch Space');
    expect(spaces?.submenu?.map((item) => item.label)).toEqual([
      'project',
      'notes',
    ]);
    expect(spaces?.submenu?.[1]?.checked).toBe(true);
    expect(spaces?.submenu?.[0]?.checked).toBe(false);
  });

  it('says there is nothing to switch to rather than offering an empty menu', () => {
    const items = companionMenu({spaces: [], activeWorkspaceId: null});
    const spaces = items.find((item) => item.label === 'Switch Space');
    expect(spaces?.submenu).toEqual([
      {label: 'No Spaces yet', enabled: false},
    ]);
  });
});
