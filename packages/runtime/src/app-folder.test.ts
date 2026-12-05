/**
 * The one folder the app works in.
 *
 * Two things are worth pinning and nothing else is: the folder is created when
 * it is not there (a turn whose tools point at a missing directory can read
 * nothing), and a failure is a sentence naming the folder rather than a silent
 * fallback to the home directory — that fallback would confine the bot to
 * everything the person owns.
 */
import {mkdir, mkdtemp, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {describe, expect, it} from 'vitest';

import {ensureAppFolder} from './app-folder.js';

describe('ensureAppFolder', () => {
  it('creates the folder, levels above it included', async () => {
    const dir = await mkdtemp(join(process.cwd(), '.marimo-app-folder-'));
    try {
      const folder = join(dir, 'home', 'Marimo');
      await ensureAppFolder(folder);
      expect((await stat(folder)).isDirectory()).toBe(true);
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  });

  it('answers the same way when it is already there', async () => {
    const dir = await mkdtemp(join(process.cwd(), '.marimo-app-folder-'));
    try {
      await mkdir(join(dir, 'Marimo'));
      await expect(ensureAppFolder(join(dir, 'Marimo'))).resolves.toBeUndefined();
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  });

  it('names the folder when it cannot be created, rather than falling back', async () => {
    const dir = await mkdtemp(join(process.cwd(), '.marimo-app-folder-'));
    try {
      // A file where the folder should be: mkdir cannot replace it.
      const taken = join(dir, 'Marimo');
      await writeFile(taken, 'not a folder\n', 'utf8');
      await expect(ensureAppFolder(taken)).rejects.toThrow(
        /The folder .*could not be created/u,
      );
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  });
});
