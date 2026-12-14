/**
 * The tools a turn can be offered.
 *
 * Seven was the number when this list was written, and the point stands at nine:
 * every schema is tokens out of a 32K window and one more thing a small model can
 * choose wrongly. A capability that is not here is one the person does not have —
 * there is no switch that grants a tool the app cannot run.
 *
 * The descriptions are addressed to the model and carry the procedure, because
 * guidance is most reliable nearest the decision: a rule in a description is read
 * by the model at the moment it chooses, while the same rule four paragraphs
 * earlier in a system prompt is read once and forgotten.
 *
 * Every path goes through `resolveInsideWorkspace`, so `..`, an absolute path
 * outside the folder and a symlink that leaves it are one refusal with one
 * sentence.
 */
import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import {dirname, join, relative} from 'node:path';

import {z} from 'zod';

import {describeLocalTime} from '../clock.js';
import {failed, ok} from './contract.js';
import type {ToolDefinition, ToolContext, ToolOutcome} from './contract.js';
import {askUserTool} from './ask-user.js';
import {readLimitBytes} from './limits.js';
import {updateMemoryTool} from './memory-tool.js';
import {PathOutsideWorkspaceError, resolveInsideWorkspace} from './paths.js';

const MAX_WRITE_CHARS = 1024 * 1024;
/** The biggest file edit_file will open. It reads the whole thing to search it. */
const MAX_EDIT_BYTES = 4 * 1024 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_SEARCH_RESULTS = 60;
/** How much of a matching line a search prints: enough to paste, not enough to flood. */
const MAX_SEARCH_LINE = 200;
const MAX_SEARCH_FILES = 500;
const MAX_SEARCH_DEPTH = 8;
const MAX_SEARCH_BYTES = 256 * 1024;

async function resolved(
  context: ToolContext,
  candidate: string,
): Promise<{path: string} | {problem: string}> {
  try {
    return {
      path: await resolveInsideWorkspace(context.workspaceRoot, candidate),
    };
  } catch (error) {
    if (error instanceof PathOutsideWorkspaceError) {
      return {problem: error.message};
    }
    return {problem: String((error as Error).message)};
  }
}

/** The whole line a piece of text falls on, so a tool can quote it back. */
function lineAround(body: string, text: string): string | undefined {
  const at = body.indexOf(text);
  if (at === -1) {
    return undefined;
  }
  const start = body.lastIndexOf('\n', at) + 1;
  const end = body.indexOf('\n', at);
  return body.slice(start, end === -1 ? body.length : end);
}

/** A path as the person sees it: relative to the Space, always with `/`. */
function shown(context: ToolContext, absolute: string): string {
  const rel = relative(context.workspaceRoot, absolute);
  return rel.length === 0 ? '.' : rel;
}

/**
 * A line number as a small model sends one.
 *
 * A model handed `{"type": "number"}` still sends `"from": "313"` often enough to
 * matter, and refusing that call costs a round trip to teach it what the schema
 * already said. Anything that is not a line number falls back, and the fallback is
 * the behaviour the tool had before the parameter existed.
 */
function wholeNumber(value: unknown, fallback: number): number {
  const raw = typeof value === 'string' ? Number(value) : value;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback;
  }
  const whole = Math.floor(raw);
  return whole >= 1 ? whole : fallback;
}

function countNewlines(body: Buffer): number {
  let seen = 0;
  for (const byte of body) {
    if (byte === 0x0a) {
      seen += 1;
    }
  }
  return seen;
}

/** How many lines a buffer holds, counting a last line with no break after it. */
function countLines(body: Buffer): number {
  if (body.byteLength === 0) {
    return 0;
  }
  const breaks = countNewlines(body);
  return body[body.byteLength - 1] === 0x0a ? breaks : breaks + 1;
}

