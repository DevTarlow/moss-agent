/**
 * The bytes a turn was about to destroy.
 *
 * A file tool that overwrites, moves or deletes runs after the person has
 * approved it, and until this store existed the approval was the only undo. The
 * store copies what the tool is about to lose into the app's own data directory,
 * keyed by conversation and turn, so the turn's message can offer to put it
 * back. It is not a trash can: it keeps the last few turns and then forgets,
 * because a checkpoint nobody will undo is a second copy of the folder growing
 * forever.
 *
 * **Nothing here can fail a tool.** Every write is best effort and swallowed:
 * a checkpoint that cannot be taken means the Undo row is absent or partial,
 * which is a smaller loss than refusing a write the person approved because a
 * cache directory was read-only.
 *
 * **The manifest records the state undo must find, not just the copy.** A
 * person can edit a file after the turn; restoring over that edit would throw
 * away work the turn never touched. So each entry carries the hash the tool left
 * (or "absent" for a delete), and the undo refuses a file that no longer
 * matches with a sentence naming it.
 *
 * The store lives under user data, never inside the working folder: it is the
 * app's own record, and `Reset Marimo Bot` must be able to erase it with the
 * rest of the app's data.
 */
import {createHash, randomUUID} from 'node:crypto';
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';

import {z} from 'zod';

import {resolveInsideWorkspace} from '@marimo/agent';
import type {CheckpointRequest} from '@marimo/agent';
import type {CheckpointTurn, CheckpointUndo} from '@marimo/protocol';

/** A copy larger than this is recorded but not taken, and its undo refuses. */
const MAX_COPY_BYTES = 8 * 1024 * 1024;

/** How many turns one conversation keeps before the oldest is forgotten. */
const MAX_TURNS = 20;

/** A roof on one conversation's copies, so one huge turn cannot fill the disk. */
const MAX_SESSION_BYTES = 256 * 1024 * 1024;

const MANIFEST = 'manifest.json';

const entrySchema = z.object({
  action: z.enum(['write', 'move', 'rename', 'delete']),
  path: z.string().min(1),
  to: z.string().optional(),
  copy: z.string().optional(),
  beforeHash: z.string().optional(),
  beforeBytes: z.number().int().nonnegative().optional(),
  replaced: z
    .object({
      copy: z.string(),
      hash: z.string(),
      bytes: z.number().int().nonnegative(),
    })
    .optional(),
  /*
   * Absent only when the entry is skipped: a file too large to copy has no
   * state the undo can verify, and the undo refuses it by name instead.
   */
  expect: z
    .union([
      z.object({kind: z.literal('content'), hash: z.string().min(1)}),
      z.object({kind: z.literal('absent')}),
    ])
    .optional(),
  skipped: z.enum(['too-large']).optional(),
});

const manifestSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  profileId: z.string().min(1),
  workspaceRoot: z.string().min(1),
  createdAt: z.string().min(1),
  undoneAt: z.string().optional(),
  entries: z.array(entrySchema),
  commands: z.array(z.string()),
});

type Entry = z.infer<typeof entrySchema>;
type Manifest = z.infer<typeof manifestSchema>;

export interface CheckpointRef {
  sessionId: string;
  turnId: string;
  profileId: string;
  workspaceRoot: string;
}

/** What the engine's tools get: a capture call and a note that a command ran. */
export interface CheckpointWriterHandle {
  capture(request: CheckpointRequest): Promise<void>;
  noteCommand(command: string): Promise<void>;
}

export class CheckpointStore {
  constructor(
    private readonly options: {root: string; now?: () => Date},
  ) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /**
   * The writer a turn's tools carry.
   *
   * Bound to one turn, so two calls in the same conversation cannot file under
   * each other, and every failure is swallowed here rather than at each tool.
   */
  writerFor(ref: CheckpointRef): CheckpointWriterHandle {
    return {
      capture: async (request) => {
        await this.capture(ref, request).catch(() => undefined);
      },
      noteCommand: async (command) => {
        await this.noteCommand(ref, command).catch(() => undefined);
      },
    };
  }

