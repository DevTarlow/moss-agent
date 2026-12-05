/**
 * The first run, as source.
 *
 * There is no DOM test environment in this package, so the shape that matters is
 * asserted against the rendered source — the same trick `pet-layout.test.ts`
 * uses. The question this guards is not layout: it is that the folder step is
 * gone, because a first run that asks where to work is the Space feature coming
 * back through the one screen nobody re-checked.
 */
import {readFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {describe, expect, it} from 'vitest';

const appRoot = dirname(dirname(fileURLToPath(import.meta.url)));

async function read(path: string): Promise<string> {
  return await readFile(join(appRoot, 'src', 'renderer', path), 'utf8');
}

describe('the first run', () => {
  it('asks about the model server and access, never about a folder', async () => {
    const setup = await read('components/Setup.tsx');
    expect(setup).toContain("type Stage = 'server' | 'access' | 'finish'");
    expect(setup).not.toContain("'space'");
    expect(setup).not.toContain('workspaces');
    expect(setup).not.toContain('Choose a folder');
    expect(setup).toContain('Start chatting');
  });

  it('does not list or load folders from the splash window', async () => {
    const splash = await read('splash.tsx');
    expect(splash).not.toContain('workspaces.');
    expect(splash).not.toContain('activeWorkspaceId');
    expect(splash).toContain('Two questions');
  });
});