/** The byte a 1-based line starts at. Past the end of the file is its end. */
function byteOffsetOfLine(body: Buffer, line: number): number {
  let offset = 0;
  for (let seen = 1; seen < line; seen += 1) {
    const next = body.indexOf(0x0a, offset);
    if (next === -1) {
      return body.byteLength;
    }
    offset = next + 1;
  }
  return offset;
}

/** The byte after `count` lines from `start`, or the end of the file. */
function endOfLines(body: Buffer, start: number, count: number): number {
  let offset = start;
  for (let seen = 0; seen < count; seen += 1) {
    const next = body.indexOf(0x0a, offset);
    if (next === -1) {
      return body.byteLength;
    }
    offset = next + 1;
  }
  return offset;
}

export const currentTime: ToolDefinition = {
  name: 'current_time',
  description:
    "Return the current local date and time, with the machine's UTC offset. " +
    'The date is also in your instructions; call this only when the time of day ' +
    'matters.',
  parameters: z.object({}),
  execute: async (): Promise<ToolOutcome> => ok(describeLocalTime()),
};

export const listDir: ToolDefinition = {
  name: 'list_dir',
  description:
    'List the entries in a folder inside the Space. Output is capped at 200 ' +
    'entries and says when the cap stopped it. Use "." for the top of the Space.',
  parameters: z.object({
    path: z
      .string()
      .describe('Folder to list, relative to the Space. Use "." for the root.'),
  }),
  requiresWorkspace: true,
  execute: async (args, context): Promise<ToolOutcome> => {
    const candidate = typeof args.path === 'string' ? args.path : '.';
    const target = await resolved(context, candidate);
    if ('problem' in target) {
      return failed(target.problem);
    }
    try {
      const info = await stat(target.path);
      if (!info.isDirectory()) {
        return failed(`${candidate} is a file, not a folder.`);
      }
      const entries = await readdir(target.path, {withFileTypes: true});
      // Folders first, then names: the shape a person scans a folder in, and the
      // shape the Space panel draws beside it.
      entries.sort((left, right) =>
        left.isDirectory() === right.isDirectory()
          ? left.name.localeCompare(right.name)
          : left.isDirectory()
            ? -1
            : 1,
      );
      const shownEntries = entries.slice(0, MAX_LIST_ENTRIES);
      const lines = shownEntries.map(
        (entry) => `${entry.isDirectory() ? 'dir  ' : 'file '} ${entry.name}`,
      );
      const more =
        entries.length > shownEntries.length
          ? `\n[${entries.length - shownEntries.length} more entries not shown]`
          : '';
      return ok(
        `${candidate}: ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}\n${lines.join('\n')}${more}`,
      );
    } catch {
      return failed(`"${candidate}" is not a folder in this Space.`);
    }
  },
};