  /** One conversation's turns, newest first, for the transcript's Undo rows. */
  async turnsForSession(
    sessionId: string,
    workspaceRoot: string,
  ): Promise<CheckpointTurn[]> {
    const sessionDir = join(this.options.root, safeSegment(sessionId));
    let names: string[];
    try {
      names = await readdir(sessionDir);
    } catch {
      return [];
    }
    const turns: Array<[CheckpointTurn, string]> = [];
    for (const name of names) {
      const manifest = await this.readManifest(join(sessionDir, name));
      if (
        manifest === undefined ||
        manifest.workspaceRoot !== workspaceRoot ||
        (manifest.entries.length === 0 && manifest.commands.length === 0)
      ) {
        continue;
      }
      const skipped = manifest.entries.find(
        (entry) => entry.skipped !== undefined,
      )?.skipped;
      turns.push([
        {
          turnId: manifest.turnId,
          files: manifest.entries.map((entry) => ({
            path: entry.path,
            action: entry.action,
            restorable: entry.skipped === undefined,
          })),
          canUndo:
            manifest.undoneAt === undefined &&
            manifest.entries.length > 0 &&
            manifest.entries.every((entry) => entry.skipped === undefined),
          ...(skipped === undefined ? {} : {skipped}),
          ranCommand: manifest.commands.length > 0,
        },
        manifest.createdAt,
      ]);
    }
    return turns
      .sort((left, right) => (left[1] < right[1] ? 1 : -1))
      .map(([turn]) => turn);
  }

  /**
   * Puts a turn's files back, newest change first.
   *
   * Every entry is checked against the state the tool left before anything is
   * written; a mismatch leaves that file alone and says why. The whole turn is
   * marked undone even when some files were skipped, because the ones that were
   * restored must not be restored twice.
   */
  async undo(
    sessionId: string,
    turnId: string,
    workspaceRoot: string,
  ): Promise<CheckpointUndo> {
    const dir = this.turnDir(sessionId, turnId);
    const manifest = await this.readManifest(dir);
    if (manifest === undefined) {
      throw new Error('There is no checkpoint for that turn.');
    }
    if (manifest.undoneAt !== undefined) {
      throw new Error('That turn has already been undone.');
    }
    if (manifest.workspaceRoot !== workspaceRoot) {
      throw new Error(
        'This chat’s working folder has changed since that turn, so its files can no longer be put back here.',
      );
    }

    const restored: string[] = [];
    const skipped: Array<{path: string; reason: string}> = [];
    for (const entry of [...manifest.entries].reverse()) {
      try {
        await this.restoreEntry(manifest.workspaceRoot, dir, entry);
        restored.push(entry.path);
      } catch (failure) {
        skipped.push({path: entry.path, reason: describe(failure)});
      }
    }

    manifest.undoneAt = this.now().toISOString();
    await this.writeManifest(dir, manifest);
    return {
      restored,
      skipped,
      ranCommand: manifest.commands.length > 0,
    };
  }

  /** Deletes one conversation's copies, when the conversation is deleted. */
  async forgetSession(sessionId: string): Promise<void> {
    await rm(join(this.options.root, safeSegment(sessionId)), {
      recursive: true,
      force: true,
    });
  }

  private async capture(
    ref: CheckpointRef,
    request: CheckpointRequest,
  ): Promise<void> {
    const dir = this.turnDir(ref.sessionId, ref.turnId);
    await mkdir(dir, {recursive: true});
    const manifest = (await this.readManifest(dir)) ?? this.emptyManifest(ref);
    const entry = await this.buildEntry(dir, manifest.entries.length, ref, request);
    manifest.entries.push(entry);
    await this.writeManifest(dir, manifest);
    await this.prune(ref.sessionId);
  }

  private async noteCommand(
    ref: CheckpointRef,
    command: string,
  ): Promise<void> {
    const dir = this.turnDir(ref.sessionId, ref.turnId);
    await mkdir(dir, {recursive: true});
    const manifest = (await this.readManifest(dir)) ?? this.emptyManifest(ref);
    manifest.commands.push(command.slice(0, 500));
    await this.writeManifest(dir, manifest);
  }

