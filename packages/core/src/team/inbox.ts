/**
 * Silent teammate inbox for `note_bot`.
 *
 * A bot can leave a short, non-waking note for another specialist Bot without
 * starting a turn or burning tokens right away. Notes are stored under
 * `<botsRoot>/<botId>.inbox.json` (capped at 10 entries) and drained into the
 * recipient's prompt on its next turn.
 */
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {isBotId} from '../bots/store.js';

export const MAX_INBOX_NOTES = 10;
export const MAX_NOTE_CHARS = 400;

export interface BotNote {
  fromBotId: string;
  fromName: string;
  note: string;
  at: string;
}

export class BotInboxStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private pathFor(botId: string): string {
    if (!isBotId(botId)) {
      throw new Error(`Invalid bot id "${botId}" for inbox.`);
    }
    return join(this.root, `${botId}.inbox.json`);
  }

  async leaveNote(toBotId: string, entry: BotNote): Promise<void> {
    const existing = await this.peek(toBotId);
    const clean: BotNote = {
      fromBotId: entry.fromBotId,
      fromName: entry.fromName.slice(0, 48),
      note: entry.note.trim().slice(0, MAX_NOTE_CHARS),
      at: entry.at,
    };
    const next = [...existing, clean].slice(-MAX_INBOX_NOTES);
    await mkdir(this.root, {recursive: true});
    await writeFile(this.pathFor(toBotId), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  }

  async peek(botId: string): Promise<BotNote[]> {
    if (!isBotId(botId)) {
      return [];
    }
    try {
      const raw = await readFile(this.pathFor(botId), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed.filter(
        (item): item is BotNote =>
          typeof item === 'object' &&
          item !== null &&
          typeof (item as BotNote).note === 'string' &&
          typeof (item as BotNote).fromName === 'string',
      );
    } catch {
      return [];
    }
  }

  /** Reads and clears pending notes once delivered to a turn. */
  async drain(botId: string): Promise<BotNote[]> {
    const notes = await this.peek(botId);
    if (notes.length === 0) {
      return [];
    }
    await mkdir(this.root, {recursive: true});
    await writeFile(this.pathFor(botId), '[]\n', 'utf8');
    return notes;
  }
}
