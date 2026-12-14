/**
 * Pre-mutation file checkpoints, so approved edits and deletes have an undo.
 *
 * Every file-mutating tool captures what was on disk before it writes or unlinks,
 * storing exact bytes (base64) under `<dataDir>/checkpoints/<sessionId>/`. After the
 * tool finishes, the post-change hash is recorded so an undo can tell whether the
 * person edited the file by hand in the meantime rather than silently clobbering
 * newer work.
 *
 * Every path goes through `resolveInsideWorkspace`, both at capture and at restore,
 * so a checkpoint file can never be used to write outside the conversation's Space.
 */
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, stat, unlink, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';

import {isSessionId} from '../store.js';
import {resolveInsideWorkspace} from './paths.js';

/** Matches `MAX_EDIT_BYTES`: files larger than this are not snapshotted in memory. */
export const MAX_CHECKPOINT_BYTES = 4 * 1024 * 1024;

const CHECKPOINT_ID = /^[\da-f-]{8,64}$/iu;

export interface FileSnapshot {
  relativePath: string;
  existed: boolean;
  /** Exact bytes of the file before the tool ran, base64-encoded. */
  dataBase64?: string;
  beforeSha256?: string;
  /** Recorded after the tool ran, to detect external edits before undoing. */
  afterExisted?: boolean;
  afterSha256?: string;
  skippedReason?: string;
}

export interface CheckpointRecord {
  id: string;
  sessionId: string;
  callId: string;
  tool: string;
  createdAt: string;
  files: FileSnapshot[];
}

export interface CaptureResult {
  checkpointId: string;
  paths: string[];
  captured: boolean;
}

export interface RestoreResult {
  ok: boolean;
  drifted?: boolean;
  message?: string;
  restored?: string[];
}

function sha256Of(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function assertValidIds(sessionId: string, checkpointId: string): void {
  if (!isSessionId(sessionId)) {
    throw new Error(`Invalid session id "${sessionId}" for checkpoint.`);
  }
  if (!CHECKPOINT_ID.test(checkpointId)) {
    throw new Error(`Invalid checkpoint id "${checkpointId}".`);
  }
}

/** Which workspace-relative file paths a tool call will mutate. */
export function checkpointPathsFor(
  tool: string,
  args: Record<string, unknown>,
): string[] {
  const paths: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value.trim().length > 0) {
      const candidate = value.trim();
      if (!paths.includes(candidate)) {
        paths.push(candidate);
      }
    }
  };

  switch (tool) {
    case 'write_file':
    case 'edit_file':
    case 'delete_file':
      push(args.path);
      break;
    case 'move_file':
      push(args.path);
      push(args.to);
      break;
    default:
      break;
  }
  return paths;
}

