/**
 * What a turn changed, and what it takes to put it back.
 *
 * A checkpoint is not a trash can and not a second copy of the folder: it is the
 * bytes a turn's file tools were about to destroy, kept so that the turn can be
 * undone from its own message while it is recent. The document is app-owned and
 * lives under user data, never inside the folder it is about.
 *
 * The store itself is in `@marimo/runtime`; these are the shapes that cross IPC
 * to the window, and they name paths relative to the working folder so a card cannot be
 * handed an absolute path outside it.
 */

/** What one file tool did to one file. */
export type CheckpointAction = 'write' | 'move' | 'rename' | 'delete';

/** One file a turn changed, as the transcript's Undo row names it. */
export interface CheckpointFile {
  /** Path relative to the working folder, as the tool received it. */
  path: string;
  action: CheckpointAction;
  /** Whether this file can actually be restored (a large one may not be). */
  restorable: boolean;
}

/** One turn's checkpoints, as the window reads them. */
export interface CheckpointTurn {
  turnId: string;
  files: CheckpointFile[];
  /** False after an undo, or when a skipped file makes the whole undo partial. */
  canUndo: boolean;
  /**
   * Why no copy was kept for a file, when that is what stops the undo.
   *
   * A file over the copy cap was never read, so "the copies are gone" would
   * name the wrong cause; the window says it was too large instead.
   */
  skipped?: 'too-large';
  /** True when a command ran in the turn and its file changes were not seen. */
  ranCommand: boolean;
}

/** What an undo did, one path at a time. */
export interface CheckpointUndo {
  restored: string[];
  /** Files left alone because they had changed since the turn, with the reason. */
  skipped: Array<{path: string; reason: string}>;
  /** A command ran in the turn; the undo cannot account for what it wrote. */
  ranCommand: boolean;
}
