/**
 * The moss's menu.
 *
 * The entries are data, so they are asserted as data: the companion-first
 * commands, the search route, and Quit last. A menu is one of the few places
 * where the wrong order is not cosmetic — a secondary command below Quit reads
 * as part of leaving.
 *
 * The old menu led with **Open workspace**, which opened the 1,180-pixel
 * workbench, and later offered a folder switcher. Both are gone: the first
 * question is whether the moss is on screen, and the failure this guards is a
 * deleted surface quietly returning as a menu entry nobody thought to remove.
 */
import {describe, expect, it} from 'vitest';

import {companionMenu} from '../src/main/companion-menu.js';

function menu(overrides: Partial<Parameters<typeof companionMenu>[0]> = {}) {
  return companionMenu({
    visible: true,
    startAtLogin: false,
    ...overrides,
  });
}

describe('the companion menu', () => {
  it('leads with the moss, then search, settings, login and quit', () => {
    expect(menu().map((item) => item.id ?? item.label ?? item.type)).toEqual([
      'toggle-companion',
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

  it('shows the login setting as a switch, not a route', () => {
    const login = menu({startAtLogin: true}).find(
      (item) => item.id === 'start-at-login',
    );
    expect(login?.checked).toBe(true);
  });

  it('offers no workbench or folder entry at all', () => {
    const items = menu();
    expect(items.some((item) => item.id === 'workspace')).toBe(false);
    expect(items.some((item) => item.label === 'Open workspace')).toBe(false);
    expect(items.some((item) => item.id === 'hide')).toBe(false);
    expect(items.some((item) => item.label?.includes('Folder'))).toBe(false);
    expect(items.some((item) => item.submenu !== undefined)).toBe(false);
  });
});
