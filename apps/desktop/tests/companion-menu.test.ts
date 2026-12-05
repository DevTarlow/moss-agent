/**
 * The moss's menu.
 *
 * The entries are data, so they are asserted as data: the companion-first
 * commands, the folder picker with the current one ticked, the search route, and
 * Quit last. A menu is one of the few places where the wrong order is not
 * cosmetic — a folder picker below Quit reads as part of leaving.
 *
 * The old menu led with **Open workspace**, which opened the 1,180-pixel
 * workbench. That window is deleted, so the first question is whether the moss is
 * on screen; the failure this guards is the workbench quietly returning as a menu
 * entry nobody thought to remove.
 */
import {describe, expect, it} from 'vitest';

import {companionMenu} from '../src/main/companion-menu.js';

function menu(overrides: Partial<Parameters<typeof companionMenu>[0]> = {}) {
  return companionMenu({
    spaces: [
      {id: 'a', name: 'project'},
      {id: 'b', name: 'notes'},
    ],
    activeWorkspaceId: 'b',
    visible: true,
    startAtLogin: false,
    ...overrides,
  });
}

describe('the companion menu', () => {
  it('leads with the moss, then the folder, search, settings, login and quit', () => {
    expect(menu().map((item) => item.id ?? item.label ?? item.type)).toEqual([
      'toggle-companion',
      'Switch Folder (Space)…',
      'search',
      'settings',
      'separator',
      'start-at-login',
      'separator',
      'quit',
    ]);
  });

  it('names the toggle for what it will do', () => {
    expect(
      menu({visible: true}).find((item) => item.id === 'toggle-companion')
        ?.label,
    ).toBe('Hide Marimo');
    expect(
      menu({visible: false}).find((item) => item.id === 'toggle-companion')
        ?.label,
    ).toBe('Show Marimo');
  });

  it('offers the folders, the current one ticked, and a way to add one', () => {
    const switcher = menu().find(
      (item) => item.label === 'Switch Folder (Space)…',
    );
    expect(switcher?.submenu?.map((item) => item.label)).toEqual([
      'project',
      'notes',
      'Open another folder…',
    ]);
    expect(switcher?.submenu?.[1]?.checked).toBe(true);
    expect(switcher?.submenu?.[1]?.radio).toBe(true);
    expect(switcher?.submenu?.[0]?.checked).toBe(false);
    expect(switcher?.submenu?.[2]?.id).toBe('add-space');
  });

  it('says there is nothing to switch to rather than offering an empty menu', () => {
    const switcher = menu({spaces: [], activeWorkspaceId: null}).find(
      (item) => item.label === 'Switch Folder (Space)…',
    );
    expect(switcher?.submenu).toEqual([
      {label: 'No Spaces yet', enabled: false},
      {id: 'add-space', label: 'Open another folder…'},
    ]);
  });

  it('shows the login setting as a switch, not a route', () => {
    const login = menu({startAtLogin: true}).find(
      (item) => item.id === 'start-at-login',
    );
    expect(login?.checked).toBe(true);
    expect(login?.radio).toBeUndefined();
  });

  it('offers no workbench entry at all', () => {
    const items = menu();
    expect(items.some((item) => item.id === 'workspace')).toBe(false);
    expect(items.some((item) => item.label === 'Open workspace')).toBe(false);
    expect(items.some((item) => item.id === 'hide')).toBe(false);
  });
});