export const readFileTool: ToolDefinition = {
  name: 'read_file',
  description:
    'Read a UTF-8 text file inside the Space. One read returns only a fraction of ' +
    'the model window, so a large file arrives cut and the result says which line ' +
    'to carry on from: pass `from` to read on from there rather than reading the ' +
    'beginning again. `from` and `lines` are how you reach the part of a big file a ' +
    'search pointed at, and how you follow a result that was cut.',
  parameters: z.object({
    path: z.string().describe('File to read, relative to the Space.'),
    from: z.coerce
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'Line to start at, counting from 1. Defaults to the first line. Pass the ' +
          'line a cut result or a search named to read on from there.',
      ),
    lines: z.coerce
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Return at most this many lines. Defaults to as many as fit.'),
  }),
  requiresWorkspace: true,
  execute: async (args, context): Promise<ToolOutcome> => {
    const candidate = typeof args.path === 'string' ? args.path : '';
    if (candidate.length === 0) {
      return failed('read_file needs a path.');
    }
    const target = await resolved(context, candidate);
    if ('problem' in target) {
      return failed(target.problem);
    }
    try {
      const info = await stat(target.path);
      if (!info.isFile()) {
        return failed(`${candidate} is a folder, not a file.`);
      }
      const body = await readFile(target.path);
      /* The limit follows the window, so the same call in the same Space answers
         differently on an 8K server and a 32K one. That is the point: the cap exists
         so one read cannot ask for more than the turn can hold. */
      const limit = readLimitBytes(context.contextTokens);
      const startLine = wholeNumber(args.from, 1);
      const wantLines = wholeNumber(args.lines, 0);
      if (startLine > 1 && startLine > countLines(body)) {
        return ok(
          `"${candidate}" is ${String(countLines(body))} lines long, so there is ` +
            `nothing at line ${String(startLine)}.`,
        );
      }
      const start = byteOffsetOfLine(body, startLine);
      const asked = wantLines > 0 ? endOfLines(body, start, wantLines) : body.length;
      const cutByWindow = start + limit < asked;
      const end = cutByWindow ? start + limit : asked;
      const text = body.subarray(start, end).toString('utf8');
      if (end === body.length) {
        return ok(text);
      }
      /*
       * A cut that names the line to continue from is the difference between a model
       * that carries on and one that reads the same beginning again — the trail this
       * message replaced spent six calls looking for a heading it had already been
       * shown. A file whose line at that point is longer than one read has no later
       * line to offer, so it says that instead of sending the model in a circle.
       */
      const carried = startLine + countNewlines(body.subarray(start, end));
      const onward =
        carried > startLine
          ? `Lines ${String(startLine)} to ${String(carried - 1)} came back; call ` +
            `read_file again with from=${String(carried)} to carry on, or search_files ` +
            'to go straight to the part you need.'
          : 'That stretch is one unbroken line, longer than a single read, so there ' +
            'is no later line to continue from: use search_files to find the text you ' +
            'want rather than reading on.';
      return ok(
        cutByWindow
          ? `${text}\n\n[truncated: ${String(limit)} of ${String(info.size)} bytes ` +
              `were read — this model's window is ${String(context.contextTokens ?? 'unknown')} ` +
              `tokens, so a larger read would not fit in the turn. ${onward}]`
          : `${text}\n\n[stopped after ${String(wantLines)} lines. ${onward}]`,
      );
    } catch {
      return failed(`There is no file "${candidate}" in this Space.`);
    }
  },
};

