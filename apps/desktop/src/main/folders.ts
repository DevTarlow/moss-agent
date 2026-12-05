/**
 * The native folder picker for Spaces, in one place.
 *
 * Two callers need it: the window's `workspaces.add` (the Space card's **Load a
 * space…**, the first run's **Choose a folder…**) and the moss's and tray's
 * **Open another folder…**, which is a main-process command with no window to
 * route the call through. Two copies of a dialog are two places for the button
 * label, the title and the parent window to drift.
 *
 * A cancelled dialog answers `undefined`, which is an answer rather than a
 * failure: the person decided not to load a folder.
 */
import {BrowserWindow, dialog} from 'electron';
import type {OpenDialogOptions} from 'electron';

export async function pickSpaceFolder(
  startAt: string,
): Promise<string | undefined> {
  const options: OpenDialogOptions = {
    title: 'Choose a space to work in',
    buttonLabel: 'Use this space',
    properties: ['openDirectory'],
    defaultPath: startAt,
  };
  /*
   * Parented to the focused window when there is one, so the dialog is modal to
   * the Settings window or the moss rather than loose on the desktop.
   */
  const parent = BrowserWindow.getFocusedWindow();
  const result =
    parent === null
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(parent, options);
  return result.canceled ? undefined : result.filePaths[0];
}