export class CheckpointStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private filePath(sessionId: string, checkpointId: string): string {
    assertValidIds(sessionId, checkpointId);
    return join(this.root, sessionId, `${checkpointId}.json`);
  }

  /**
   * Snapshots each target path before a mutating tool executes.
   *
   * Never throws into the tool path: a path outside the workspace or a file larger
   * than `MAX_CHECKPOINT_BYTES` simply records `skippedReason` or returns `captured: false`.
   */
  async capture(input: {
    sessionId: string;
    callId: string;
    tool: string;
    workspaceRoot: string;
    paths: readonly string[];
  }): Promise<CaptureResult | undefined> {
    if (!isSessionId(input.sessionId) || input.paths.length === 0) {
      return undefined;
    }

    const checkpointId = randomUUID();
    const files: FileSnapshot[] = [];

    for (const rel of input.paths) {
      let absolute: string;
      try {
        absolute = await resolveInsideWorkspace(input.workspaceRoot, rel);
      } catch {
        continue;
      }

      try {
        const info = await stat(absolute);
        if (!info.isFile()) {
          continue;
        }
        if (info.size > MAX_CHECKPOINT_BYTES) {
          files.push({
            relativePath: rel,
            existed: true,
            skippedReason: `File is ${String(info.size)} bytes (over ${String(MAX_CHECKPOINT_BYTES)} byte snapshot cap).`,
          });
          continue;
        }
        const raw = await readFile(absolute);
        files.push({
          relativePath: rel,
          existed: true,
          dataBase64: raw.toString('base64'),
          beforeSha256: sha256Of(raw),
        });
      } catch (error) {
        if ((error as {code?: string}).code === 'ENOENT') {
          files.push({relativePath: rel, existed: false});
        }
      }
    }

    const restorable = files.filter((file) => file.skippedReason === undefined);
    if (restorable.length === 0) {
      return undefined;
    }

    const record: CheckpointRecord = {
      id: checkpointId,
      sessionId: input.sessionId,
      callId: input.callId,
      tool: input.tool,
      createdAt: new Date().toISOString(),
      files: restorable,
    };

    const dest = this.filePath(input.sessionId, checkpointId);
    await mkdir(dirname(dest), {recursive: true});
    await writeFile(dest, `${JSON.stringify(record)}\n`, 'utf8');

    return {
      checkpointId,
      paths: restorable.map((file) => file.relativePath),
      captured: true,
    };
  }

  /**
   * Records what landed on disk right after the tool succeeded, so a later undo
   * can detect whether the person edited the file manually since then.
   */
  async recordAfter(input: {
    sessionId: string;
    checkpointId: string;
    workspaceRoot: string;
  }): Promise<void> {
    const record = await this.read(input.sessionId, input.checkpointId);
    if (record === undefined) {
      return;
    }

    for (const file of record.files) {
      try {
        const absolute = await resolveInsideWorkspace(
          input.workspaceRoot,
          file.relativePath,
        );
        const info = await stat(absolute);
        if (info.isFile() && info.size <= MAX_CHECKPOINT_BYTES) {
          const raw = await readFile(absolute);
          file.afterExisted = true;
          file.afterSha256 = sha256Of(raw);
        } else {
          file.afterExisted = info.isFile();
        }
      } catch (error) {
        if ((error as {code?: string}).code === 'ENOENT') {
          file.afterExisted = false;
        }
      }
    }

    const dest = this.filePath(input.sessionId, input.checkpointId);
    await writeFile(dest, `${JSON.stringify(record)}\n`, 'utf8');
  }

  async read(
    sessionId: string,
    checkpointId: string,
  ): Promise<CheckpointRecord | undefined> {
    try {
      const raw = await readFile(this.filePath(sessionId, checkpointId), 'utf8');
      return JSON.parse(raw) as CheckpointRecord;
    } catch {
      return undefined;
    }
  }

  /**
   * Restores the snapshotted files into `workspaceRoot`.
   *
   * When `force` is false (default), refuses if any file has changed on disk since
   * the tool call completed, returning `drifted: true` so the window can ask before
   * overwriting newer edits.
   */
  async restore(input: {
    sessionId: string;
    checkpointId: string;
    workspaceRoot: string;
    force?: boolean;
  }): Promise<RestoreResult> {
    const record = await this.read(input.sessionId, input.checkpointId);
    if (record === undefined) {
      return {ok: false, message: 'That undo snapshot is no longer available.'};
    }

    const resolvedTargets: Array<{file: FileSnapshot; absolute: string}> = [];
    for (const file of record.files) {
      let absolute: string;
      try {
        absolute = await resolveInsideWorkspace(
          input.workspaceRoot,
          file.relativePath,
        );
      } catch (error) {
        return {
          ok: false,
          message:
            error instanceof Error
              ? error.message
              : `Could not resolve "${file.relativePath}" inside this Space.`,
        };
      }
      resolvedTargets.push({file, absolute});
    }

    if (input.force !== true) {
      for (const {file, absolute} of resolvedTargets) {
        if (file.afterExisted === undefined) {
          continue;
        }
        try {
          const raw = await readFile(absolute);
          if (!file.afterExisted) {
            return {
              ok: false,
              drifted: true,
              message: `"${file.relativePath}" was recreated after that tool call. Undo anyway to overwrite it?`,
            };
          }
          if (
            file.afterSha256 !== undefined &&
            sha256Of(raw) !== file.afterSha256
          ) {
            return {
              ok: false,
              drifted: true,
              message: `"${file.relativePath}" has changed since that tool call. Undo anyway and overwrite those changes?`,
            };
          }
        } catch (error) {
          if ((error as {code?: string}).code === 'ENOENT') {
            if (file.afterExisted) {
              return {
                ok: false,
                drifted: true,
                message: `"${file.relativePath}" was removed or moved after that tool call. Undo anyway to restore it?`,
              };
            }
          }
        }
      }
    }

    const restored: string[] = [];
    for (const {file, absolute} of resolvedTargets) {
      if (file.existed && file.dataBase64 !== undefined) {
        await mkdir(dirname(absolute), {recursive: true});
        await writeFile(absolute, Buffer.from(file.dataBase64, 'base64'));
        restored.push(file.relativePath);
      } else if (!file.existed) {
        try {
          await unlink(absolute);
        } catch (error) {
          if ((error as {code?: string}).code !== 'ENOENT') {
            throw error;
          }
        }
        restored.push(file.relativePath);
      }
    }

    return {ok: true, restored};
  }
}
