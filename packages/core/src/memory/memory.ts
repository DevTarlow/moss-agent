/**
 * What the agent remembers, and what is written without it being asked.
 *
 * One markdown file under the app's data folder, in sections, because a person may
 * open it and edit it by hand: no version field, no parser to keep in step with a
 * writer. `## About the user` is where a fact about the person goes, `## Notes`
 * catches what does not fit, and a section the file already has is fair game.
 *
 * The second half of this file is the part that matters more for a small model.
 * `update_memory` is a tool, and a small model is unreliable about reaching for a
 * tool it was given. In the session that prompted this, "my name is Tarlow, remember
 * that" was answered with its own name: the model had the memory in front of it and
 * no idea that the sentence was a fact about the person rather than a correction of
 * its identity. So a first-person statement with an unambiguous shape is turned into
 * a third-person bullet and written **before the turn starts**, which means the
 * answer that needed it already has it.
 *
 * Conservative by construction: only explicit first-person shapes, one fact per key,
 * at most five a message, and no guessing. A missed detail is one the model may
 * still write with the tool; a wrong one is a belief it carries into every
 * conversation.
 */
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export const PERSON_SECTION = 'About the user';
export const WORK_SECTION = 'About their work';
export const NOTES_SECTION = 'Notes';

export interface PersonalFact {
  /** Stable identity for one fact: two names are one fact, two dogs are two. */
  key: string;
  section: string;
  /** The bullet as it is written, in the third person. */
  text: string;
  /** Matches the older bullet this one replaces. */
  existing: RegExp;
}

export interface PersonalCapture {
  written: number;
  corrected: number;
}

/**
 * The most memory may hold.
 *
 * Memory is carried by every prompt, so its size is a budget rather than a
 * preference: 100,000 characters is about 25,000 tokens, which is already most of a
 * 32K window and all of an 8K one. The cap is refused rather than truncated, because
 * a file quietly cut in half loses facts without saying so.
 */
export const MAX_MEMORY_CHARS = 100_000;

/** A memory write that cannot be done, with the sentence to show. */
export class MemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryError';
  }
}

export class MemoryStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private path(): string {
    return join(this.root, 'memory.md');
  }

  /** The whole file, which is what the prompt carries. */
  async read(): Promise<string> {
    try {
      return (await readFile(this.path(), 'utf8')).trim();
    } catch {
      return '';
    }
  }

  /**
   * Replaces the file, which is what the Memory card in Settings writes.
   *
   * A whole-file write rather than an editor with a patch protocol: the file is
   * Markdown a person may edit by hand, so the app's job is to save what they wrote,
   * not to decide how it is expressed. The cap is the one thing enforced, because
   * memory is loaded into every prompt.
   */
  async save(text: string): Promise<void> {
    if (text.length > MAX_MEMORY_CHARS) {
      throw new MemoryError(
        `That is ${String(text.length)} characters. Memory is capped at ` +
          `${String(MAX_MEMORY_CHARS)} because every turn carries it.`,
      );
    }
    await mkdir(this.root, {recursive: true});
    const body = text.trim();
    await writeFile(this.path(), body.length === 0 ? '' : `${body}\n`, 'utf8');
  }

  /** Where the file is, so the window can say where to look. */
  filePath(): string {
    return this.path();
  }

  async isEmpty(): Promise<boolean> {
    return (await this.read()).length === 0;
  }

  /**
   * Adds a bullet to a section, keeping everything else in the file.
   *
   * A section that is not there yet is appended rather than inserted, because the
   * order of a file the person may edit is theirs, not the writer's.
   */
  async add(section: string, bullet: string): Promise<void> {
    const body = await this.read();
    const lines = body.length === 0 ? [] : body.split('\n');
    const heading = `## ${section}`;
    const start = lines.findIndex((line) => line.trim() === heading);

    if (start < 0) {
      const appended = [
        ...lines,
        ...(lines.length === 0 ? [] : ['']),
        heading,
        '',
        `- ${bullet}`,
      ];
      await this.write(appended.join('\n'));
      return;
    }

    let end = lines.length;
    for (let index = start + 1; index < lines.length; index += 1) {
      if (lines[index]?.startsWith('## ')) {
        end = index;
        break;
      }
    }
    const sectionLines = lines.slice(start, end);
    // After the last bullet, so the bullets stay together.
    let insertAt = sectionLines.length;
    while (
      insertAt > 1 &&
      (sectionLines[insertAt - 1]?.trim() ?? '').length === 0
    ) {
      insertAt -= 1;
    }
    sectionLines.splice(insertAt, 0, `- ${bullet}`);

    await this.write(
      [...lines.slice(0, start), ...sectionLines, ...lines.slice(end)].join(
        '\n',
      ),
    );
  }

  /** Removes bullets matching a pattern and adds the replacement in their place. */
  async replaceIn(
    section: string,
    existing: RegExp,
    bullet: string,
  ): Promise<void> {
    const body = await this.read();
    const lines = body.split('\n');
    const kept = lines.filter(
      (line) => !(line.startsWith('- ') && existing.test(line.slice(2))),
    );
    const filtered = kept.join('\n');
    if (filtered === body) {
      await this.add(section, bullet);
      return;
    }
    await this.write(filtered);
    await this.add(section, bullet);
  }

  /** Forgets a bullet the person asked to drop. Answers whether it was there. */
  async forget(pattern: RegExp): Promise<boolean> {
    const body = await this.read();
    const lines = body.split('\n');
    const kept = lines.filter(
      (line) => !(line.startsWith('- ') && pattern.test(line.slice(2))),
    );
    if (kept.length === lines.length) {
      return false;
    }
    await this.write(kept.join('\n'));
    return true;
  }

  private async write(body: string): Promise<void> {
    await mkdir(this.root, {recursive: true});
    await writeFile(this.path(), `${body.trimEnd()}\n`, 'utf8');
  }
}