export const searchFiles: ToolDefinition = {
  name: 'search_files',
  description:
    'Search the Space for a word or phrase, in file names and inside text files. ' +
    'Answers one result per line as `path:line: text` — the text is the file\'s own ' +
    'line, spaces included, so it can be pasted into edit_file, and the line number ' +
    'is where to read from. Capped at 60 results, and it says when the cap stopped ' +
    'it or a file was too big to search. Use this before listing folders one by one.',
  parameters: z.object({
    query: z.string().describe('The word or phrase to look for.'),
    path: z
      .string()
      .optional()
      .describe(
        'Where to look: a folder to search inside, or a single file. Defaults to ' +
          'the whole Space.',
      ),
  }),
  requiresWorkspace: true,
  execute: async (args, context): Promise<ToolOutcome> => {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (query.length === 0) {
      return failed('search_files needs something to look for.');
    }
    const base = typeof args.path === 'string' ? args.path : '.';
    const target = await resolved(context, base);
    if ('problem' in target) {
      return failed(target.problem);
    }

    const needle = query.toLowerCase();

    const aimed = await stat(target.path).catch(() => undefined);
    if (aimed === undefined) {
      return failed(`There is no "${base}" in this Space.`);
    }
    /*
     * A path may name one file, and it usually does: asked to look for a phrase in
     * `saga.md`, the model passes `saga.md`, which is the whole intent. `readdir` on a
     * file throws, the throw was swallowed, and the answer came back "Nothing in this
     * Space matches" — twice in one turn, while the text it wanted was in the file it
     * had just named. It then spent the rest of its steps looking for what it had been
     * told was not there. A search that cannot look where it was told to must not
     * report an absence.
     */
    if (aimed.isFile()) {
      const found = await matchingLines(target.path, needle, context);
      if (found.skipped !== undefined) {
        return ok(
          `"${base}" is ${String(found.skipped)} bytes, more than a search reads ` +
            `through (${String(MAX_SEARCH_BYTES)}): read it with read_file and \`from\`, ` +
            'or search for a phrase nearer what you want.',
        );
      }
      if (found.lines.length === 0) {
        return ok(`Nothing in "${base}" matches "${query}".`);
      }
      const shownHits = found.lines.slice(0, MAX_SEARCH_RESULTS);
      const more =
        found.lines.length > shownHits.length
          ? `\n[stopped at ${String(MAX_SEARCH_RESULTS)} results; narrow the search]`
          : '';
      return ok(`${shownHits.join('\n')}${more}`);
    }
    const hits: string[] = [];
    /* Files whose contents were never looked at, named rather than passed over. */
    const skipped: string[] = [];
    const queue: Array<{path: string; depth: number}> = [
      {path: target.path, depth: 0},
    ];
    let scanned = 0;
    let ranOut = false;

    while (queue.length > 0 && hits.length < MAX_SEARCH_RESULTS && !ranOut) {
      const next = queue.shift();
      if (next === undefined) {
        break;
      }
      let entries;
      try {
        entries = await readdir(next.path, {withFileTypes: true});
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (hits.length >= MAX_SEARCH_RESULTS) {
          break;
        }
        if (entry.name === '.git' || entry.name === 'node_modules') {
          continue;
        }
        const absolute = join(next.path, entry.name);
        if (entry.isDirectory()) {
          if (next.depth < MAX_SEARCH_DEPTH) {
            queue.push({path: absolute, depth: next.depth + 1});
          }
          if (entry.name.toLowerCase().includes(needle)) {
            hits.push(`${shown(context, absolute)} (folder)`);
          }
          continue;
        }
        scanned += 1;
        if (scanned > MAX_SEARCH_FILES) {
          ranOut = true;
          break;
        }
        if (entry.name.toLowerCase().includes(needle)) {
          hits.push(shown(context, absolute));
        }
        const found = await matchingLines(absolute, needle, context);
        if (found.skipped !== undefined) {
          skipped.push(`${shown(context, absolute)} (${String(found.skipped)} bytes)`);
        }
        for (const line of found.lines) {
          if (hits.length >= MAX_SEARCH_RESULTS) {
            break;
          }
          hits.push(line);
        }
      }
    }

    /*
     * A cap that says nothing is worse than no cap: "nothing matches" and "nothing I
     * looked in matches" are the same sentence to a model, and the file it did not
     * look in is the one holding the answer. Every limit here names itself.
     */
    const notes: string[] = [];
    if (hits.length >= MAX_SEARCH_RESULTS) {
      notes.push(`stopped at ${String(MAX_SEARCH_RESULTS)} results; narrow the search`);
    }
    if (ranOut) {
      notes.push(
        `stopped after ${String(MAX_SEARCH_FILES)} files; search inside one folder instead`,
      );
    }
    if (skipped.length > 0) {
      notes.push(
        `too big to search through: ${skipped.join(', ')} — read those with ` +
          'read_file and `from`, or search for a phrase nearer what you want',
      );
    }
    const capped = notes.map((note) => `\n[${note}]`).join('');

    if (hits.length === 0) {
      return ok(`Nothing in this Space matches "${query}".${capped}`);
    }
    return ok(`${hits.join('\n')}${capped}`);
  },
};

