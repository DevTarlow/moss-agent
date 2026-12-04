/**
 * `generate_image`: a picture drawn by whichever provider the person configured.
 *
 * A core definition rather than a v1 tool, because the turn engine wraps
 * definitions and a tool the catalogue lists but the engine cannot offer is a
 * switch that grants nothing. The provider is a port on the tool context, so
 * the agent package still imports nothing from Electron and knows nothing about
 * a provider's HTTP shape.
 *
 * **The picture is written into the Space, never over something already there.**
 * A model asked for the same thing twice must not silently replace the first
 * picture with the second — there is no undo for a file that never existed — so
 * a taken name gets `-2`, `-3`. That is also why the tool takes no path: the
 * folder is the Space's `images/` and the name comes from the prompt.
 */
import {mkdir, writeFile} from 'node:fs/promises';

import {z} from 'zod';

import {resolveInsideWorkspace} from '../tools/paths.js';
import {freeName, imageName} from '../tools/image-tool.js';

import {
  outcome,
  type AnyToolDefinition,
  type ToolOutcome,
} from './tool-contract.js';

/** How much of the prompt is repeated in the reply, so a long one stays short. */
const PROMPT_ECHO = 160;

export const generateImageTool: AnyToolDefinition = {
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
  requiresWorkspace: true,
  requiresImage: true,
  execute: async (args, context): Promise<ToolOutcome> => {
    const provider = context.image;
    if (provider === undefined) {
      return outcome(false, 'There is no picture maker in this turn.');
    }
    const prompt = String(args['prompt'] ?? '').trim();
    if (prompt.length === 0) {
      return outcome(false, 'The picture needs a description.');
    }
    const name = imageName(prompt);
    try {
      const folder = await resolveInsideWorkspace(
        context.workspaceRoot,
        'images',
      );
      await mkdir(folder, {recursive: true});
      const drawn = await provider.generate({
        prompt,
        name,
        signal: context.signal,
      });
      if (drawn.bytes.length === 0) {
        return outcome(false, 'The picture came back empty, so nothing was saved.');
      }
      const file = await freeName(context.workspaceRoot, name);
      if (file === null) {
        return outcome(false, 'There is no free name for the picture in images/.');
      }
      await writeFile(file.absolute, drawn.bytes);
      const echo = prompt.length > PROMPT_ECHO ? `${prompt.slice(0, PROMPT_ECHO)}…` : prompt;
      return outcome(
        true,
        `Drew “${echo}” and saved it as ${file.relative} in the Space. ` +
          'It is not in this conversation: if the person wants to see it, name ' +
          'the file, and do not claim to have looked at it.',
      );
    } catch (error) {
      return outcome(
        false,
        `The picture could not be drawn: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  },
};
