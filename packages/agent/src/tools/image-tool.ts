/**
 * The picture maker's port, and the names a drawn picture gets.
 *
 * The agent package imports nothing from Electron and knows nothing about a
 * provider's HTTP shape, so the desktop app supplies an `ImageGenerationProvider`
 * and this file holds the two facts the tool needs that are not provider
 * specific: what a provider is asked for, and what the file is called.
 *
 * The tool itself is `engine/image-tool.ts`, beside the other core definitions,
 * because a tool the turn engine wraps is a definition rather than an ADK tool.
 */
import {stat} from 'node:fs/promises';

import {resolveInsideWorkspace} from './paths.js';

export interface ImageGenerationRequest {
  prompt: string;
  /** What to call the file, already reduced to something safe. */
  name: string;
  signal?: AbortSignal;
}

/** What a provider hands back: the bytes and what they are. */
export interface GeneratedImage {
  bytes: Uint8Array;
  mime: string;
}

export interface ImageGenerationProvider {
  generate(request: ImageGenerationRequest): Promise<GeneratedImage>;
  dispose?(): void;
}

/**
 * A file name from the prompt.
 *
 * Letters, digits and single dashes, because this becomes a path. A prompt that
 * reduces to nothing — a picture of punctuation — gets `picture`, which is a
 * name a person can still find.
 */
export function imageName(prompt: string): string {
  const words = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .split('-')
    .filter(Boolean)
    .slice(0, 6)
    .join('-');
  return words.length === 0 ? 'picture' : words.slice(0, 48);
}

/** The first `images/<name>` that is not taken, so nothing is replaced. */
export async function freeName(
  workspaceRoot: string,
  name: string,
): Promise<{absolute: string; relative: string} | null> {
  for (let attempt = 1; attempt <= 99; attempt += 1) {
    const relative =
      attempt === 1
        ? `images/${name}.png`
        : `images/${name}-${String(attempt)}.png`;
    const absolute = await resolveInsideWorkspace(workspaceRoot, relative);
    try {
      await stat(absolute);
      // Taken: the next one, rather than replacing somebody's picture.
    } catch {
      return {absolute, relative};
    }
  }
  return null;
}