/** The most facts one message may add. A message that is a list is a list. */
const MAX_FACTS = 5;

const NOT_A_NAME = new Set([
  'a',
  'an',
  'the',
  'my',
  'your',
  'his',
  'her',
  'their',
  'our',
  'not',
  'no',
  'still',
  'just',
  'actually',
  'really',
  'also',
  'only',
  'called',
  'named',
]);

const NOT_A_PLACE = new Set(['here', 'there', 'this', 'that']);

/*
 * Where one statement ends and the next begins.
 *
 * A sentence break is only taken when the next word is one this file could be
 * about. "I live in St. Louis" is one place, not two clauses; "my name is Tarlow. I
 * live in Berlin" is two facts. Splitting on every period turns St. Louis into a
 * place called "St".
 */
const CLAUSE_SPLIT =
  /\n+|[!?;]+|\s+and\s+(?=(?:i|we|my|our)\b)|(?<=[.!])\s+(?=(?:i|we|my|our|the|this|that|there|what|how|do|does|can|could|would|will|please|thanks|remember)\b)/iu;

const NAME = /\b(?:my|our)\s+name(?:['’]s|\s+is)\s+([^,.;!?\n]{1,60})/iu;
const CALL_ME = /\bcall me\s+([^,.;!?\n]{1,60})/iu;
const AGE = /\bi(?:['’]m|\s+am)\s+(\d{1,3})\s*(?:years?\s*old|yo)\b/iu;
const BIRTHDAY = /\b(?:my|our)\s+birthday\s+is\s+([^\n;!?]{3,60})/iu;
const LOCATION = /\b(?:i|we)\s+live\s+in\s+([^\n;!?]{2,60})/iu;
const ORIGIN = /\bi(?:['’]m|\s+am)\s+from\s+([^\n;!?]{2,60})/iu;
const WORK = /\b(?:i|we)\s+work\s+(?:at|for)\s+([^\n;!?]{2,60})/iu;
const RELATION =
  /\b(?:my|our)\s+(partner|wife|husband|girlfriend|boyfriend|fianc[ée]e?|son|daughter|child|kid|dog|cat|pet|mother|mom|mum|father|dad|brother|sister|friend)(?:['’]s\s+name\s+is|\s+is\s+called|\s+is\s+named|['’]s\s+called)\s+([^,.;!?\n]{1,60})/iu;
const FAVOURITE =
  /\b(?:my|our)\s+(?:favourite|favorite)\s+([^.;!?\n]{1,40}?)\s+(?:is|are)\s+([^\n;!?]{1,120})/iu;

/**
 * The personal facts in one message, in the order they were said.
 *
 * A clause at a time, because a single sentence can hold two facts and a value must
 * not run across the "and". The split is narrow deliberately: "Salt and Pepper" is
 * one place.
 */
export function personalFactsIn(text: string): PersonalFact[] {
  const facts: PersonalFact[] = [];
  const seen = new Set<string>();

  const add = (fact: PersonalFact | undefined): void => {
    if (fact === undefined || seen.has(fact.key) || facts.length >= MAX_FACTS) {
      return;
    }
    seen.add(fact.key);
    facts.push(fact);
  };

  for (const raw of text.split(CLAUSE_SPLIT)) {
    const clause = clean(raw);
    if (clause === undefined) {
      continue;
    }

    const name =
      clean(NAME.exec(clause)?.[1]) ?? clean(CALL_ME.exec(clause)?.[1]);
    if (name !== undefined && isName(name)) {
      add({
        key: 'name',
        section: PERSON_SECTION,
        text: `The user's name is ${name}.`,
        existing: /^The user(?:['’]s)? name is /iu,
      });
    }

    const age = AGE.exec(clause)?.[1];
    if (age !== undefined) {
      add({
        key: 'age',
        section: PERSON_SECTION,
        text: `The user is ${Number(age)} years old.`,
        existing: /^The user is \d+ years old/u,
      });
    }

    const birthday = clean(BIRTHDAY.exec(clause)?.[1]);
    if (birthday !== undefined) {
      add({
        key: 'birthday',
        section: PERSON_SECTION,
        text: `The user's birthday is ${birthday}.`,
        existing: /^The user(?:['’]s)? birthday is /iu,
      });
    }

    const place = clean(LOCATION.exec(clause)?.[1]);
    if (place !== undefined && !NOT_A_PLACE.has(place.toLowerCase())) {
      add({
        key: 'location',
        section: PERSON_SECTION,
        text: `The user lives in ${place}.`,
        existing: /^The user lives in /iu,
      });
    }

    const origin = clean(ORIGIN.exec(clause)?.[1]);
    if (origin !== undefined && !NOT_A_PLACE.has(origin.toLowerCase())) {
      add({
        key: 'origin',
        section: PERSON_SECTION,
        text: `The user is from ${origin}.`,
        existing: /^The user is from /iu,
      });
    }

    const employer = clean(WORK.exec(clause)?.[1]);
    if (employer !== undefined) {
      add({
        key: 'work',
        section: WORK_SECTION,
        text: `The user works at ${employer}.`,
        existing: /^The user works at /iu,
      });
    }

    const relation = RELATION.exec(clause);
    if (relation !== null) {
      const who = relation[1];
      const named = clean(relation[2]);
      if (who !== undefined && named !== undefined) {
        add({
          key: `relation:${who.toLowerCase()}`,
          section: PERSON_SECTION,
          text: `The user's ${who.toLowerCase()} is called ${named}.`,
          existing: new RegExp(
            `^The user's ${who.toLowerCase()} is called `,
            'iu',
          ),
        });
      }
    }

    const favourite = FAVOURITE.exec(clause);
    if (favourite !== null) {
      const thing = clean(favourite[1]);
      const value = clean(favourite[2]);
      if (thing !== undefined && value !== undefined) {
        add({
          key: `favourite:${thing.toLowerCase()}`,
          section: PERSON_SECTION,
          text: `The user's favourite ${thing.toLowerCase()} is ${value}.`,
          existing: new RegExp(
            `^The user's favourite ${thing.toLowerCase()} is `,
            'iu',
          ),
        });
      }
    }
  }

  return facts;
}

/**
 * Writes the facts in one message, and answers how many were new.
 *
 * Called before the turn runs, not after: the whole point is that the model
 * answering "what is my name?" already has the answer in its instructions.
 */
export async function capturePersonal(
  store: MemoryStore,
  text: string,
): Promise<PersonalCapture> {
  const facts = personalFactsIn(text);
  let written = 0;
  let corrected = 0;

  const body = await store.read();
  for (const fact of facts) {
    const already = body
      .split('\n')
      .some((line) => line.startsWith('- ') && line.slice(2) === fact.text);
    if (already) {
      continue;
    }
    const replaces = body
      .split('\n')
      .some(
        (line) => line.startsWith('- ') && fact.existing.test(line.slice(2)),
      );
    if (replaces) {
      await store.replaceIn(fact.section, fact.existing, fact.text);
      corrected += 1;
    } else {
      await store.add(fact.section, fact.text);
      written += 1;
    }
  }

  return {written, corrected};
}

/**
 * A captured value with its request taken off the end.
 *
 * "my name is Tarlow, remember that" is one statement with a request attached, and
 * "my name is Tarlow rember that" is the same thing with a typo and no comma. The
 * name is the part before either — a value that keeps the instruction becomes a
 * fact the agent believes, which is worse than missing it.
 */
const TRAILING_REQUEST =
  /[,;\s]+(?:re[a-z]{0,6}e?r|thanks?(?:\s+you)?|please|cheers|ok(?:ay)?)(?:\s+(?:that|this|it))?\.?$/iu;

function clean(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  let trimmed = value
    .trim()
    .replace(/^["'“”](.*)["'“”]$/u, '$1')
    .trim();
  for (let pass = 0; pass < 3; pass += 1) {
    const stripped = trimmed.replace(TRAILING_REQUEST, '').trim();
    if (stripped === trimmed) {
      break;
    }
    trimmed = stripped;
  }
  return trimmed.length === 0 ? undefined : trimmed;
}

/** Whether a captured name is a name rather than the start of a sentence. */
function isName(value: string): boolean {
  const first = value.split(/\s+/)[0]?.toLowerCase() ?? '';
  if (NOT_A_NAME.has(first)) {
    return false;
  }
  return /^[\p{L}][\p{L}'’ -]{0,59}$/u.test(value);
}
