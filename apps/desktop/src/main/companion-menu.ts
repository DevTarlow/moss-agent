/**
 * The moss's menu, as data.
 *
 * The same shape as the tray's, and for the same reason: a menu is the one part
 * of an app whose entries people notice when they are wrong, and the entries can
 * be asserted without an Electron process. Building the real `Menu` is the only
 * part that needs one.
 *
 * The four questions a floating assistant is asked are where the workspace is,
 * how it is configured, which Space it works in, and how to make it go away.
 * "Quit" is last and always present, because the moss is often the only surface
 * on screen.
 */
import {PRODUCT_NAME} from '../shared/product.js';

export interface CompanionMenuSpace {
  id: string;
  name: string;
}

export interface CompanionMenuState {
  spaces: readonly CompanionMenuSpace[];
  activeWorkspaceId: string | null;
}

export interface CompanionMenuItem {
  /** Absent for a separator. */
  id?: string;
  label?: string;
  type?: 'separator';
  checked?: boolean;
  enabled?: boolean;
  submenu?: CompanionMenuItem[];
}

export function companionMenu(
  state: CompanionMenuState,
): CompanionMenuItem[] {
  return [
    {id: 'workspace', label: 'Open workspace'},
    {id: 'settings', label: 'Settings…'},
    {type: 'separator'},
    {
      label: 'Switch Space',
      submenu:
        state.spaces.length === 0
          ? [{label: 'No Spaces yet', enabled: false}]
          : state.spaces.map((space) => ({
              id: `space:${space.id}`,
              label: space.name,
              checked: space.id === state.activeWorkspaceId,
            })),
    },
    {type: 'separator'},
    {id: 'hide', label: 'Hide companion'},
    {id: 'quit', label: `Quit ${PRODUCT_NAME}`},
  ];
}
