/**
 * The conversation files.
 *
 * One JSONL file per conversation, appended to and never rewritten. The rail is
 * derived from these files rather than from an index beside them, which is a
 * decision about a specific failure: the previous build kept a session index, and
 * a corrupt index plus an unguarded write turned every conversation the person
 * had into an empty sidebar on the next message. A file per conversation cannot
 * get out of step with itself, and reading a handful of them at startup costs
 * nothing that a rewrite of a single index would have saved.
 *
 * A malformed line is refused rather than skipped: half a conversation presented
 * as a whole one is a lie the window cannot detect, and a silent skip is how a
 * thread loses the message that explains it.
 */
import {appendFile, mkdir, readFile, readdir, stat} from 'node:fs/promises';
import {join} from 'node:path';

import {parseSessionEvent} from './events.js';
import type {SessionEvent} from './events.js';
import type {SessionSummary} from './protocol.js';

/** The log could not be read, and the reason is worth showing. */
export class SessionLogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionLogError';
  }
}

/**
 * A session id is used as a filename, so it is not taken from a caller on trust.
 *
 * A window can ask for a conversation by id, and an id of `../../etc/passwd` is a
 * path that leaves the folder. The generator only ever makes lowercase hex, so
 * anything else is refused rather than sanitised — a rewritten id would open a
 * different conversation than the one that was asked for.
 */
const SESSION_ID =
  /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;

export function isSessionId(candidate: string): boolean {
  return SESSION_ID.test(candidate);
}

function assertSessionId(sessionId: string): void {
  if (!isSessionId(sessionId)) {
    throw new SessionLogError(`"${sessionId}" is not a conversation id.`);
  }
}

export class FileSessionStore {
  private readonly root: string;
  /** One append at a time per file, so two turns cannot interleave lines. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(root: string) {
    this.root = root;
  }

  private pathFor(sessionId: string): string {
    assertSessionId(sessionId);
    return join(this.root, `${sessionId}.jsonl`);
  }

  async has(sessionId: string): Promise<boolean> {
    try {
      await stat(this.pathFor(sessionId));
      return true;
    } catch {
      return false;
    }
  }

  /** Every event in a conversation, oldest first. Throws on a damaged line. */
  async read(sessionId: string): Promise<SessionEvent[]> {
    const path = this.pathFor(sessionId);
    let body: string;
    try {
      body = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as {code?: string}).code === 'ENOENT') {
        return [];
      }
      throw new SessionLogError(
        `Could not read this conversation: ${String((error as Error).message)}`,
      );
    }

    const events: SessionEvent[] = [];
    const lines = body.split('\n');
    for (const [index, line] of lines.entries()) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new SessionLogError(
          `This conversation is damaged at line ${index + 1}: it is not JSON.`,
        );
      }
      const result = parseSessionEvent(parsed);
      if (!result.ok) {
        throw new SessionLogError(
          `This conversation is damaged at line ${index + 1}: ${result.problem}.`,
        );
      }
      events.push(result.event);
    }
    return events;
  }

  /** Appends, in order, waiting for any append already in flight to this file. */
  async append(
    sessionId: string,
    events: readonly SessionEvent[],
  ): Promise<void> {
    if (events.length === 0) {
      return;
    }
    const path = this.pathFor(sessionId);
    const body = `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;

    const previous = this.queues.get(sessionId) ?? Promise.resolve();
    const next = previous.then(async () => {
      await mkdir(this.root, {recursive: true});
      await appendFile(path, body, 'utf8');
    });
    // A failed append must not poison the queue for the next one.
    this.queues.set(
      sessionId,
      next.catch(() => undefined),
    );
    await next;
  }

  /**
   * The conversations the rail lists, newest first.
   *
   * A file with no `session.created` is not listed: it has no title, so it is a
   * turn that started and stopped before it said what it was, and showing it
   * would be a row nobody can name.
   */
  async list(): Promise<SessionSummary[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return [];
    }

    const summaries: SessionSummary[] = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) {
        continue;
      }
      const sessionId = name.slice(0, -'.jsonl'.length);
      if (!isSessionId(sessionId)) {
        continue;
      }
      let grown: Date;
      try {
        grown = (await stat(this.pathFor(sessionId))).mtime;
      } catch {
        continue;
      }
      try {
        const events = await this.read(sessionId);
        const created = events.find(
          (event) => event.type === 'session.created',
        );
        if (created === undefined) {
          /*
           * No title, so no row: a turn that started and stopped before it said what
           * it was has nothing a rail could call it. This is the one silence that is
           * not a report — the alternative is a list of filenames.
           */
          continue;
        }
        summaries.push({
          id: sessionId,
          title: created.title,
          ...(created.spaceId === undefined ? {} : {spaceId: created.spaceId}),
          messageCount: events.filter(
            (event) =>
              event.type === 'user.message' ||
              event.type === 'assistant.message',
          ).length,
          updatedAt: grown.toISOString(),
        });
      } catch (error) {
        /*
         * A damaged file is listed with the line it is damaged at, not skipped.
         *
         * Skipping it made the report unreachable: the error message is what opening
         * the conversation answers with, and a conversation that is not in the list
         * cannot be opened. The person saw a thread vanish instead of a thread that
         * needs a hand.
         */
        summaries.push({
          id: sessionId,
          title: 'Damaged conversation',
          messageCount: 0,
          updatedAt: grown.toISOString(),
          problem:
            error instanceof Error ? error.message : String(error),
        });
      }
    }

    return summaries.sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    );
  }
}
