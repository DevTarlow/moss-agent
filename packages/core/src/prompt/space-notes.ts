/**
 * A space's own instructions, read from the folder and never written to.
 *
 * Two things are looked for, and both are optional because a space is just a folder
 * somebody pointed at:
 *
 * - `AGENTS.md` at its root, which says how work in this project is done.
 * - `.agents/skills/<name>/SKILL.md`, one per procedure the project has written down.
 *
 * The app does not create either. A Space is a folder the person chose, and an
 * installer that seeded files into it would be writing to a project nobody asked it
 * to touch — the one place in this app where a write would have no card in front of
 * it and nothing in the transcript afterwards to explain it.
 *
 * Both are read per model request rather than cached for the turn, because they are
 * small: a file a person edited a moment ago should reach the next step of the turn
 * they are watching, and a stale copy of a project's conventions is how an agent
 * follows the rule somebody just removed.
 */
import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';

/** One skill, as the instruction lists it. */
export interface SpaceSkill {
  /** The folder's own name for it, which is what a person would call it. */
  name: string;
  /** One line, cut short, saying when to open it. */
  description: string;
  /** Handed to `read_file` as it stands: relative to the space. */
  path: string;
}

export interface SpaceNotes {
  /** The project's own AGENTS.md, trimmed and cut to fit a prompt. */
  notes?: string;
  skills: SpaceSkill[];
  /** Skills that exist and were not listed, so the prompt can say the list is cut. */
  more?: number;
}

/**
 * How much of a space's own notes a turn carries.
 *
 * Two thousand characters is about five hundred tokens: enough for a real project's
 * conventions, and small enough to sit in every request beside a 32K window without
 * crowding out the conversation. What is cut says so, and names the file to read for
 * the rest — a cap that silently shortened the rules would leave the model following
 * half a policy it believes is whole.
 */
export const MAX_NOTES_CHARS = 2000;

/** How many skills one instruction lists. Each line is a token cost per request. */
export const MAX_SKILLS = 12;

/** How long a skill's one-line description may be. */
export const MAX_SKILL_DESCRIPTION = 120;

/** The space's own files, as far as a turn is concerned. */
export async function readSpaceNotes(root: string): Promise<SpaceNotes> {
  const [notes, skills] = await Promise.all([
    readCapped(join(root, 'AGENTS.md'), MAX_NOTES_CHARS),
    readSkills(root),
  ]);
  return {
    ...(notes === undefined ? {} : {notes}),
    ...skills,
  };
}

/**
 * A file, trimmed, and cut with a sentence saying where to carry on.
 *
 * A missing file is `undefined` rather than an error: having no AGENTS.md is a
 * normal state for a folder, not a problem to report on every turn.
 */
async function readCapped(
  path: string,
  limit: number,
): Promise<string | undefined> {
  let body: string;
  try {
    body = await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
  const trimmed = body.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.length <= limit) {
    return trimmed;
  }
  return (
    `${trimmed.slice(0, limit).trimEnd()}\n\n` +
    `(cut at ${String(limit)} characters of ${String(trimmed.length)}. ` +
    'Read the whole file with read_file when the details matter.)'
  );
}

/** Every skill the folder has written down, in the order a person would list them. */
async function readSkills(root: string): Promise<{
  skills: SpaceSkill[];
  more?: number;
}> {
  const folder = join(root, '.agents', 'skills');
  let names: string[];
  try {
    const entries = await readdir(folder, {withFileTypes: true});
    names = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));
  } catch {
    return {skills: []};
  }

  const listed: SpaceSkill[] = [];
  for (const name of names.slice(0, MAX_SKILLS)) {
    const relative = `.agents/skills/${name}/SKILL.md`;
    const body = await readFile(join(root, relative), 'utf8').catch(
      () => undefined,
    );
    if (body === undefined) {
      // A folder with no SKILL.md is not a skill; listing it would offer the model a
      // file that is not there.
      continue;
    }
    listed.push({
      name,
      description: describeSkill(body, name),
      path: relative,
    });
  }
  return {
    skills: listed,
    ...(names.length > listed.length && listed.length > 0
      ? {more: names.length - listed.length}
      : {}),
  };
}

/**
 * One line saying when to open a skill.
 *
 * Frontmatter first, because a skill written for this app has a `description` field
 * and that is the sentence its author chose. Otherwise the first heading, otherwise
 * the first line of prose — a folder of markdown that starts with a title is the
 * common shape, and a name repeated back with no words at all is worth less than the
 * title it already has.
 */
function describeSkill(body: string, name: string): string {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body);
  if (front !== null) {
    const field = /^description:\s*(.+)$/m.exec(front[1] ?? '');
    if (field?.[1] !== undefined) {
      return cut(field[1]);
    }
  }

  for (const line of body.split('\n')) {
    const text = line.trim();
    if (text.length === 0 || text === '---') {
      continue;
    }
    if (text.startsWith('#')) {
      return cut(text.replace(/^#+\s*/, ''));
    }
    return cut(text);
  }
  return name;
}

/** One line, no wrapping, and a visible end when it is shortened. */
function cut(text: string): string {
  const flat = text.replace(/\s+/g, ' ').replace(/^["']|["']$/g, '').trim();
  return flat.length <= MAX_SKILL_DESCRIPTION
    ? flat
    : `${flat.slice(0, MAX_SKILL_DESCRIPTION - 1).trimEnd()}…`;
}
