import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  deleteFileTool,
  editFileTool,
  moveFileTool,
  writeFileTool,
} from './core-tools.js';
import {describeGate} from './gate.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.moss-gate-'));
});

afterEach(async () => {
  await rm(root, {recursive: true, force: true});
});

describe('what the card says about an edit', () => {
  it('shows the text going and the text arriving', async () => {
    /*
     * The tool the model actually uses to change a file used to ask for approval with
     * the sentence "edit_file would change something in the Space" — no file, no
     * change, nothing to decide with. Both sides come from the call's arguments, so
     * the card cannot fail to draw.
     */
    const described = await describeGate(
      editFileTool,
      {path: 'saga.md', find: '  - duty: nobody', replace: '  - duty: tarlow'},
      root,
    );
    expect(described.hint).toContain('changes part of saga.md');
    expect(described.preview).toEqual({
      beforeLabel: 'now',
      before: '  - duty: nobody',
      afterLabel: 'after',
      after: '  - duty: tarlow',
      note: '1 line becoming 1',
    });
  });

  it('says how many lines become how many, and shows nothing for a deletion', async () => {
    const described = await describeGate(
      editFileTool,
      {path: 'notes.txt', find: 'a\nb\n', replace: ''},
      root,
    );
    expect(described.preview?.after).toBeUndefined();
    expect(described.preview?.note).toBe('2 lines becoming 0');
  });

  it('cuts a long side visibly rather than sending it whole', async () => {
    const long = Array.from({length: 40}, (_, index) => `line ${String(index)}`);
    const described = await describeGate(
      editFileTool,
      {path: 'notes.txt', find: long.join('\n'), replace: 'one line'},
      root,
    );
    const before = described.preview?.before ?? '';
    expect(before).toContain('line 7');
    expect(before).not.toContain('line 8');
    expect(before.endsWith('…')).toBe(true);
  });
});

describe('what the card says about a whole file', () => {
  it('shows what a delete takes away, and what it weighs', async () => {
    await writeFile(join(root, 'notes.txt'), 'line one\nline two\n');
    const described = await describeGate(deleteFileTool, {path: 'notes.txt'}, root);
    expect(described.hint).toContain('There is no bin');
    expect(described.preview).toEqual({
      beforeLabel: 'you have now',
      before: 'line one\nline two',
      note: '18 bytes',
    });
  });

  it('shows a replacement as the file now against the file after', async () => {
    await writeFile(join(root, 'notes.txt'), 'the old text\n');
    const described = await describeGate(
      writeFileTool,
      {path: 'notes.txt', content: 'the new text\n'},
      root,
    );
    expect(described.hint).toContain('replaces everything in notes.txt');
    expect(described.preview?.before).toBe('the old text');
    expect(described.preview?.after).toBe('the new text');
    expect(described.preview?.note).toBe('13 bytes becoming 13 bytes');
  });

  it('shows a new file as one side, because nothing is being lost', async () => {
    const described = await describeGate(
      writeFileTool,
      {path: 'fresh.txt', content: 'hello\n'},
      root,
    );
    expect(described.hint).toContain('creates fresh.txt');
    expect(described.preview?.before).toBeUndefined();
    expect(described.preview?.afterLabel).toBe('the new file');
  });

  it('shows what a move would overwrite, and nothing when it overwrites nothing', async () => {
    const free = await describeGate(
      moveFileTool,
      {path: 'a.txt', to: 'b.txt'},
      root,
    );
    expect(free.hint).toBe('This moves a.txt to b.txt.');
    expect(free.preview).toBeUndefined();

    await writeFile(join(root, 'b.txt'), 'occupied\n');
    const taken = await describeGate(
      moveFileTool,
      {path: 'a.txt', to: 'b.txt'},
      root,
    );
    expect(taken.hint).toContain('replacing what is there');
    expect(taken.preview?.before).toBe('occupied');
  });
});

describe('what the card refuses to do', () => {
  it('never fails because the file has gone', async () => {
    // A card that cannot draw is a worse question than no card: the gate has already
    // been decided, so the only thing left to get wrong is the explanation.
    const described = await describeGate(deleteFileTool, {path: 'gone.txt'}, root);
    expect(described.hint).toContain('deletes gone.txt for good');
    expect(described.preview).toBeUndefined();
  });

  it('does not read outside the Space to show somebody what is there', async () => {
    const described = await describeGate(
      deleteFileTool,
      {path: '../outside.txt'},
      root,
    );
    expect(described.hint).toContain('deletes ../outside.txt for good');
    expect(described.preview).toBeUndefined();
  });

  it('says nothing about a picture, rather than showing its bytes as text', async () => {
    await writeFile(join(root, 'shot.png'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    const described = await describeGate(deleteFileTool, {path: 'shot.png'}, root);
    expect(described.preview?.before).toBeUndefined();
    expect(described.preview?.note).toBe('4 bytes');
  });

  it('falls back to one vague sentence for a tool it does not know', async () => {
    const described = await describeGate(
      {...deleteFileTool, name: 'some_future_tool'},
      {path: 'notes.txt'},
      root,
    );
    expect(described.hint).toBe(
      'some_future_tool would change something in the Space.',
    );
    expect(described.preview).toBeUndefined();
  });
});
