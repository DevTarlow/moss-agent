/**
 * The documents drawer's reading of what the server sent.
 *
 * Pure and without a DOM, for the reason the rail's own reading is: the
 * decisions worth testing are not the drawing but the ones that have a wrong
 * answer which looks plausible on screen — which directory a file is filed
 * under, what a filter matches, what name a chat is offered, and what a write's
 * answer does to a draft somebody is still typing.
 */
import type {
  DocumentEntry,
  DocumentRevision,
  DocumentWrite,
} from '@marimo/protocol';

/**
 * A file open in the editor.
 *
 * `text` is the draft and `saved` is the file's own text as of `revision`: the
 * two together are what "unsaved changes" means, and keeping both is what lets
 * a refused write leave the person's words exactly where they were.
 *
 * The space it was opened in travels with it, because a document belongs to the
 * folder it came from. Opening another conversation can move the drawer to
 * another Space while a draft is on screen, and a write that followed the
 * drawer would put one folder's file into another.
 */
export interface OpenDocument {
  spaceId: string;
  spaceName: string;
  path: string;
  text: string;
  saved: string;
  revision: DocumentRevision;
}

/**
 * Whether a file has a rendered view beside its source.
 *
 * The editor opens any UTF-8 text file, but only markdown has a Preview. The
 * check is case-insensitive because `.MD` is a markdown file to every other
 * tool on the machine.
 */
export function isMarkdownPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

/**
 * One folder in the library, and everything under it.
 *
 * The library is a tree rather than a list of full paths: `.agents/skills/modern`
 * printed in full on every folder row made the drawer read as a flat list of
 * long strings, and the reader had to find the common prefix by eye to see which
 * folders lived inside which. A node here is one row's worth of that — its own
 * name, the folders and files directly inside it — so the drawer can indent a
 * level instead of spelling one out.
 */
export interface DocumentFolder {
  /** The folder's path inside the Space; `''` is the root, which has no row. */
  path: string;
  /** Its own name, as drawn: the last segment of `path`. */
  name: string;
  /** Folders directly inside it, in the order their first file arrived. */
  folders: DocumentFolder[];
  /** Files directly inside it, in the order the server sent them. */
  files: DocumentEntry[];
  /** Every file at or below it, for the count on its row. */
  count: number;
}

/**
 * The editor's state after a write answered.
 *
 * Here rather than in the component because both mistakes it prevents are
 * silent. A success records the text *that was sent* as saved — not the text on
 * screen, which is a later draft whenever somebody typed during the round trip,
 * and recording that would leave those keystrokes out of the next write. A
 * refusal changes nothing at all: the draft stays, and so does the revision it
 * is based on, which is the very thing the file no longer matches.
 */
export function afterWrite(
  document: OpenDocument,
  text: string,
  answer: DocumentWrite,
): {document: OpenDocument; conflict: boolean} {
  if (answer.ok) {
    return {
      document: {...document, saved: text, revision: answer.revision},
      conflict: false,
    };
  }
  return {document, conflict: true};
}

/**
 * The files, filed into the folders that hold them.
 *
 * The server's order is kept inside a folder and between folders — "the library
 * lists what the server sent" — rather than sorted here. What this adds is the
 * hierarchy: each `dir` becomes one row per level, so `.agents/skills/modern`
 * is `skills` *inside* `.agents` rather than one long label. The root is a node
 * like any other, but the drawer never draws its own row.
 *
 * A folder that holds no file itself is still a level. The listing sends the
 * folders its walk entered, and a file's `dir` implies the levels above it, so
 * either source alone still shows `a` and `b` when only `a/b/c.md` exists.
 */
export function buildFileTree(
  files: readonly DocumentEntry[],
  folders: readonly string[] = [],
): DocumentFolder {
  const root = folderNode('', '');
  const known = new Map<string, DocumentFolder>([['', root]]);

  /**
   * The folder at a path, making it and its ancestors when they are new.
   *
   * The server's folder list is what draws a folder that holds no file yet; a
   * file's own `dir` is the second source, for a listing that stopped before it
   * reached that folder's row.
   */
  const into = (dir: string): DocumentFolder => {
    let at = root;
    let path = '';
    for (const part of dir === '' ? [] : dir.split('/')) {
      if (part.length === 0) {
        continue;
      }
      path = path === '' ? part : `${path}/${part}`;
      let next = known.get(path);
      if (next === undefined) {
        next = folderNode(path, part);
        known.set(path, next);
        at.folders.push(next);
      }
      at = next;
    }
    return at;
  };

  for (const folder of folders) {
    into(folder);
  }
  for (const file of files) {
    into(file.dir).files.push(file);
  }

  countFiles(root);
  return root;
}

function folderNode(path: string, name: string): DocumentFolder {
  return {path, name, folders: [], files: [], count: 0};
}

/** Fills in `count`, answering it so the parent can add it to its own. */
function countFiles(folder: DocumentFolder): number {
  folder.count =
    folder.files.length +
    folder.folders.reduce((total, child) => total + countFiles(child), 0);
  return folder.count;
}

/**
 * The files whose path contains what was typed.
 *
 * The whole relative path and not the name, because half a directory and half a
 * file name is how people remember where something is: `notes/2026` is a folder
 * and a file, and a filter that only saw names would miss it. Case-insensitive,
 * which is what everybody expects of a filter and what a case-sensitive one gets
 * wrong silently — it just finds nothing.
 */
export function filterFiles(
  files: readonly DocumentEntry[],
  query: string,
): DocumentEntry[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) {
    return [...files];
  }
  return files.filter((file) => file.path.toLowerCase().includes(needle));
}

/**
 * A file name for a conversation, offered as the whole of "keep this chat".
 *
 * Everything that is not a letter or a digit becomes a dash, which is also what
 * makes this safe for a title somebody pasted: `../../secrets` is a name here,
 * not a path, and the server would refuse it anyway — a heading that produces a
 * refusal is a bad first answer.
 *
 * Capped, because a conversation's title comes from its first message and can
 * be a paragraph; an empty result falls back to a name rather than to `.md`,
 * which is a hidden file.
 */
export function suggestChatName(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 60)
    .replace(/-+$/u, '');
  return slug.length === 0 ? 'chat.md' : `${slug}.md`;
}

/**
 * When a file was last changed, in the rail's own words.
 *
 * Deliberately the same rule as the rail's short date — the time for today, a
 * date before it — because two lists of things that changed recently should not
 * date them differently. It is four lines in a component; the alternatives were
 * that component exporting a formatter for one caller, or a new shared module
 * for one rule.
 */
export function modifiedLabel(at: string, now: Date = new Date()): string {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) {
    return '';
  }
  const sameDay =
    when.getFullYear() === now.getFullYear() &&
    when.getMonth() === now.getMonth() &&
    when.getDate() === now.getDate();
  return sameDay
    ? when.toLocaleTimeString(undefined, {hour: '2-digit', minute: '2-digit'})
    : when.toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
}
