/**
 * What the approval card says, and what it shows.
 *
 * Written here rather than derived from the schema, because the person reading it is
 * deciding whether to lose a file, and a field name is not an answer. `delete_file`
 * says the thing that matters — there is no bin — and every tool that changes text
 * shows the text, because a sentence with a file name in it asks somebody to approve a
 * change they cannot see. That was the card's whole design until this module existed:
 * the tool the model actually uses to edit a file asked for approval with the line
 * "edit_file would change something in the Space", and nothing else.
 *
 * Two rules shape it:
 *
 * **The preview is built from the call's own arguments.** The before-side of a write
 * or a delete is the one exception, and it is a capped read that a failure cannot
 * escape — a card that could stall or refuse to draw is a worse question than no card,
 * so a file that is missing, binary or outside the Space simply has no preview.
 *
 * **Nothing here decides anything.** The gate is `needsApproval`, and it has already
 * said yes by the time this runs. This explains a decision somebody is being asked to
 * make; it does not make it.
 */
import {open} from 'node:fs/promises';

import type {GatePreview} from '../protocol.js';
import type {ToolDefinition} from './contract.js';
import {resolveInsideWorkspace} from './paths.js';
import {formatSkillDocument, slugifySkillName} from './skill-capture.js';

export interface GateDescription {
  hint: string;
  preview?: GatePreview;
}

/** Lines a side of the card shows before it is cut. */
const MAX_PREVIEW_LINES = 8;
/** Characters a side of the card shows before it is cut, after the lines. */
const MAX_PREVIEW_CHARS = 600;
/** How much of an existing file is read to show the person what is there now. */
const MAX_READ_BYTES = 4096;

/** A string argument, or nothing. Args arrive as unknown and may be anything. */
function asText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * The start of a piece of text, cut visibly.
 *
 * Both limits are shown as one `…` rather than explained: the card exists to give
 * somebody the gist of a change, and the full text is one read away for the model.
 */
function excerpt(body: string): string | undefined {
  const lines = body.split('\n');
  let kept = lines.slice(0, MAX_PREVIEW_LINES).join('\n');
  const forLines = lines.length > MAX_PREVIEW_LINES;
  const forChars = kept.length > MAX_PREVIEW_CHARS;
  if (forChars) {
    kept = kept.slice(0, MAX_PREVIEW_CHARS);
  }
  const shown = kept.replace(/\s+$/u, '');
  if (shown.length === 0) {
    return undefined;
  }
  return forLines || forChars ? `${shown}…` : shown;
}

