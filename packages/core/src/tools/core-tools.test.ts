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

  it('answers with a line a model can paste straight into an edit', async () => {
    /*
     * The trail this closes: the hit was trimmed, so `  reviewer: nobody` came back as
     * `reviewer: nobody` — text the file does not contain. A model that pasted it into
     * `edit_file` was told the text was not there and went looking again for what it
     * had already been shown. A search result is something a model copies, so a path
     * is relative to the Space and the text is the file's own line.
     */
    await writeFile(join(root, 'notes.txt'), 'a\n  reviewer: nobody\nb\n');
    const found = await searchFiles.execute({query: 'reviewer'}, context);
    const hit = String(found.result).split('\n')[0];
    expect(hit).toBe('notes.txt:2:   reviewer: nobody');
    const edit = await editFileTool.execute(
      {
        path: 'notes.txt',
        find: hit.slice('notes.txt:2: '.length),
        replace: '  reviewer: tarlow',
      },
      context,
    );
    expect(edit.ok).toBe(true);
    await expect(readFile(join(root, 'notes.txt'), 'utf8')).resolves.toBe(
      'a\n  reviewer: tarlow\nb\n',
    );
  });

  it('searches inside one file when the path names a file', async () => {
    /*
     * The failure this replaces cost a turn: `readdir` on a file throws, the throw was
     * swallowed, and the answer was "Nothing in this Space matches" — twice, while the
     * text was in the file the model had just named. It believed the answer and spent
     * the rest of its steps looking for what it had been told was not there.
     */
    await writeFile(join(root, 'notes.txt'), 'a\n  reviewer: nobody\nb\n');
    const found = await searchFiles.execute(
      {query: 'reviewer', path: 'notes.txt'},
      context,
    );
    expect(String(found.result)).toBe('notes.txt:2:   reviewer: nobody');
  });

  it('says when the path it was given is not there', async () => {
    const found = await searchFiles.execute(
      {query: 'anything', path: 'gone.txt'},
      context,
    );
    expect(found.ok).toBe(false);
    expect(String(found.result)).toContain('There is no "gone.txt"');
  });

  it('names a file it was too big to search instead of saying nothing matches', async () => {
    await writeFile(join(root, 'huge.txt'), 'x'.repeat(300 * 1024));
    const found = await searchFiles.execute({query: 'nowhere'}, context);
    const text = String(found.result);
    expect(text).toContain('Nothing in this Space matches');
    expect(text).toContain('too big to search through: huge.txt (307200 bytes)');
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

describe('reading on from a line', () => {
  /** Numbered lines, so a read can be checked against the line it claims to start on. */
  const numbered = (count: number): string =>
    `${Array.from({length: count}, (_, index) => `line ${String(index + 1)}`).join('\n')}\n`;
  // A function, not a constant: the Space is made per test in `beforeEach`.
  const wide = () => ({...context, contextTokens: 32_768});

  it('carries on from the line the cut one named, without repeating itself', async () => {
    /*
     * The trail this shortens: a 40 KB file arrived as its first 16 KB, and the model
     * had five more calls of hunting for text it could not read. Continuing from the
     * line the result names is the whole point of the number being in the message.
     */
    await writeFile(join(root, 'long.txt'), numbered(4000));
    const first = String(
      (await readFileTool.execute({path: 'long.txt'}, wide())).result,
    );
    const next = Number(/from=(\d+)/u.exec(first)?.[1]);
    expect(next).toBeGreaterThan(1);
    const second = String(
      (await readFileTool.execute({path: 'long.txt', from: next}, wide())).result,
    );
    expect(second.startsWith(`line ${String(next)}\n`)).toBe(true);
    expect(second).not.toContain('line 1\n');
  });

  it('stops at the lines it was asked for and says where to carry on', async () => {
    await writeFile(join(root, 'long.txt'), numbered(100));
    const read = String(
      (
        await readFileTool.execute(
          {path: 'long.txt', from: 10, lines: 3},
          wide(),
        )
      ).result,
    );
    expect(read).toContain('line 10\nline 11\nline 12\n');
    expect(read).not.toContain('line 13');
    expect(read).toContain('[stopped after 3 lines.');
    expect(read).toContain('from=13');
  });

  it('says how long the file is when asked past its end', async () => {
    await writeFile(join(root, 'long.txt'), numbered(10));
    const read = String(
      (await readFileTool.execute({path: 'long.txt', from: 99}, wide())).result,
    );
    expect(read).toContain('is 10 lines long');
  });

  it('says to search rather than read on when one line is longer than a read', async () => {
    /*
     * A model told only "truncated" reads again from the beginning, which is the same
     * bytes forever. There is no line to continue from here, and the message says so
     * instead of offering a `from` that would return the same span.
     */
    await writeFile(join(root, 'one.txt'), 'x'.repeat(40_000));
    const read = String(
      (await readFileTool.execute({path: 'one.txt'}, wide())).result,
    );
    expect(read).toContain('one unbroken line');
    expect(read).not.toContain('read_file again with from=');
  });

  it('takes a line number the model sent as a string', async () => {
    /*
     * A model handed a number schema still writes `"from": "4"`. The schema coerces it
     * on the way in and this reads it the same way, so the call does not cost a round
     * trip to be refused.
     */
    await writeFile(join(root, 'long.txt'), numbered(10));
    const read = String(
      (await readFileTool.execute({path: 'long.txt', from: '4'}, wide())).result,
    );
    expect(read.startsWith('line 4\n')).toBe(true);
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

  it('quotes the line as it now reads, so the model need not read it back', async () => {
    /*
     * What this replaces: the answer said "1 place changed" and nothing about what was
     * there now, so the model read the file to check and then ran the same edit again —
     * a call that failed because the text it wanted had already been replaced. This
     * model did exactly that in the eval, and the trail halved when the answer said.
     */
    await writeFile(join(root, 'notes.txt'), 'a\n  - reviewer: nobody\nb\n');
    const edit = await editFileTool.execute(
      {path: 'notes.txt', find: '- reviewer: nobody', replace: '- reviewer: tarlow'},
      context,
    );
    expect(edit.ok).toBe(true);
    expect(String(edit.result)).toContain('The line now reads: "  - reviewer: tarlow"');
  });

  it('says only what it changed when a deletion leaves no line to quote', async () => {
    await writeFile(join(root, 'notes.txt'), 'keep\ndrop me\n');
    const edit = await editFileTool.execute(
      {path: 'notes.txt', find: 'drop me\n', replace: ''},
      context,
    );
    expect(edit.ok).toBe(true);
    expect(String(edit.result)).toContain('Changed 1 place');
    expect(String(edit.result)).not.toContain('The line now reads');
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
