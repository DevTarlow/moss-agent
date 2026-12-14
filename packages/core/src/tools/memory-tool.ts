/**
 * `update_memory`: the one tool that writes something down.
 *
 * A fact the agent decides to keep is a tool call in the turn, and there is no
 * second pass over the transcript that might rescue it later. That is deliberate: a
 * review pass is the same small model reading the same words again, later, after the
 * answer that needed the fact has already been given.
 *
 * The person's memory is theirs, so a bullet is written where they would look for
 * it, in the third person, and an old bullet it corrects is replaced rather than
 * left beside it.
 */
import {z} from 'zod';

import {NOTES_SECTION} from '../memory/memory.js';
import {failed, ok} from './contract.js';
import type {ToolDefinition} from './contract.js';

export const updateMemoryTool: ToolDefinition = {
  name: 'update_memory',
  description:
    'Write something down to remember next time: a preference, a decision, how ' +
    'something is set up. Choose the section the fact belongs in, write one short ' +
    'sentence about the person or their work, and pass `replaces` with the old ' +
    'bullet when this corrects one that is already there.',
  parameters: z.object({
    section: z
      .string()
      .optional()
      .describe(
        '"About the user" for the person, "About their work" for their projects, ' +
          'or "Notes" for anything else. Defaults to Notes.',
      ),
    text: z
      .string()
      .describe(
        'The bullet to store, in the third person, as one short sentence.',
      ),
    replaces: z
      .string()
      .optional()
      .describe('Text of an existing bullet this one corrects.'),
    scope: z
      .enum(['user', 'bot'])
      .optional()
      .describe(
        '"user" (default) for facts about the person shared across all bots; ' +
          '"bot" for this specialist bot’s own private working notes.',
      ),
  }),
  execute: async (args, context) => {
    const scope = args.scope === 'bot' ? 'bot' : 'user';
    const store = scope === 'bot' ? (context.botMemory ?? context.memory) : context.memory;
    if (store === undefined) {
      return failed('Memory is not available in this turn.');
    }

    const section =
      typeof args.section === 'string' && args.section.trim().length > 0
        ? args.section.trim()
        : NOTES_SECTION;
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (text.length === 0) {
      return failed('update_memory needs something to remember.');
    }

    const replaces =
      typeof args.replaces === 'string' ? args.replaces.trim() : '';
    if (replaces.length > 0) {
      await store.replaceIn(section, new RegExp(escape(replaces), 'iu'), text);
      return ok(`Updated what is written under "${section}".`);
    }
    await store.add(section, text);
    return ok(`Remembered under "${section}".`);
  },
};

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