  private async buildEntry(
    dir: string,
    index: number,
    ref: CheckpointRef,
    request: CheckpointRequest,
  ): Promise<Entry> {
    const root = ref.workspaceRoot;
    const target = await resolveInsideWorkspace(root, request.path);

    if (request.action === 'write') {
      const expect = {
        kind: 'content' as const,
        hash: hashOf(Buffer.from(request.content ?? '', 'utf8')),
      };
      const before = await stat(target).catch(() => undefined);
      if (before?.isFile() !== true) {
        return {action: 'write', path: request.path, expect};
      }
      const kept = await this.copyInto(dir, index, target, before.size);
      return {
        action: 'write',
        path: request.path,
        expect,
        beforeHash: kept.hash,
        beforeBytes: before.size,
        ...(kept.copy === undefined ? {} : {copy: kept.copy}),
        ...(kept.skipped === undefined ? {} : {skipped: kept.skipped}),
      };
    }

    if (request.action === 'delete') {
      const info = await stat(target);
      if (!info.isFile()) {
        throw new Error(`${request.path} is not a regular file.`);
      }
      const kept = await this.copyInto(dir, index, target, info.size);
      return {
        action: 'delete',
        path: request.path,
        expect: {kind: 'absent'},
        beforeBytes: info.size,
        ...(kept.copy === undefined ? {} : {copy: kept.copy}),
        ...(kept.hash === undefined ? {} : {beforeHash: kept.hash}),
        ...(kept.skipped === undefined ? {} : {skipped: kept.skipped}),
      };
    }

    // A move or a rename: the source goes away, the destination appears.
    if (request.to === undefined) {
      throw new Error('A move needs a destination.');
    }
    const destination = await resolveInsideWorkspace(root, request.to);
    const source = await stat(target);
    if (!source.isFile()) {
      throw new Error(`${request.path} is not a regular file.`);
    }
    const kept = await this.copyInto(dir, index, target, source.size);
    const existing = await stat(destination).catch(() => undefined);
    let replaced: Entry['replaced'];
    let tooLarge = kept.skipped !== undefined;
    if (existing?.isFile() === true) {
      const previous = await this.copyInto(
        dir,
        index + 1000,
        destination,
        existing.size,
      );
      if (previous.copy !== undefined && previous.hash !== undefined) {
        replaced = {
          copy: previous.copy,
          hash: previous.hash,
          bytes: existing.size,
        };
      } else {
        // Undoing this move would delete a destination the checkpoint could not
        // keep, so the whole entry is refused rather than silently destructive.
        tooLarge = true;
      }
    }
    if (tooLarge) {
      return {
        action: request.action === 'rename' ? 'rename' : 'move',
        path: request.path,
        ...(request.to === undefined ? {} : {to: request.to}),
        beforeBytes: source.size,
        skipped: 'too-large',
      };
    }
    return {
      action: request.action === 'rename' ? 'rename' : 'move',
      path: request.path,
      ...(request.to === undefined ? {} : {to: request.to}),
      expect: {kind: 'content', hash: kept.hash ?? ''},
      beforeBytes: source.size,
      ...(kept.hash === undefined ? {} : {beforeHash: kept.hash}),
      ...(kept.copy === undefined ? {} : {copy: kept.copy}),
      ...(replaced === undefined ? {} : {replaced}),
    };
  }

  /**
   * Copies one file into the turn's directory and hashes what it copied.
   *
   * A file over the cap is measured and hashed but not copied, and the entry
   * says so: the undo refuses it by name instead of restoring half a file.
   */
  private async copyInto(
    dir: string,
    index: number,
    path: string,
    bytes: number,
  ): Promise<{copy?: string; hash?: string; skipped?: 'too-large'}> {
    if (bytes > MAX_COPY_BYTES) {
      return {skipped: 'too-large'};
    }
    const hash = await hashFile(path);
    const name = `${String(index)}-${basename(path)}`;
    await copyFile(path, join(dir, name));
    return {copy: name, hash};
  }

