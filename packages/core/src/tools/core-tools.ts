/**
 * The tools a turn can be offered.
 *
 * Seven, and the number is the point: every schema is tokens out of a 32K window
 * and one more thing a small model can choose wrongly. A capability that is not
 * here is one the person does not have — there is no switch that grants a tool the
 * app cannot run.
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
import {readLimitBytes} from './limits.js';
import {updateMemoryTool} from './memory-tool.js';
import {PathOutsideWorkspaceError, resolveInsideWorkspace} from './paths.js';

const MAX_WRITE_CHARS = 1024 * 1024;
/** The biggest file edit_file will open. It reads the whole thing to search it. */
const MAX_EDIT_BYTES = 4 * 1024 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_SEARCH_RESULTS = 60;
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

/** A path as the person sees it: relative to the Space, always with `/`. */
function shown(context: ToolContext, absolute: string): string {
  const rel = relative(context.workspaceRoot, absolute);
  return rel.length === 0 ? '.' : rel;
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
    'Read a UTF-8 text file inside the Space. The result is capped to a fraction of ' +
    'the model window, because a whole large file does not fit in it, and a cut ' +
    'result says how much was read. Pass that on rather than guessing at the rest.',
  parameters: z.object({
    path: z.string().describe('File to read, relative to the Space.'),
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
      /*
       * The limit follows the window, so the same call in the same Space answers
       * differently on an 8K server and a 32K one. That is the point: the cap exists
       * so one read cannot ask for more than the turn can hold, and a fixed number
       * cannot be right for both.
       */
      const limit = readLimitBytes(context.contextTokens);
      const truncated = body.byteLength > limit;
      const text = body.subarray(0, limit).toString('utf8');
      return ok(
        truncated
          ? `${text}\n\n[truncated: ${String(limit)} of ${String(info.size)} bytes ` +
              `were read — this model's window is ${String(context.contextTokens ?? 'unknown')} ` +
              'tokens, so a larger read would not fit in the turn]'
          : text,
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
    'Answers with paths and the matching lines, capped at 60 results and saying ' +
    'when the cap stopped it. Use this before listing folders one by one.',
  parameters: z.object({
    query: z.string().describe('The word or phrase to look for.'),
    path: z
      .string()
      .optional()
      .describe(
        'Folder to search in, relative to the Space. Defaults to all of it.',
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
    const hits: string[] = [];
    const queue: Array<{path: string; depth: number}> = [
      {path: target.path, depth: 0},
    ];
    let scanned = 0;

    while (queue.length > 0 && hits.length < MAX_SEARCH_RESULTS) {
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
          break;
        }
        if (entry.name.toLowerCase().includes(needle)) {
          hits.push(shown(context, absolute));
        }
        for (const line of await matchingLines(absolute, needle)) {
          if (hits.length >= MAX_SEARCH_RESULTS) {
            break;
          }
          hits.push(line);
        }
      }
    }

    if (hits.length === 0) {
      return ok(`Nothing in this Space matches "${query}".`);
    }
    const capped =
      hits.length >= MAX_SEARCH_RESULTS
        ? `\n[stopped at ${MAX_SEARCH_RESULTS} results; narrow the search]`
        : '';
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
      await writeFile(target.path, body.replace(find, replace), 'utf8');
      return ok(
        `Changed 1 place in ${candidate} (${String(find.length)} characters replaced, ` +
          `${String(info.size - find.length + replace.length)} bytes now).`,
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

/** The lines of one file that contain the needle, as `path:line: text`. */
async function matchingLines(
  absolute: string,
  needle: string,
): Promise<string[]> {
  try {
    const info = await stat(absolute);
    if (info.size > MAX_SEARCH_BYTES) {
      return [];
    }
    const body = await readFile(absolute);
    // A null byte in the first stretch is the cheapest reliable sign of binary.
    if (body.subarray(0, 4096).includes(0)) {
      return [];
    }
    const out: string[] = [];
    const lines = body.toString('utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      if (line.toLowerCase().includes(needle)) {
        out.push(`${absolute}:${index + 1}: ${line.trim().slice(0, 160)}`);
      }
    }
    return out;
  } catch {
    return [];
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
];

/** The tool a call names, or undefined when this build does not have it. */
export function toolNamed(name: string): ToolDefinition | undefined {
  return ALL_TOOLS.find((tool) => tool.name === name);
}
