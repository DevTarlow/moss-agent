/**
 * `ask_user`: lets a Bot pause its turn and ask a structured clarifying question.
 *
 * Handled in the driver as a durable `question.requested` event (parallel to
 * `approval.requested`), so the question card renders through Moss's unified card
 * surface, survives a window reload, and returns the person's answer as the tool
 * result so the Bot continues without losing context.
 */
import {z} from 'zod';

import {ok} from './contract.js';
import type {ToolDefinition} from './contract.js';

export const ASK_USER_TOOL_NAME = 'ask_user';

export const askUserTool: ToolDefinition = {
  name: ASK_USER_TOOL_NAME,
  description:
    'Ask the person a short clarifying question when a decision cannot be inferred ' +
    'from the workspace or instructions. Optionally provide 2-4 concise choices. ' +
    'Calling this pauses the turn until the person answers.',
  parameters: z.object({
    question: z
      .string()
      .min(1)
      .max(400)
      .describe('The concise question to ask the person.'),
    options: z
      .array(z.string().min(1).max(120))
      .max(5)
      .optional()
      .describe('Optional short answer choices to show as buttons.'),
    allowFreeform: z
      .boolean()
      .optional()
      .describe('Allow typing a custom reply (defaults to true).'),
  }),
  execute: async () => ok('Waiting for the person to answer.'),
};