export const writeFileTool: ToolDefinition = {
  name: 'write_file',
  description:
    'Create or replace a UTF-8 text file inside the Space. Send the complete new ' +
    'contents, not a fragment. Replacing a file that already exists asks the ' +
    'person first; creating one does not. This is not a rename: writing the text ' +
    'under a new name leaves the old file where it was.',
  parameters: z.object({
    path: z.string().describe('File to write, relative to the Space.'),
    content: z.string().describe('The complete new contents of the file.'),
  }),
  requiresWorkspace: true,
  needsApproval: (args, context) => fileExists(args, context),
  execute: async (args, context): Promise<ToolOutcome> => {
    const candidate = typeof args.path === 'string' ? args.path : '';
    const content = typeof args.content === 'string' ? args.content : '';
    if (candidate.length === 0) {
      return failed('write_file needs a path.');
    }
    if (content.length > MAX_WRITE_CHARS) {
      return failed(
        `That is ${content.length} characters; write_file accepts at most ${MAX_WRITE_CHARS}.`,
      );
    }
    const target = await resolved(context, candidate);
    if ('problem' in target) {
      return failed(target.problem);
    }
    try {
      const existing = await stat(target.path).catch(() => undefined);
      if (existing?.isDirectory()) {
        return failed(`${candidate} is a folder, not a file.`);
      }
      /*
       * A file the model could not have read in full is a file it cannot be replacing.
       *
       * `read_file` returns an eighth of the window and says when it stopped, so a large
       * file arrives here as its first few kilobytes. A whole-file write of what came
       * back would then store the part and lose everything after it — permanently, since
       * there is no bin — behind an approval card that only says a file would change.
       * The size is the honest test: if the file is bigger than a full read, its
       * contents were never sent.
       */
      const fullRead = readLimitBytes(context.contextTokens);
      if (existing !== undefined && existing.size > fullRead) {
        return failed(
          `"${candidate}" is ${String(existing.size)} bytes, and a read returns at most ` +
            `${String(fullRead)} on this model's window — so the whole file was never ` +
            'sent. Writing it back would store only the part you saw and lose the rest. ' +
            'Call edit_file with the text you want to change instead.',
        );
      }
      // A missing parent is created, because a model asked to write a file in a
      // folder it just made should not have to ask twice. The path is already
      // confined, so this cannot create anything outside the Space.
      await mkdir(dirname(target.path), {recursive: true});
      await writeFile(target.path, content, 'utf8');
      return ok(
        `${existing === undefined ? 'Created' : 'Replaced'} ${candidate} (${content.length} characters).`,
      );
    } catch (error) {
      return failed(
        `Could not write "${candidate}": ${String((error as Error).message)}`,
      );
    }
  },
};

/**
 * The tool for changing part of a file.
 *
 * A whole-file write is the wrong shape for a small model on a small window: it has to
 * re-emit everything — which costs the file's tokens a second time, and drifts while it
 * does — and it cannot be used at all on a file larger than one read. A search and
 * replace carries only the part that changes, so the file's size stops being the
 * model's problem.
 *
 * It refuses ambiguity rather than picking the first match. A snippet that appears
 * twice is a snippet that has not said which one it means, and a silent guess is a
 * change in a place nobody asked for. That refusal is why this needs no revision
 * number: if the file moved under the model, the snippet is now absent or doubled and
 * the call fails instead of landing somewhere wrong.
 */
