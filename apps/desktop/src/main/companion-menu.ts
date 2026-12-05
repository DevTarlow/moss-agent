/**
 * The moss's menu, as data — and the tray's actions, from the same list.
 *
 * A menu is the one part of an app whose entries people notice when they are
 * wrong, so the entries are data: they can be asserted without an Electron
 * process, and the tray and the moss cannot drift apart because they are drawn
 * from the same function.
 *
 * **Companion-first, because the moss is the app.** The old menu's first entry
 * was "Open workspace", which materialised the 1,180-pixel workbench; the
 * workbench is gone now, so the first question a floating assistant is asked is
 * whether it is on screen at all. What follows is where it works, how to search
 * it, how to configure it, and how to leave.
 *
 * "Search Memory & Files" is here as well as on `Ctrl/Cmd+K`, because a menu is
 * what somebody who does not know the shortcut reaches for. The shortcut it
 * names is registered on the companion and the Settings window, not globally —
 * an OS-wide `Ctrl+K` would take the key from every other application on the
 * machine.
 *
 * "Quit" is last and always present: the moss is often the only surface on
 * screen, and it has no close button.
 */
import {PRODUCT_NAME} from '../shared/product.js';

export interface CompanionMenuSpace {
  id: string;
  name: string;
}

export interface CompanionMenuState {
  spaces: readonly CompanionMenuSpace[];
  activeWorkspaceId: string | null;
  /** Whether the moss is on screen, which decides the toggle's words. */
  visible: boolean;
  /** Whether the app comes back after a login, which the tray ticks. */
  startAtLogin: boolean;
}

export interface CompanionMenuItem {
  /** Absent for a separator. */
  id?: string;
  label?: string;
  type?: 'separator';
  checked?: boolean;
  /**
   * Whether `checked` is one of a set (drawn as a radio) or a switch (a
   * checkbox). The Space list is the former and Start at login the latter;
   * Electron draws the two differently, so it has to be told which.
   */
  radio?: boolean;
  enabled?: boolean;
  submenu?: CompanionMenuItem[];
}

/** The item that opens the folder picker for a new Space. */
export const ADD_SPACE_ID = 'add-space';

export function companionMenu(
  state: CompanionMenuState,
): CompanionMenuItem[] {
  const spaces =
    state.spaces.length === 0
      ? [{label: 'No Spaces yet', enabled: false}]
      : state.spaces.map((space) => ({
          id: `space:${space.id}`,
          label: space.name,
          radio: true,
          checked: space.id === state.activeWorkspaceId,
        }));

  return [
    {
      id: 'toggle-companion',
      label: state.visible ? 'Hide Marimo' : 'Show Marimo',
    },
    {
      label: 'Switch Folder (Space)…',
      submenu: [...spaces, {id: ADD_SPACE_ID, label: 'Open another folder…'}],
    },
    {id: 'search', label: 'Search Memory & Files'},
    {id: 'settings', label: 'Settings…'},
    {type: 'separator'},
    {
      id: 'start-at-login',
      label: 'Start at login',
      checked: state.startAtLogin,
    },
    {type: 'separator'},
    {id: 'quit', label: `Quit ${PRODUCT_NAME}`},
  ];
}
