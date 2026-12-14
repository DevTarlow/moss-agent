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
import {randomUUID} from 'node:crypto';
import {appendFile, mkdir, readFile, readdir, stat, unlink} from 'node:fs/promises';
import {join} from 'node:path';

import {parseSessionEvent, pendingGatesIn, pendingQuestionsIn} from './events.js';
import type {SessionEvent} from './events.js';
import type {SessionSearchHit, SessionSummary} from './protocol.js';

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
  /**
   * What each file said last time it was read, keyed by what it said it was.
   *
   * Not the index beside the files that invariant 12 is about: this holds nothing the
   * files do not, it is thrown away when the process ends, and it is invalidated by the
   * file's own mtime and size rather than by anybody remembering to update it. It exists
   * because `list()` runs on every turn start, approval and compaction, and it used to
   * read and parse every conversation in full each time. Forty conversations of 200 KB
   * is eight megabytes of JSON per message, in the process that runs the turn.
   */
  private readonly summaries = new Map<
    string,
    {mtimeMs: number; size: number; summary: SessionSummary}
  >();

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
      // The file just changed, so what it said is no longer what it says.
      this.summaries.delete(sessionId);
    });
    // A failed append must not poison the queue for the next one.
    this.queues.set(
      sessionId,
      next.catch(() => undefined),
    );
    await next;
  }

  /** Where a conversation lives, for the sentence that confirms deleting it. */
  filePath(sessionId: string): string {
    return this.pathFor(sessionId);
  }

  /**
   * Renames a conversation by appending the fact.
   *
   * The log is never rewritten, so the first line still holds the message that started
   * the conversation and the newest `session.renamed` is the name. That is the whole
   * mechanism: `list()` reads the last one and calls it the title.
   */
  async rename(sessionId: string, title: string): Promise<void> {
    await this.append(sessionId, [
      {
        id: randomUUID(),
        sessionId,
        at: new Date().toISOString(),
        type: 'session.renamed',
        title,
      },
    ]);
  }

  /**
   * Takes a conversation out of the rail, or puts it back.
   *
   * Appended for the same reason a rename is, and reversible for a better one: archive
   * is what a person reaches for when they are done with a conversation and not ready to
   * destroy it, and a hidden file costs a few kilobytes.
   */
  async archive(sessionId: string, archived: boolean): Promise<void> {
    await this.append(sessionId, [
      {
        id: randomUUID(),
        sessionId,
        at: new Date().toISOString(),
        type: 'session.archived',
        archived,
      },
    ]);
  }

  /**
   * Deletes a conversation.
   *
   * The one destructive act in this app, and the only place a conversation file is not
   * appended to. A file that is already gone is not an error — the row somebody clicked
   * came from a list read a moment earlier, and a second click on a deleted row is not a
   * fault worth a message.
   */
  async remove(sessionId: string): Promise<void> {
    try {
      await unlink(this.pathFor(sessionId));
      this.summaries.delete(sessionId);
    } catch (error) {
      if ((error as {code?: string}).code === 'ENOENT') {
        return;
      }
      throw new SessionLogError(
        `Could not delete this conversation: ${String((error as Error).message)}`,
      );
    }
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
      let changed: Awaited<ReturnType<typeof stat>>;
      try {
        changed = await stat(this.pathFor(sessionId));
      } catch {
        continue;
      }
      const grown = changed.mtime;
      const known = this.summaries.get(sessionId);
      if (
        known !== undefined &&
        known.mtimeMs === changed.mtimeMs &&
        known.size === changed.size
      ) {
        summaries.push(known.summary);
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
        /*
         * The name and whether it is archived come out of the log, newest fact last:
         * the created line names it, any rename supersedes it, and any archive hides it.
         */
        let title = created.title;
        let archived = false;
        for (const event of events) {
          if (event.type === 'session.renamed') {
            title = event.title;
          }
          if (event.type === 'session.archived') {
            archived = event.archived;
          }
        }
        const summary: SessionSummary = {
          id: sessionId,
          title,
          ...(created.spaceId === undefined ? {} : {spaceId: created.spaceId}),
          ...(created.botId === undefined ? {} : {botId: created.botId}),
          ...(created.kind === undefined ? {} : {kind: created.kind}),
          ...(created.memberBotIds === undefined
            ? {}
            : {memberBotIds: created.memberBotIds}),
          ...(created.leadBotId === undefined
            ? {}
            : {leadBotId: created.leadBotId}),
          archived,
          /*
           * A running turn is the engine's fact and not a file's, so the main process
           * fills this in. The store cannot see one, which is why it says none is
           * running rather than leaving the field to be remembered.
           */
          running: false,
          waiting:
            pendingGatesIn(events).length + pendingQuestionsIn(events).length,
          ...(badEnding(events) === undefined
            ? {}
            : {lastTurn: badEnding(events)}),
          messageCount: events.filter(
            (event) =>
              event.type === 'user.message' ||
              event.type === 'assistant.message',
          ).length,
          updatedAt: grown.toISOString(),
        };
        this.summaries.set(sessionId, {
          mtimeMs: changed.mtimeMs,
          size: changed.size,
          summary,
        });
        summaries.push(summary);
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
          archived: false,
          running: false,
          waiting: 0,
          messageCount: 0,
          updatedAt: grown.toISOString(),
          problem:
            error instanceof Error ? error.message : String(error),
        });
      }
    }

    /* A conversation that is no longer there must not be remembered as one that is. */
    const present = new Set(summaries.map((summary) => summary.id));
    for (const id of [...this.summaries.keys()]) {
      if (!present.has(id)) {
        this.summaries.delete(id);
      }
    }

    return summaries.sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    );
  }

  /**
   * Full-text search across stored conversation titles and message bodies.
   * Skips archived sessions, delegation child traces, and unreadable logs.
   */
  async search(query: string, limit = 20): Promise<SessionSearchHit[]> {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) {
      return [];
    }
    const maxHits = Math.max(1, Math.min(50, limit));
    const list = await this.list();
    const hits: SessionSearchHit[] = [];

    for (const summary of list) {
      if (hits.length >= maxHits) {
        break;
      }
      if (
        summary.archived ||
        summary.kind === 'delegation' ||
        summary.problem !== undefined
      ) {
        continue;
      }
      if (summary.title.toLowerCase().includes(needle)) {
        hits.push({
          sessionId: summary.id,
          title: summary.title,
          ...(summary.spaceId === undefined ? {} : {spaceId: summary.spaceId}),
          ...(summary.botId === undefined ? {} : {botId: summary.botId}),
          snippet: summary.title,
          at: summary.updatedAt,
        });
        continue;
      }
      try {
        const events = await this.read(summary.id);
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const ev = events[i];
          if (
            ev === undefined ||
            (ev.type !== 'user.message' && ev.type !== 'assistant.message')
          ) {
            continue;
          }
          const idx = ev.text.toLowerCase().indexOf(needle);
          if (idx === -1) {
            continue;
          }
          const start = Math.max(0, idx - 40);
          const end = Math.min(ev.text.length, idx + needle.length + 80);
          const prefix = start > 0 ? '…' : '';
          const suffix = end < ev.text.length ? '…' : '';
          hits.push({
            sessionId: summary.id,
            title: summary.title,
            ...(summary.spaceId === undefined ? {} : {spaceId: summary.spaceId}),
            ...(summary.botId === undefined ? {} : {botId: summary.botId}),
            snippet: `${prefix}${ev.text.slice(start, end).replace(/\s+/gu, ' ').trim()}${suffix}`,
            at: ev.at,
          });
          break;
        }
      } catch {
        // Damaged logs are already surfaced by `list()`.
      }
    }
    return hits;
  }
}

/**
 * How the newest finished turn ended, when it ended badly.
 *
 * Walking backwards rather than forwards, because the answer is about the end of the
 * conversation: a failure five turns ago that was followed by three good answers is not
 * something a row should still be saying.
 */
function badEnding(
  events: readonly SessionEvent[],
): 'failed' | 'aborted' | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) {
      continue;
    }
    if (event.type === 'turn.failed') {
      return 'failed';
    }
    if (event.type === 'turn.aborted') {
      return 'aborted';
    }
    if (event.type === 'turn.completed') {
      return undefined;
    }
  }
  return undefined;
}
