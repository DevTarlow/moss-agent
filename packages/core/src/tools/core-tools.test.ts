import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  currentTime,
  deleteFileTool,
  listDir,
  moveFileTool,
  editFileTool,
  readFileTool,
  searchFiles,
  toolNamed,
  writeFileTool,
} from './core-tools.js';
import type {ToolContext} from './contract.js';
import {PathOutsideWorkspaceError, resolveInsideWorkspace} from './paths.js';

let root: string;
let context: ToolContext;

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.moss-space-'));
  context = {workspaceRoot: root, signal: new AbortController().signal};
});

afterEach(async () => {
  await rm(root, {recursive: true, force: true});
});

describe('the confinement', () => {
  it('resolves a path inside the Space', async () => {
    await writeFile(join(root, 'notes.txt'), 'hello');
    await expect(resolveInsideWorkspace(root, 'notes.txt')).resolves.toBe(
      join(root, 'notes.txt'),
    );
  });

  it('refuses a path that climbs out', async () => {
    await expect(
      resolveInsideWorkspace(root, '../../etc/passwd'),
    ).rejects.toBeInstanceOf(PathOutsideWorkspaceError);
  });

  it('refuses an absolute path outside', async () => {
    await expect(resolveInsideWorkspace(root, '/etc/passwd')).rejects.toThrow(
      /outside the folder/u,
    );
  });

  it('refuses a symlink that leaves the Space', async () => {
    await symlink('/etc', join(root, 'link'));
    await expect(resolveInsideWorkspace(root, 'link/passwd')).rejects.toThrow(
      /outside the folder/u,
    );
  });

  it('refuses a dangling symlink, which is neither new nor missing', async () => {
    /*
     * The escape this exists for: `realpath` says ENOENT for a link whose target
     * does not exist, exactly as it does for a name that was never there, so a
     * naive resolver appends the leaf and calls it a new file inside the Space.
     * A write then follows the link and creates the file outside it, with no card
     * because `stat` on the target threw.
     */
    await symlink(
      join(root, '..', 'moss-outside-target.txt'),
      join(root, 'dangling'),
    );
    await expect(
      resolveInsideWorkspace(root, 'dangling'),
    ).rejects.toBeInstanceOf(PathOutsideWorkspaceError);
  });
});