  private async restoreEntry(
    root: string,
    dir: string,
    entry: Entry,
  ): Promise<void> {
    if (entry.skipped !== undefined) {
      throw new Error('It was too large to keep a copy of.');
    }
    const target = await resolveInsideWorkspace(root, entry.path);

    if (entry.action === 'write') {
      if (entry.expect === undefined || entry.expect.kind !== 'content') {
        throw new Error('The checkpoint has no state to check.');
      }
      const current = await hashFile(target).catch(() => undefined);
      if (current !== entry.expect.hash) {
        throw new Error('It has changed since this turn.');
      }
      if (entry.copy === undefined) {
        await unlink(target);
        return;
      }
      await this.copyBack(dir, target, entry.copy);
      return;
    }

    if (entry.action === 'delete') {
      const current = await stat(target).catch(() => undefined);
      if (current !== undefined) {
        throw new Error('A file is at that path again.');
      }
      if (entry.copy === undefined) {
        throw new Error('The checkpoint has no copy of it.');
      }
      await this.copyBack(dir, target, entry.copy);
      return;
    }

    // move or rename: put the destination back at the source.
    if (
      entry.to === undefined ||
      entry.expect === undefined ||
      entry.expect.kind !== 'content'
    ) {
      throw new Error('The checkpoint has no destination to undo.');
    }
    const destination = await resolveInsideWorkspace(root, entry.to);
    const current = await hashFile(destination).catch(() => undefined);
    if (current !== entry.expect.hash) {
      throw new Error('It has changed since this turn.');
    }
    const occupied = await stat(target).catch(() => undefined);
    if (occupied !== undefined) {
      throw new Error('A file is already at the old path.');
    }
    await rename(destination, target);
    if (entry.replaced !== undefined) {
      await this.copyBack(dir, destination, entry.replaced.copy);
    }
  }

  /** Writes a copy back through a temporary file, so a crash cannot truncate. */
  private async copyBack(
    dir: string,
    target: string,
    copy: string,
  ): Promise<void> {
    const source = join(dir, copy);
    const temporary = join(dirname(target), `.marimo-restore-${randomUUID()}`);
    await copyFile(source, temporary);
    await rename(temporary, target);
  }

  /** Keeps the last {@link MAX_TURNS} turns and the session under its byte cap. */
  private async prune(sessionId: string): Promise<void> {
    const sessionDir = join(this.options.root, safeSegment(sessionId));
    let names: string[];
    try {
      names = await readdir(sessionDir);
    } catch {
      return;
    }
    const turns: Array<{name: string; at: number; bytes: number}> = [];
    for (const name of names) {
      const dir = join(sessionDir, name);
      const manifest = await this.readManifest(dir);
      if (manifest === undefined) {
        continue;
      }
      const listed = await readdir(dir).catch(() => []);
      let bytes = 0;
      for (const file of listed) {
        bytes += (await stat(join(dir, file)).catch(() => undefined))?.size ?? 0;
      }
      turns.push({
        name,
        at: Date.parse(manifest.createdAt),
        bytes,
      });
    }
    turns.sort((left, right) => left.at - right.at);
    let total = turns.reduce((sum, turn) => sum + turn.bytes, 0);
    while (
      turns.length > MAX_TURNS ||
      (total > MAX_SESSION_BYTES && turns.length > 1)
    ) {
      const oldest = turns.shift();
      if (oldest === undefined) {
        break;
      }
      await rm(join(sessionDir, oldest.name), {
        recursive: true,
        force: true,
      });
      total -= oldest.bytes;
    }
  }

  private turnDir(sessionId: string, turnId: string): string {
    return join(
      this.options.root,
      safeSegment(sessionId),
      safeSegment(turnId),
    );
  }

  private emptyManifest(ref: CheckpointRef): Manifest {
    return {
      version: 1,
      sessionId: ref.sessionId,
      turnId: ref.turnId,
      profileId: ref.profileId,
      workspaceRoot: ref.workspaceRoot,
      createdAt: this.now().toISOString(),
      entries: [],
      commands: [],
    };
  }

  private async readManifest(dir: string): Promise<Manifest | undefined> {
    try {
      const raw = JSON.parse(await readFile(join(dir, MANIFEST), 'utf8'));
      const parsed = manifestSchema.safeParse(raw);
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  private async writeManifest(dir: string, manifest: Manifest): Promise<void> {
    const file = join(dir, MANIFEST);
    const temporary = `${file}.tmp-${randomUUID()}`;
    await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await rename(temporary, file);
  }
}

function hashOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function hashFile(path: string): Promise<string> {
  return hashOf(await readFile(path));
}

/** A path segment that cannot leave the store's directory. */
function safeSegment(name: string): string {
  const safe = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[.-]+/u, '')
    .slice(0, 80);
  return safe.length > 0 ? safe : 'checkpoint';
}

function describe(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}