export const editFileTool: ToolDefinition = {
  name: 'edit_file',
  description:
    'Replace one exact piece of text inside a file and leave the rest of it alone. ' +
    'Send the smallest snippet that is unique, plus what it becomes — not the whole ' +
    'file. Use this instead of write_file when the file is large, or when only part of ' +
    'it should change. It refuses when the snippet is absent or appears more than ' +
    'once, so read the file first if it is not clear which occurrence you mean.',
  parameters: z.object({
    path: z.string().describe('The file to change, relative to the Space.'),
    find: z
      .string()
      .min(1)
      .describe(
        'The exact text to replace. Must appear exactly once in the file.',
      ),
    replace: z.string().describe('What that text becomes. Empty deletes it.'),
  }),
  requiresWorkspace: true,
  // A change to a file somebody has, so it asks every time — the same rule write_file
  // follows, and the reason there is no "recently approved" shortcut anywhere.
  needsApproval: () => true,
  execute: async (args, context): Promise<ToolOutcome> => {
    const candidate = typeof args.path === 'string' ? args.path : '';
    const find = typeof args.find === 'string' ? args.find : '';
    const replace = typeof args.replace === 'string' ? args.replace : '';
    if (candidate.length === 0) {
      return failed('edit_file needs a path.');
    }
    if (find.length === 0) {
      return failed(
        'edit_file needs the text to replace. To rewrite a whole small file, use write_file.',
      );
    }
    if (find === replace) {
      return failed(
        'The replacement is the same text, so there is nothing to change.',
      );
    }
    const target = await resolved(context, candidate);
    if ('problem' in target) {
      return failed(target.problem);
    }
    try {
      const info = await stat(target.path);
      if (!info.isFile()) {
        return failed(`${candidate} is a folder, not a file.`);
      }
      if (info.size > MAX_EDIT_BYTES) {
        return failed(
          `${candidate} is ${String(info.size)} bytes, which is more than this tool will ` +
            `read in one go (${String(MAX_EDIT_BYTES)}).`,
        );
      }
      const body = await readFile(target.path, 'utf8');
      const occurrences = body.split(find).length - 1;
      if (occurrences === 0) {
        return failed(
          `That text is not in ${candidate}. Read the file to see it as it is rather ` +
            'than as you remember it.',
        );
      }
      if (occurrences > 1) {
        return failed(
          `That text appears ${String(occurrences)} times in ${candidate}. Send a longer ` +
            'snippet that only matches the place you mean.',
        );
      }
      const after = body.replace(find, replace);
      await writeFile(target.path, after, 'utf8');
      /*
       * The answer quotes the line as it now reads. Without it the model has to read
       * the file back to find out whether its change is the one it meant, and this
       * model read it back and then made the same edit again — a call that failed
       * because the text it was looking for had already been replaced. A tool that
       * says "1 place changed" and nothing else leaves the only confirmation to a
       * second call.
       */
      const changed = replace.length === 0 ? undefined : lineAround(after, replace);
      return ok(
        `Changed 1 place in ${candidate} (${String(find.length)} characters replaced, ` +
          `${String(info.size - find.length + replace.length)} bytes now).` +
          (changed === undefined
            ? ''
            : ` The line now reads: "${changed.slice(0, MAX_SEARCH_LINE)}"`),
      );
    } catch (error) {
      return failed(
        `Could not change "${candidate}": ${String((error as Error).message)}`,
      );
    }
  },
};

export const moveFileTool: ToolDefinition = {
  name: 'move_file',
  description:
    'Move or rename one file inside the Space. To rename notes.txt to garden.txt, ' +
    'call it with path "notes.txt" and to "garden.txt". The file keeps one copy ' +
    'and no text is rewritten. The destination folder is created when missing; ' +
    'replacing a file that is already there asks the person first. Folders are not ' +
    'moved.',
  parameters: z.object({
    path: z.string().describe('The file to move, relative to the Space.'),
    to: z.string().describe('The path it should have afterwards.'),
  }),
  requiresWorkspace: true,
  needsApproval: (args, context) => fileExists({path: args.to}, context),
  execute: async (args, context): Promise<ToolOutcome> => {
    const from = typeof args.path === 'string' ? args.path : '';
    const to = typeof args.to === 'string' ? args.to : '';
    if (from.length === 0 || to.length === 0) {
      return failed('move_file needs both a path and a destination.');
    }
    const source = await resolved(context, from);
    if ('problem' in source) {
      return failed(source.problem);
    }
    const destination = await resolved(context, to);
    if ('problem' in destination) {
      return failed(destination.problem);
    }
    try {
      const info = await stat(source.path);
      if (info.isDirectory()) {
        return failed('Only files are moved, not folders.');
      }
    } catch {
      return failed(`There is no file "${from}" in this Space.`);
    }
    try {
      await mkdir(dirname(destination.path), {recursive: true});
      await rename(source.path, destination.path);
      return ok(`Moved ${from} to ${to}.`);
    } catch (error) {
      return failed(
        `Could not move "${from}": ${String((error as Error).message)}`,
      );
    }
  },
};