/** A size a person can weigh: bytes, then kilobytes, without false precision. */
function humanBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${String(bytes)} bytes`;
  }
  const kilobytes = bytes / 1024;
  return kilobytes < 100
    ? `${kilobytes.toFixed(1)} KB`
    : `${String(Math.round(kilobytes))} KB`;
}

/** The card's two sides, or nothing when there is nothing worth showing. */
function previewOf(
  parts: {
    before?: string;
    after?: string;
    note?: string;
    beforeLabel?: string;
    afterLabel?: string;
  },
): GatePreview | undefined {
  const hasBefore = parts.before !== undefined;
  const hasAfter = parts.after !== undefined;
  if (!hasBefore && !hasAfter && parts.note === undefined) {
    return undefined;
  }
  return {
    ...(hasBefore
      ? {before: parts.before ?? '', beforeLabel: parts.beforeLabel ?? 'now'}
      : {}),
    ...(hasAfter
      ? {after: parts.after ?? '', afterLabel: parts.afterLabel ?? 'after'}
      : {}),
    ...(parts.note === undefined ? {} : {note: parts.note}),
  };
}

interface ExistingFile {
  /** The first stretch, for the card. Absent when it is not readable as text. */
  text?: string;
  bytes: number;
}

/**
 * What is in a file now, as far as the card needs to know.
 *
 * The read is bounded and the whole thing is a try: the path may leave the Space, the
 * file may have gone since the model read it, and the file may be a picture. None of
 * those is a reason for the person to get no card — only for the card to show less.
 */
async function existingFile(
  workspaceRoot: string | undefined,
  candidate: unknown,
): Promise<ExistingFile | undefined> {
  if (workspaceRoot === undefined || typeof candidate !== 'string') {
    return undefined;
  }
  try {
    const absolute = await resolveInsideWorkspace(workspaceRoot, candidate);
    const handle = await open(absolute, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        return undefined;
      }
      const window = Buffer.alloc(Math.min(info.size, MAX_READ_BYTES));
      await handle.read(window, 0, window.length, 0);
      // A null byte is the cheapest reliable sign of binary: a picture has no
      // "content now" a person can read, and showing mojibake would be a lie about it.
      if (window.subarray(0, 4096).includes(0)) {
        return {bytes: info.size};
      }
      return {text: excerpt(window.toString('utf8')), bytes: info.size};
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * The sentence and the preview for one gated call.
 *
 * Every branch is a call a person can be asked about, and the fallback is the old
 * sentence: a tool added later gets a card that is vague rather than wrong.
 */
export async function describeGate(
  definition: ToolDefinition,
  args: Record<string, unknown>,
  workspaceRoot: string | undefined,
): Promise<GateDescription> {
  const path = asText(args.path) ?? 'that file';

  switch (definition.name) {
    case 'delete_file': {
      const now = await existingFile(workspaceRoot, args.path);
      return {
        hint: `This deletes ${path} for good. There is no bin to get it back from.`,
        preview: previewOf({
          before: now?.text,
          beforeLabel: 'you have now',
          note: now === undefined ? undefined : humanBytes(now.bytes),
        }),
      };
    }

    case 'write_file': {
      const now = await existingFile(workspaceRoot, args.path);
      const replacement = asText(args.content) ?? '';
      return {
        hint:
          now === undefined
            ? `This creates ${path}.`
            : `This replaces everything in ${path}. What is in it now will be gone.`,
        preview: previewOf({
          before: now?.text,
          after: excerpt(replacement),
          afterLabel: now === undefined ? 'the new file' : 'after',
          note:
            now === undefined
              ? humanBytes(replacement.length)
              : `${humanBytes(now.bytes)} becoming ${humanBytes(replacement.length)}`,
        }),
      };
    }

    case 'edit_file': {
      const find = asText(args.find);
      const replace = asText(args.replace);
      /*
       * A trailing newline ends the last line rather than starting an empty one, which
       * is how a person counts: "a\nb\n" is two lines, and a card saying three would be
       * a small lie in the one sentence it exists to get right.
       */
      const lines = (text: string | undefined): number => {
        if (text === undefined || text.length === 0) {
          return 0;
        }
        const breaks = text.split('\n').length;
        return text.endsWith('\n') ? breaks - 1 : breaks;
      };
      return {
        hint: `This changes part of ${path}. The rest of the file is left alone.`,
        preview: previewOf({
          before: find === undefined ? undefined : excerpt(find),
          after: replace === undefined ? undefined : excerpt(replace),
          note: `${String(lines(find))} ${lines(find) === 1 ? 'line' : 'lines'} becoming ${String(lines(replace))}`,
        }),
      };
    }

    case 'move_file': {
      const to = asText(args.to) ?? 'somewhere else';
      const now = await existingFile(workspaceRoot, args.to);
      return {
        hint:
          now === undefined
            ? `This moves ${path} to ${to}.`
            : `This moves ${path} to ${to}, replacing what is there.`,
        preview: previewOf({
          before: now?.text,
          beforeLabel: `what is in ${to} now`,
          note: now === undefined ? undefined : humanBytes(now.bytes),
        }),
      };
    }

    case 'propose_bot': {
      const name = asText(args.name) ?? 'New bot';
      const role = asText(args.role) ?? '';
      const preset = asText(args.permissionPreset) ?? 'ask-writes';
      const instructions = asText(args.instructions);
      return {
        hint: `This creates a new specialist bot "${name}"${role.length > 0 ? ` (${role})` : ''} with ${preset} permissions.`,
        preview: previewOf({
          after: instructions === undefined ? undefined : excerpt(instructions),
          afterLabel: 'instructions',
          note: `Permissions: ${preset}`,
        }),
      };
    }

    case 'propose_room': {
      const name = asText(args.name) ?? 'Team Room';
      const members = Array.isArray(args.memberBotIds)
        ? args.memberBotIds.filter((x): x is string => typeof x === 'string').join(', ')
        : '';
      return {
        hint: `This creates a Team Room "${name}" with bots: ${members || '(none listed)'}.`,
      };
    }

    case 'propose_skill': {
      const slug = slugifySkillName(asText(args.name) ?? 'skill') || 'skill';
      const description = asText(args.description) ?? '';
      const body = asText(args.body) ?? '';
      const doc = formatSkillDocument({slug, description, body});
      const relative = `.agents/skills/${slug}/SKILL.md`;
      return {
        hint: `This saves a reusable Space skill at ${relative}.`,
        preview: previewOf({
          after: excerpt(doc),
          afterLabel: relative,
          note: humanBytes(doc.length),
        }),
      };
    }

    case 'run_command': {
      const command = asText(args.command) ?? '';
      const timeout =
        typeof args.timeoutSeconds === 'number' && Number.isFinite(args.timeoutSeconds)
          ? `${String(Math.round(args.timeoutSeconds))}s timeout`
          : '30s timeout';
      return {
        hint: `This runs a shell command with your account's access to the machine, starting in the active Space folder. It is not confined to the Space.`,
        preview: previewOf({
          after: excerpt(command),
          afterLabel: 'command',
          note:
            workspaceRoot === undefined
              ? timeout
              : `${workspaceRoot} · ${timeout}`,
        }),
      };
    }

    default:
      if (definition.name.startsWith('mcp_')) {
        return {
          hint: `This calls external MCP tool "${definition.name}".`,
          preview: previewOf({
            after: excerpt(JSON.stringify(args, null, 2)),
            afterLabel: 'arguments',
          }),
        };
      }
      return {
        hint: `${definition.name} would change something in the Space.`,
      };
  }
}
