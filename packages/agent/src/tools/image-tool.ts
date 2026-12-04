/**
 * `generate_image`: a picture drawn by whichever provider the person configured.
 *
 * A port rather than an adapter, for the same reason `web_search` is one: the
 * agent package imports nothing from Electron and knows nothing about a
 * provider's HTTP shape. The desktop app supplies the provider; this file
 * decides what the model is offered, what the tool refuses, and where the file
 * lands.
 *
 * **The picture is written into the Space, never over something already there.**
 * A model asked for the same thing twice must not silently replace the first
 * picture with the second — there is no undo for a file that never existed — so
 * a taken name gets `-2`, `-3`. That is also why the tool takes no path: the
 * folder is the Space's `images/` and the name comes from the prompt.
 */
import {mkdir, stat, writeFile} from 'node:fs/promises';

import {FunctionTool} from '@google/adk';
import {z} from 'zod';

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

export interface ImageToolContext {
  provider: ImageGenerationProvider;
  workspaceRoot: string;
}

/** How much of the prompt is repeated in the reply, so a long one stays short. */
const PROMPT_ECHO = 160;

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

export function createGenerateImageTool(
  context: ImageToolContext,
): FunctionTool {
  return new FunctionTool({
    name: 'generate_image',
    description:
      'Draw a picture from a written description and save it in the Space. ' +
      'Use it when the person asks for an image or an illustration of something ' +
      'that does not exist yet. It draws once: nothing is overwritten, and a ' +
      'repeated request makes a second file. After it succeeds, tell the person ' +
      'the picture is in the Space and name the file; do not describe it as if ' +
      'you had seen it.',
    parameters: z.object({
      prompt: z
        .string()
        .trim()
        .min(1)
        .max(2_000)
        .describe('What the picture should show, in as much detail as matters.'),
    }),
    execute: async ({prompt}: {prompt: string}) => {
      const name = imageName(prompt);
      try {
        const folder = await resolveInsideWorkspace(context.workspaceRoot, 'images');
        await mkdir(folder, {recursive: true});
        const drawn = await context.provider.generate({prompt, name});
        if (drawn.bytes.length === 0) {
          return 'The picture came back empty, so nothing was saved.';
        }
        const file = await freeName(context.workspaceRoot, name);
        if (file === null) {
          return 'There is no free name for the picture in images/.';
        }
        await writeFile(file.absolute, drawn.bytes);
        const echo = prompt.length > PROMPT_ECHO ? `${prompt.slice(0, PROMPT_ECHO)}…` : prompt;
        return (
          `Drew “${echo}” and saved it as ${file.relative} in the Space. ` +
          'It is not in this conversation: if the person wants to see it, name ' +
          'the file, and do not claim to have looked at it.'
        );
      } catch (error) {
        return `The picture could not be drawn: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
    },
  });
}

/** The first `images/<name>` that is not taken, so nothing is replaced. */
async function freeName(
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
