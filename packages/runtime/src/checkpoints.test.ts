/**
 * Checkpoints: what a turn copies, and what its undo will and will not touch.
 *
 * The store is written to a throwaway directory under the working one, the way
 * every filesystem test in this repo is: `/tmp` is refused by the house rule
 * because a test that shares it with the machine is a test that flakes.
 */
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {CheckpointStore} from './checkpoints.js';

const SESSION = 'session-1';
const TURN = 'turn-1';

describe('CheckpointStore', () => {
  let root: string;
  let space: string;

  beforeEach(async () => {
    root = await mkdtemp(join(process.cwd(), '.marimo-checkpoints-'));
    space = join(root, 'space');
    await mkdir(space, {recursive: true});
  });

  afterEach(async () => {
    await rm(root, {recursive: true, force: true, maxRetries: 5});
  });

  function store(): CheckpointStore {
    return new CheckpointStore({root: join(root, 'store')});
  }

  function writer(instance: CheckpointStore, turnId = TURN) {
    return instance.writerFor({
      sessionId: SESSION,
      turnId,
      profileId: 'writer',
      workspaceRoot: space,
    });
  }

  async function read(path: string): Promise<string> {
    return await readFile(join(space, path), 'utf8');
  }

  it('puts back a file a write replaced', async () => {
    await writeFile(join(space, 'notes.md'), 'old\n', 'utf8');
    const checkpoints = store();
    await writer(checkpoints).capture({
      action: 'write',
      path: 'notes.md',
      content: 'new\n',
    });
    await writeFile(join(space, 'notes.md'), 'new\n', 'utf8');

    const result = await checkpoints.undo(SESSION, TURN, space);

    expect(result.restored).toEqual(['notes.md']);
    expect(result.skipped).toEqual([]);
    expect(await read('notes.md')).toBe('old\n');
  });

  it('deletes a file the turn created', async () => {
    const checkpoints = store();
    await writer(checkpoints).capture({
      action: 'write',
      path: 'fresh.md',
      content: 'hello\n',
    });
    await writeFile(join(space, 'fresh.md'), 'hello\n', 'utf8');

    const result = await checkpoints.undo(SESSION, TURN, space);

    expect(result.restored).toEqual(['fresh.md']);
    await expect(stat(join(space, 'fresh.md'))).rejects.toThrow();
  });

  it('puts back a deleted file', async () => {
    await writeFile(join(space, 'gone.md'), 'body\n', 'utf8');
    const checkpoints = store();
    await writer(checkpoints).capture({action: 'delete', path: 'gone.md'});
    await rm(join(space, 'gone.md'));

    await checkpoints.undo(SESSION, TURN, space);

    expect(await read('gone.md')).toBe('body\n');
  });

  it('moves a file back, and restores what it replaced', async () => {
    await writeFile(join(space, 'a.md'), 'A\n', 'utf8');
    await writeFile(join(space, 'b.md'), 'B\n', 'utf8');
    const checkpoints = store();
    await writer(checkpoints).capture({
      action: 'move',
      path: 'a.md',
      to: 'b.md',
    });
    // What move_file does when it replaces an existing destination.
    await writeFile(join(space, 'b.md'), 'A\n', 'utf8');
    await rm(join(space, 'a.md'));

    const result = await checkpoints.undo(SESSION, TURN, space);

    expect(result.restored).toEqual(['a.md']);
    expect(await read('a.md')).toBe('A\n');
    expect(await read('b.md')).toBe('B\n');
  });

  it('leaves alone a file that changed after the turn', async () => {
    await writeFile(join(space, 'notes.md'), 'old\n', 'utf8');
    const checkpoints = store();
    await writer(checkpoints).capture({
      action: 'write',
      path: 'notes.md',
      content: 'new\n',
    });
    await writeFile(join(space, 'notes.md'), 'edited by hand\n', 'utf8');

    const result = await checkpoints.undo(SESSION, TURN, space);

    expect(result.restored).toEqual([]);
    expect(result.skipped).toEqual([
      {path: 'notes.md', reason: 'It has changed since this turn.'},
    ]);
    expect(await read('notes.md')).toBe('edited by hand\n');
  });

  it('refuses a second undo', async () => {
    await writeFile(join(space, 'notes.md'), 'old\n', 'utf8');
    const checkpoints = store();
    await writer(checkpoints).capture({
      action: 'write',
      path: 'notes.md',
      content: 'new\n',
    });
    await writeFile(join(space, 'notes.md'), 'new\n', 'utf8');
    await checkpoints.undo(SESSION, TURN, space);

    await expect(checkpoints.undo(SESSION, TURN, space)).rejects.toThrow(
      'already been undone',
    );
  });

  it('swallows a path that leaves the folder rather than failing the tool', async () => {
    const checkpoints = store();
    await writer(checkpoints).capture({action: 'delete', path: '../outside.md'});

    expect(await checkpoints.turnsForSession(SESSION, space)).toEqual([]);
  });

  it('lists the turns with what each one changed, and notes a command', async () => {
    await writeFile(join(space, 'notes.md'), 'old\n', 'utf8');
    const checkpoints = store();
    const first = writer(checkpoints, 'turn-1');
    await first.capture({action: 'write', path: 'notes.md', content: 'new\n'});
    await first.noteCommand('ls -la');

    const turns = await checkpoints.turnsForSession(SESSION, space);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      turnId: 'turn-1',
      canUndo: true,
      ranCommand: true,
      files: [{path: 'notes.md', action: 'write', restorable: true}],
    });
  });

  it('names a file too large to copy as the reason the turn cannot be undone', async () => {
    await writeFile(
      join(space, 'big.bin'),
      Buffer.alloc(8 * 1024 * 1024 + 1, 'a'),
    );
    const checkpoints = store();
    await writer(checkpoints).capture({
      action: 'write',
      path: 'big.bin',
      content: 'new\n',
    });

    const turns = await checkpoints.turnsForSession(SESSION, space);
    expect(turns[0]).toMatchObject({
      turnId: TURN,
      canUndo: false,
      skipped: 'too-large',
      files: [{path: 'big.bin', action: 'write', restorable: false}],
    });
  });

  it('keeps the last twenty turns and forgets the oldest', async () => {
    const checkpoints = store();
    for (let index = 0; index < 21; index += 1) {
      await writer(checkpoints, `turn-${String(index)}`).capture({
        action: 'write',
        path: `file-${String(index)}.md`,
        content: 'x',
      });
    }
    const turns = await checkpoints.turnsForSession(SESSION, space);
    expect(turns).toHaveLength(20);
    // The first turn is gone; the newest is still listed.
    expect(turns.some((turn) => turn.turnId === 'turn-0')).toBe(false);
    expect(turns.some((turn) => turn.turnId === 'turn-20')).toBe(true);
  });

  it('forgets a conversation when it is deleted', async () => {
    const checkpoints = store();
    await writer(checkpoints).capture({
      action: 'delete',
      path: 'gone.md',
    });
    await checkpoints.forgetSession(SESSION);
    expect(await checkpoints.turnsForSession(SESSION, space)).toEqual([]);
  });
});