export const deleteFileTool: ToolDefinition = {
  name: 'delete_file',
  description:
    'Delete one file from the Space, for good. There is no bin to get it back ' +
    'from, so this asks the person every single time. Name the file you are ' +
    'deleting, and never use a shell command to do this instead.',
  parameters: z.object({
    path: z.string().describe('The file to delete, relative to the Space.'),
  }),
  requiresWorkspace: true,
  // Every time, with no exception: an unlink cannot be undone, so the card is the
  // only thing standing between a plausible sentence and a lost file.
  needsApproval: () => true,
  execute: async (args, context): Promise<ToolOutcome> => {
    const candidate = typeof args.path === 'string' ? args.path : '';
    if (candidate.length === 0) {
      return failed('delete_file needs a path.');
    }
    const target = await resolved(context, candidate);
    if ('problem' in target) {
      return failed(target.problem);
    }
    try {
      const info = await stat(target.path);
      if (info.isDirectory()) {
        return failed('delete_file removes one file, not a folder.');
      }
      await unlink(target.path);
      return ok(`Deleted ${candidate}.`);
    } catch {
      return failed(`There is no file "${candidate}" in this Space.`);
    }
  },
};

/** Whether a path in the Space is already a file. */
async function fileExists(
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<boolean> {
  const candidate = typeof args.path === 'string' ? args.path : '';
  if (candidate.length === 0) {
    return false;
  }
  try {
    const target = await resolveInsideWorkspace(
      context.workspaceRoot,
      candidate,
    );
    const info = await stat(target);
    return info.isFile();
  } catch {
    return false;
  }
}

/**
 * The lines of one file that contain the needle, as `path:line: text`.
 *
 * The text is the file's line as it is, not trimmed and not shortened until it has to
 * be. The first version trimmed it, and the result was a search that reported a line
 * in a form the file does not contain: `  status: draft` came back as `status: draft`,
 * so a model that pasted the hit into `edit_file` was told the text was not in the
 * file, and went looking again for what it had already been shown. A search result is
 * something a model copies, so it has to be copyable.
 *
 * A line too long to show whole is cut with a visible `…`, and a file too large to
 * scan at all is reported as skipped rather than answering as if it were empty.
 */
async function matchingLines(
  absolute: string,
  needle: string,
  context: ToolContext,
): Promise<{lines: string[]; skipped?: number}> {
  try {
    const info = await stat(absolute);
    if (info.size > MAX_SEARCH_BYTES) {
      return {lines: [], skipped: info.size};
    }
    const body = await readFile(absolute);
    // A null byte in the first stretch is the cheapest reliable sign of binary.
    if (body.subarray(0, 4096).includes(0)) {
      return {lines: []};
    }
    const path = shown(context, absolute);
    const out: string[] = [];
    const lines = body.toString('utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      if (line.toLowerCase().includes(needle)) {
        out.push(
          `${path}:${String(index + 1)}: ${
            line.length > MAX_SEARCH_LINE
              ? `${line.slice(0, MAX_SEARCH_LINE)}…`
              : line
          }`,
        );
      }
    }
    return {lines: out};
  } catch {
    return {lines: []};
  }
}

export const CORE_TOOLS: readonly ToolDefinition[] = [
  currentTime,
  readFileTool,
  listDir,
  searchFiles,
  writeFileTool,
  editFileTool,
  moveFileTool,
  deleteFileTool,
];

/**
 * Every tool a turn may be offered.
 *
 * One list, so a tool cannot exist for the driver and not for the prompt: the
 * instruction is built from what the request carries.
 */
export const ALL_TOOLS: readonly ToolDefinition[] = [
  ...CORE_TOOLS,
  updateMemoryTool,
  askUserTool,
];

/** The tool a call names, or undefined when this build does not have it. */
export function toolNamed(name: string): ToolDefinition | undefined {
  return ALL_TOOLS.find((tool) => tool.name === name);
}
