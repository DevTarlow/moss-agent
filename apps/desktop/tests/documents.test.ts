/**
 * The documents drawer's reading of what the server sent.
 *
 * Tested without a DOM, for the reason the rail's own reading is: the decisions
 * with a wrong answer that looks right on screen are the folder tree, the
 * filter, the name a chat is offered and — the one the whole feature rests on —
 * what a write's answer does to a draft somebody is still typing.
 */
import {describe, expect, it} from 'vitest';

import type {DocumentEntry} from '@marimo/protocol';

import {
  afterWrite,
  buildFileTree,
  filterFiles,
  isMarkdownPath,
  modifiedLabel,
  suggestChatName,
} from '../src/renderer/documents.js';
import type {OpenDocument} from '../src/renderer/documents.js';

function entry(
  path: string,
  overrides: Partial<DocumentEntry> = {},
): DocumentEntry {
  const cut = path.lastIndexOf('/');
  return {
    path,
    name: cut === -1 ? path : path.slice(cut + 1),
    dir: cut === -1 ? '' : path.slice(0, cut),
    bytes: 12,
    modifiedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function opened(overrides: Partial<OpenDocument> = {}): OpenDocument {
  return {
    spaceId: 'ws-a',
    spaceName: 'alpha',
    path: 'notes.md',
    text: 'draft',
    saved: 'draft',
    revision: {bytes: 5, modifiedAtMs: 1_000},
    ...overrides,
  };
}

describe('buildFileTree', () => {
  /*
   * The server's order is the order — a folder's files keep it, and two folders
   * keep the order their first file arrived in. The top level is not privileged;
   * the listing is the server's, and this only files it.
   */
  it('files a directory under each level that holds it', () => {
    const tree = buildFileTree([
      entry('sub/b.md'),
      entry('a.md'),
      entry('sub/deep/c.md'),
      entry('z.md'),
    ]);

    expect(tree.files.map((file) => file.path)).toEqual(['a.md', 'z.md']);
    expect(tree.folders.map((folder) => folder.path)).toEqual(['sub']);
    expect(tree.folders[0]?.name).toBe('sub');
    expect(tree.folders[0]?.files.map((file) => file.path)).toEqual([
      'sub/b.md',
    ]);
    expect(tree.folders[0]?.folders.map((folder) => folder.path)).toEqual([
      'sub/deep',
    ]);
    expect(
      tree.folders[0]?.folders[0]?.files.map((file) => file.path),
    ).toEqual(['sub/deep/c.md']);
  });

  it('counts every file below a folder, not only its own', () => {
    const tree = buildFileTree([
      entry('a/one.md'),
      entry('a/b/two.md'),
      entry('a/b/c/three.md'),
      entry('other/four.md'),
      entry('root.md'),
    ]);
    expect(tree.count).toBe(5);
    expect(tree.folders.map((folder) => [folder.path, folder.count])).toEqual([
      ['a', 3],
      ['other', 1],
    ]);
    expect(tree.folders[0]?.folders[0]?.count).toBe(2);
  });

  it('keeps the order the server sent inside a folder', () => {
    const tree = buildFileTree([
      entry('b.md'),
      entry('sub/x.md'),
      entry('a.md'),
      entry('sub/y.md'),
    ]);
    expect(tree.files.map((file) => file.path)).toEqual(['b.md', 'a.md']);
    expect(tree.folders[0]?.files.map((file) => file.path)).toEqual([
      'sub/x.md',
      'sub/y.md',
    ]);
  });

  /*
   * A listing is a list of files, not of folders: a folder with no file of its
   * own is still a level a file sits under, and the tree has to make one for the
   * file to be reachable.
   */
  it('makes every implied level even when it holds no file itself', () => {
    const tree = buildFileTree([entry('a/b/c.md')]);
    expect(tree.folders[0]?.path).toBe('a');
    expect(tree.folders[0]?.files).toEqual([]);
    expect(tree.folders[0]?.folders[0]?.path).toBe('a/b');
  });

  /*
   * The listing sends the folders it walked, so a folder somebody just made —
   * which holds no file, and so is named by nothing below it — is still a row.
   */
  it('draws a folder the listing sent even when it holds no file', () => {
    const tree = buildFileTree(
      [entry('a/one.md')],
      ['a', 'a/empty', 'b', 'b/deeper'],
    );

    expect(tree.folders.map((folder) => folder.path)).toEqual(['a', 'b']);
    expect(tree.folders[0]?.folders.map((folder) => folder.path)).toEqual([
      'a/empty',
    ]);
    expect(tree.folders[0]?.folders[0]?.files).toEqual([]);
    expect(tree.folders[0]?.folders[0]?.count).toBe(0);
    expect(tree.folders[1]?.count).toBe(0);
  });

  it('answers a root with nothing in it for an empty listing', () => {
    const tree = buildFileTree([]);
    expect(tree.folders).toEqual([]);
    expect(tree.files).toEqual([]);
    expect(tree.count).toBe(0);
  });
});

describe('isMarkdownPath', () => {
  /*
   * The editor opens any UTF-8 text file; this is the one question that decides
   * whether Preview is offered. `.MD` is markdown to every other tool, so the
   * check cannot be case-sensitive without making Preview vanish for a file the
   * rest of the machine calls markdown.
   */
  it('recognizes markdown, whatever the case and wherever it sits', () => {
    expect(isMarkdownPath('notes.md')).toBe(true);
    expect(isMarkdownPath('docs/guide.markdown')).toBe(true);
    expect(isMarkdownPath('docs/README.MD')).toBe(true);
  });

  it('is false for every other text file', () => {
    for (const path of ['index.html', 'styles.css', 'notes.txt', 'README']) {
      expect(isMarkdownPath(path)).toBe(false);
    }
  });
});

describe('filterFiles', () => {
  const files = [entry('notes/2026-plan.md'), entry('plan.md')];

  it('matches the whole path, so a directory can be half the query', () => {
    expect(filterFiles(files, 'notes/2026').map((file) => file.path)).toEqual([
      'notes/2026-plan.md',
    ]);
  });

  it('ignores case and surrounding space', () => {
    expect(filterFiles(files, '  PLAN ').map((file) => file.path)).toEqual([
      'notes/2026-plan.md',
      'plan.md',
    ]);
  });

  it('is the whole list when nothing was typed, and nothing when nothing matches', () => {
    expect(filterFiles(files, '')).toHaveLength(2);
    expect(filterFiles(files, 'roof')).toEqual([]);
  });
});

describe('suggestChatName', () => {
  it('turns a title into a file name', () => {
    expect(suggestChatName('Notes about the roof')).toBe(
      'notes-about-the-roof.md',
    );
  });

  /*
   * The point of slugging rather than trusting: a title can be anything a
   * conversation's first message happened to say, and a name is not a path.
   */
  it('keeps a path out of a title that looks like one', () => {
    expect(suggestChatName('../../secrets')).toBe('secrets.md');
  });

  it('falls back to a name when there is nothing to name', () => {
    expect(suggestChatName('   ')).toBe('chat.md');
    expect(suggestChatName('!!!')).toBe('chat.md');
  });

  it('caps a title that is a paragraph', () => {
    const name = suggestChatName('word '.repeat(80));
    expect(name.endsWith('.md')).toBe(true);
    expect(name.length).toBeLessThanOrEqual(63);
  });

  it('keeps letters that are not ASCII', () => {
    expect(suggestChatName('Про космос')).toBe('про-космос.md');
  });
});

describe('modifiedLabel', () => {
  const now = new Date(2026, 0, 15, 14, 30);

  it('gives the time for today', () => {
    const today = new Date(2026, 0, 15, 9, 5);
    expect(modifiedLabel(today.toISOString(), now)).toBe(
      today.toLocaleTimeString(undefined, {hour: '2-digit', minute: '2-digit'}),
    );
  });

  it('gives a date before that', () => {
    const earlier = new Date(2026, 0, 12, 9, 5);
    expect(modifiedLabel(earlier.toISOString(), now)).toBe(
      earlier.toLocaleDateString(undefined, {month: 'short', day: 'numeric'}),
    );
  });

  it('says nothing about a time it cannot read', () => {
    expect(modifiedLabel('not a date', now)).toBe('');
  });
});

describe('afterWrite', () => {
  /*
   * The keystrokes typed during the round trip are the whole reason `saved` is
   * the text that was *sent*: recording what is on screen instead would make the
   * next autosave think there was nothing left to write.
   */
  it('records the text that was written, not the text on screen', () => {
    const document = opened({
      text: 'the draft so far',
      saved: 'the file',
      revision: {bytes: 8, modifiedAtMs: 5},
    });
    const outcome = afterWrite(document, 'the draft', {
      ok: true,
      revision: {bytes: 12, modifiedAtMs: 9},
    });
    expect(outcome.conflict).toBe(false);
    expect(outcome.document.text).toBe('the draft so far');
    expect(outcome.document.saved).toBe('the draft');
    expect(outcome.document.revision).toEqual({bytes: 12, modifiedAtMs: 9});
  });

  it('leaves nothing to save when the whole draft went out', () => {
    const outcome = afterWrite(
      opened({text: 'mine', saved: 'theirs'}),
      'mine',
      {
        ok: true,
        revision: {bytes: 4, modifiedAtMs: 2},
      },
    );
    expect(outcome.document.text).toBe(outcome.document.saved);
  });

  /*
   * The refusal is the point of the feature: nothing on disk moved, so nothing
   * here may move either — not the draft, and not the revision the next attempt
   * has to be based on.
   */
  it('keeps the draft and its revision when the write was refused', () => {
    const document = opened({
      text: 'what I typed',
      saved: 'what the file said',
      revision: {bytes: 4, modifiedAtMs: 7},
    });
    const outcome = afterWrite(document, 'what I typed', {
      ok: false,
      conflict: true,
      revision: {bytes: 9, modifiedAtMs: 20},
    });
    expect(outcome.conflict).toBe(true);
    expect(outcome.document).toBe(document);
  });
});