describe('the file tools', () => {
  it('writes a file and reads it back', async () => {
    const written = await writeFileTool.execute(
      {path: 'folder/notes.txt', content: 'line one'},
      context,
    );
    expect(written.ok).toBe(true);
    const read = await readFileTool.execute(
      {path: 'folder/notes.txt'},
      context,
    );
    expect(read).toEqual({ok: true, result: 'line one'});
  });

  it('says which file it could not find rather than failing silently', async () => {
    const read = await readFileTool.execute({path: 'missing.txt'}, context);
    expect(read).toEqual({
      ok: false,
      result: 'There is no file "missing.txt" in this Space.',
    });
  });

  it('lists a folder, folders first', async () => {
    await writeFile(join(root, 'a.txt'), '');
    await mkdir(join(root, 'dir'));
    const listed = await listDir.execute({path: '.'}, context);
    expect(listed.ok).toBe(true);
    expect(String(listed.result)).toMatch(/dir\s+dir/u);
  });

  it('truncates a large read and says so', async () => {
    await writeFile(join(root, 'big.txt'), 'x'.repeat(1024 * 1024 + 10));
    const read = await readFileTool.execute({path: 'big.txt'}, context);
    expect(String(read.result)).toContain('[truncated:');
  });

  it('moves a file without leaving a copy behind', async () => {
    await writeFile(join(root, 'notes.txt'), 'body');
    await moveFileTool.execute({path: 'notes.txt', to: 'garden.txt'}, context);
    await expect(readFile(join(root, 'notes.txt'), 'utf8')).rejects.toThrow();
    await expect(readFile(join(root, 'garden.txt'), 'utf8')).resolves.toBe(
      'body',
    );
  });

  it('deletes a file, and refuses a folder', async () => {
    await writeFile(join(root, 'gone.txt'), 'x');
    expect((await deleteFileTool.execute({path: 'gone.txt'}, context)).ok).toBe(
      true,
    );
    await mkdir(join(root, 'dir'));
    expect((await deleteFileTool.execute({path: 'dir'}, context)).ok).toBe(
      false,
    );
  });

  it('searches names and contents', async () => {
    await writeFile(
      join(root, 'notes.txt'),
      'the quick brown fox\nsecond line',
    );
    const found = await searchFiles.execute({query: 'brown'}, context);
    expect(String(found.result)).toContain('notes.txt:1:');
  });

  it('tells the time', async () => {
    const now = await currentTime.execute({}, context);
    expect(String(now.result)).toMatch(/^It is .* at .* \(UTC[+-]/u);
  });
});

describe('what needs the person first', () => {
  it('asks before replacing a file, and not before creating one', async () => {
    await writeFile(join(root, 'exists.txt'), 'old');
    await expect(
      writeFileTool.needsApproval?.({path: 'exists.txt'}, context),
    ).resolves.toBe(true);
    await expect(
      writeFileTool.needsApproval?.({path: 'new.txt'}, context),
    ).resolves.toBe(false);
  });

  it('asks before moving onto a file that is already there', async () => {
    await writeFile(join(root, 'a.txt'), 'a');
    await writeFile(join(root, 'b.txt'), 'b');
    await expect(
      moveFileTool.needsApproval?.({path: 'a.txt', to: 'b.txt'}, context),
    ).resolves.toBe(true);
    await expect(
      moveFileTool.needsApproval?.({path: 'a.txt', to: 'c.txt'}, context),
    ).resolves.toBe(false);
  });

  it('asks every time for a delete, because there is no bin', () => {
    expect(deleteFileTool.needsApproval?.({path: 'anything'}, context)).toBe(
      true,
    );
  });

  it('never asks for a read or a listing', () => {
    expect(readFileTool.needsApproval).toBeUndefined();
    expect(listDir.needsApproval).toBeUndefined();
    expect(searchFiles.needsApproval).toBeUndefined();
  });
});

describe('a read bounded by the window', () => {
  it('reads the whole file when it fits', async () => {
    await writeFile(join(root, 'small.txt'), 'x'.repeat(2000));
    const read = await readFileTool.execute(
      {path: 'small.txt'},
      {
        ...context,
        contextTokens: 32_768,
      },
    );
    expect(read.ok).toBe(true);
    expect(String(read.result)).toHaveLength(2000);
  });

  it('stops at an eighth of the window and says what it kept', async () => {
    /*
     * 32,768 tokens is a 16 KB read, so a 40 KB file is cut. The message has to name
     * both numbers: a model told only "truncated" still believes it read the file.
     */
    await writeFile(join(root, 'big.txt'), 'x'.repeat(40_000));
    const read = await readFileTool.execute(
      {path: 'big.txt'},
      {
        ...context,
        contextTokens: 32_768,
      },
    );
    expect(read.ok).toBe(true);
    const text = String(read.result);
    expect(text).toContain('truncated: 16384 of 40000 bytes');
    expect(text).toContain('32768');
  });

  it('reads less on a smaller window, without being told to', async () => {
    await writeFile(join(root, 'big.txt'), 'x'.repeat(40_000));
    const wide = await readFileTool.execute(
      {path: 'big.txt'},
      {
        ...context,
        contextTokens: 131_072,
      },
    );
    const narrow = await readFileTool.execute(
      {path: 'big.txt'},
      {
        ...context,
        contextTokens: 8192,
      },
    );
    expect(String(wide.result).length).toBeGreaterThan(
      String(narrow.result).length,
    );
    expect(String(narrow.result)).toContain('truncated: 8192 of 40000 bytes');
  });
});

describe('a write over a file it could not have read', () => {
  it('refuses to replace a file bigger than a full read', async () => {
    /*
     * The loss this prevents: a 40 KB file on a 32K window arrives in the model's
     * hands as 16 KB, and a whole-file write of that would keep the first 16 KB and
     * destroy the rest, permanently, behind a card that only said a file would change.
     */
    await writeFile(join(root, 'big.txt'), 'x'.repeat(40_000));
    const write = await writeFileTool.execute(
      {path: 'big.txt', content: 'the part I saw'},
      {...context, contextTokens: 32_768},
    );
    expect(write.ok).toBe(false);
    expect(String(write.result)).toContain('40000 bytes');
    expect(String(write.result)).toContain('16384');
    expect(String(write.result)).toContain('lose the rest');
    // And nothing was written.
    expect((await readFile(join(root, 'big.txt'), 'utf8')).length).toBe(40_000);
  });

  it('allows replacing a file the read could have returned in full', async () => {
    await writeFile(join(root, 'small.txt'), 'x'.repeat(2000));
    const write = await writeFileTool.execute(
      {path: 'small.txt', content: 'replaced'},
      {...context, contextTokens: 32_768},
    );
    expect(write.ok).toBe(true);
    await expect(readFile(join(root, 'small.txt'), 'utf8')).resolves.toBe(
      'replaced',
    );
  });

  it('still creates a file that is not there', async () => {
    const write = await writeFileTool.execute(
      {path: 'fresh.txt', content: 'hello'},
      {...context, contextTokens: 8192},
    );
    expect(write.ok).toBe(true);
  });

  it('measures against the window it was given, not a fixed number', async () => {
    await writeFile(join(root, 'middle.txt'), 'x'.repeat(30_000));
    // A 128K window reads 64 KB, so this file fits and the write is allowed.
    const wide = await writeFileTool.execute(
      {path: 'middle.txt', content: 'replaced'},
      {...context, contextTokens: 131_072},
    );
    expect(wide.ok).toBe(true);
  });
});

describe('changing part of a file', () => {
  const large = `${'the harbour was quiet that morning.\n'.repeat(4000)}# Old title\n${'nothing moved on the water.\n'.repeat(1000)}`;

  it('changes one place in a file far bigger than a read, and keeps the rest', async () => {
    /*
     * The whole point of the tool: this file is 190 KB, which no read returns in full,
     * so `write_file` refuses it — and a whole-file write would have needed every byte
     * re-emitted anyway.
     */
    await writeFile(join(root, 'saga.md'), large);
    const edit = await editFileTool.execute(
      {path: 'saga.md', find: '# Old title', replace: '# New title'},
      {...context, contextTokens: 32_768},
    );
    expect(edit.ok).toBe(true);
    const after = await readFile(join(root, 'saga.md'), 'utf8');
    expect(after).toContain('# New title');
    expect(after).not.toContain('# Old title');
    expect(after.length).toBe(large.length);
    expect(after).toContain('nothing moved on the water.');
  });

  it('refuses text that is not there, and writes nothing', async () => {
    await writeFile(join(root, 'notes.txt'), 'line one\nline two\n');
    const edit = await editFileTool.execute(
      {path: 'notes.txt', find: 'line three', replace: 'line four'},
      context,
    );
    expect(edit.ok).toBe(false);
    expect(String(edit.result)).toContain('not in notes.txt');
    await expect(readFile(join(root, 'notes.txt'), 'utf8')).resolves.toBe(
      'line one\nline two\n',
    );
  });

  it('refuses a snippet that appears twice rather than guessing which one', async () => {
    await writeFile(join(root, 'twice.txt'), 'same\nother\nsame\n');
    const edit = await editFileTool.execute(
      {path: 'twice.txt', find: 'same', replace: 'different'},
      context,
    );
    expect(edit.ok).toBe(false);
    expect(String(edit.result)).toContain('appears 2 times');
    await expect(readFile(join(root, 'twice.txt'), 'utf8')).resolves.toBe(
      'same\nother\nsame\n',
    );
  });

  it('refuses a path outside the Space', async () => {
    const edit = await editFileTool.execute(
      {path: '../outside.txt', find: 'a', replace: 'b'},
      context,
    );
    expect(edit.ok).toBe(false);
  });

  it('refuses a file that is not there, and a folder', async () => {
    const missing = await editFileTool.execute(
      {path: 'gone.txt', find: 'a', replace: 'b'},
      context,
    );
    expect(missing.ok).toBe(false);
    await mkdir(join(root, 'folder'), {recursive: true});
    const folder = await editFileTool.execute(
      {path: 'folder', find: 'a', replace: 'b'},
      context,
    );
    expect(folder.ok).toBe(false);
    expect(String(folder.result)).toContain('folder, not a file');
  });

  it('asks the person every time, like every other change', () => {
    expect(editFileTool.needsApproval?.({}, context)).toBe(true);
  });

  it('is offered with the tools a turn can call', () => {
    // The prompt's tool block is built from this list, so a tool outside it is a tool
    // the model never hears about.
    expect(toolNamed('edit_file')).toBeDefined();
  });
});
