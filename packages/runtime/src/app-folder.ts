/**
 * The one folder Marimo Bot works in.
 *
 * The app owns it, the person can open it like any other folder, and every turn
 * is confined to it. `paths.appFolder` answers where it is; this module is the
 * one action on it — making sure it exists before a tool is asked to read or
 * write there.
 *
 * The failure is a sentence rather than a fallback. A missing home directory, a
 * read-only one, or a file already sitting on the name all mean the bot has
 * nowhere to work; silently moving to the home directory would confine it to
 * everything the person owns, which is the default this folder exists to
 * replace.
 */
import {mkdir} from 'node:fs/promises';

export async function ensureAppFolder(folder: string): Promise<void> {
  try {
    await mkdir(folder, {recursive: true});
  } catch (failure) {
    const reason = failure instanceof Error ? failure.message : String(failure);
    throw new Error(
      `The folder ${folder} could not be created: ${reason}. Marimo Bot ` +
        'needs it to keep its files and notes.',
    );
  }
}
