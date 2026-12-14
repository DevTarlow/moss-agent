import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

import {afterEach, describe, expect, it} from 'vitest';

import {CheckpointStore, checkpointPathsFor} from './checkpoints.js';

const temps: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'moss-ckpt-'));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir !== undefined) {
      await rm(dir, {recursive: true, force: true});
    }
  }
});

describe('CheckpointStore', () => {
  it('captures and restores an edited file byte-for-byte', async () => {
    const dataDir = await makeTempDir();
    const space = await makeTempDir();
    const store = new CheckpointStore(dataDir);
    const sessionId = randomUUID();

    await writeFile(join(space, 'notes.txt'), 'original content\n', 'utf8');
    const captured = await store.capture({
      sessionId,
      callId: 'call_1',
      tool: 'edit_file',
      workspaceRoot: space,
      paths: checkpointPathsFor('edit_file', {path: 'notes.txt'}),
    });
    expect(captured?.captured).toBe(true);

    // Simulate edit
    await writeFile(join(space, 'notes.txt'), 'changed content\n', 'utf8');
    await store.recordAfter({
      sessionId,
      checkpointId: captured!.checkpointId,
      workspaceRoot: space,
    });

    const restored = await store.restore({
      sessionId,
      checkpointId: captured!.checkpointId,
      workspaceRoot: space,
    });
    expect(restored.ok).toBe(true);
    expect(await readFile(join(space, 'notes.txt'), 'utf8')).toBe(
      'original content\n',
    );
  });

  it('removes a newly created file on undo', async () => {
    const dataDir = await makeTempDir();
    const space = await makeTempDir();
    const store = new CheckpointStore(dataDir);
    const sessionId = randomUUID();

    const captured = await store.capture({
      sessionId,
      callId: 'call_2',
      tool: 'write_file',
      workspaceRoot: space,
      paths: ['fresh.txt'],
    });
    expect(captured?.captured).toBe(true);

    await writeFile(join(space, 'fresh.txt'), 'brand new\n', 'utf8');
    await store.recordAfter({
      sessionId,
      checkpointId: captured!.checkpointId,
      workspaceRoot: space,
    });

    const restored = await store.restore({
      sessionId,
      checkpointId: captured!.checkpointId,
      workspaceRoot: space,
    });
    expect(restored.ok).toBe(true);
    await expect(readFile(join(space, 'fresh.txt'), 'utf8')).rejects.toThrow();
  });

  it('detects external drift and requires force to overwrite newer edits', async () => {
    const dataDir = await makeTempDir();
    const space = await makeTempDir();
    const store = new CheckpointStore(dataDir);
    const sessionId = randomUUID();

    await writeFile(join(space, 'app.ts'), 'v1\n', 'utf8');
    const captured = await store.capture({
      sessionId,
      callId: 'call_3',
      tool: 'write_file',
      workspaceRoot: space,
      paths: ['app.ts'],
    });
    await writeFile(join(space, 'app.ts'), 'v2\n', 'utf8');
    await store.recordAfter({
      sessionId,
      checkpointId: captured!.checkpointId,
      workspaceRoot: space,
    });

    // Person edits manually after the tool call
    await writeFile(join(space, 'app.ts'), 'v3-manual\n', 'utf8');

    const refused = await store.restore({
      sessionId,
      checkpointId: captured!.checkpointId,
      workspaceRoot: space,
    });
    expect(refused.ok).toBe(false);
    expect(refused.drifted).toBe(true);

    const forced = await store.restore({
      sessionId,
      checkpointId: captured!.checkpointId,
      workspaceRoot: space,
      force: true,
    });
    expect(forced.ok).toBe(true);
    expect(await readFile(join(space, 'app.ts'), 'utf8')).toBe('v1\n');
  });

  it('captures both source and destination for move_file and ignores outside paths', async () => {
    const dataDir = await makeTempDir();
    const space = await makeTempDir();
    const store = new CheckpointStore(dataDir);
    const sessionId = randomUUID();

    expect(checkpointPathsFor('move_file', {path: 'a.txt', to: 'b.txt'})).toEqual([
      'a.txt',
      'b.txt',
    ]);

    const escaped = await store.capture({
      sessionId,
      callId: 'call_4',
      tool: 'delete_file',
      workspaceRoot: space,
      paths: ['../outside.txt'],
    });
    expect(escaped).toBeUndefined();
  });
});
