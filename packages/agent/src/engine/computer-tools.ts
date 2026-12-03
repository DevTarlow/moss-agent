/**
 * Looking at the screen, and touching the computer.
 *
 * Both tools are `requiresComputer`, so a turn built without the desktop
 * service (the headless runner, a test) does not have them at all. Both carry
 * `gate: 'always'`, so every look and every action is a card unless the chat is
 * Full Access — the tool's own grant is permission to be offered, not
 * permission to act silently.
 *
 * The model is told to look first and to use the picture's pixels for
 * coordinates. The driver attaches the picture to the same function result, so
 * a look and the ability to click on what it saw arrive together.
 */
import {z} from 'zod';

import {
  COMPUTER_TOOL_NAMES,
  computerActionSchema,
  CONTROL_COMPUTER_TOOL,
  LOOK_AT_SCREEN_TOOL,
} from '@marimo/protocol';
import type {ComputerAction} from '@marimo/protocol';

import {
  outcome,
  type AnyToolDefinition,
  type ToolContext,
  type ToolOutcome,
} from './tool-contract.js';

/**
 * What the model reads before it calls either tool.
 *
 * Deliberately repetitive about the approval: a model that believes a look is
 * free will loop, and a model that believes a click is free will type into the
 * first window it sees.
 */
const LOOK_DESCRIPTION =
  'Take a picture of the screen and look at it. The person approves every look ' +
  'unless this chat is Full Access. The picture is attached to the conversation ' +
  'right after this result, and its pixels are the coordinates control_computer ' +
  'expects. Look before clicking, and look again after anything changes the ' +
  'screen.';

const CONTROL_DESCRIPTION =
  'Move the mouse, click, scroll, or type on this computer. The person approves ' +
  'every action unless this chat is Full Access. Use coordinates from the most ' +
  'recent screenshot and look first; a screenshot older than five minutes is ' +
  'refused. Never type a password or a secret.';

export const lookAtScreenTool: AnyToolDefinition = {
  name: LOOK_AT_SCREEN_TOOL,
  description: LOOK_DESCRIPTION,
  parameters: z.object({}),
  gate: 'always',
  requiresComputer: true,
  execute: async (_args, context): Promise<ToolOutcome> => {
    const computer = context.computer;
    if (computer === undefined) {
      return outcome(false, 'Computer use is not available in this turn.');
    }
    if (context.sessionId === undefined || context.turnId === undefined) {
      return outcome(false, 'This turn has no conversation to keep a picture in.');
    }
    try {
      const captured = await computer.capture({
        sessionId: context.sessionId,
        turnId: context.turnId,
      });
      if (!captured.ok) {
        return outcome(false, captured.problem);
      }
      return outcome(true, {
        image: captured.image,
        turn: context.turnId,
        width: captured.width,
        height: captured.height,
        note:
          'The picture follows this result. Coordinates are in its pixels; if ' +
          'the screen changes, look again.',
      });
    } catch (error) {
      return outcome(
        false,
        `The screen could not be captured: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  },
};

const controlParameters = z.object({
  action: computerActionSchema.describe(
    'click, double_click, right_click, move, scroll_up, scroll_down, type or key.',
  ),
  x: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Horizontal pixel in the most recent screenshot.'),
  y: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Vertical pixel in the most recent screenshot.'),
  text: z
    .string()
    .max(2_000)
    .optional()
    .describe('Text to type, for the type action.'),
  keys: z
    .string()
    .max(200)
    .optional()
    .describe('A key or chord such as "ctrl+s", for the key action.'),
  amount: z
    .number()
    .int()
    .min(1)
    .max(10)
    .optional()
    .describe('How many scroll steps. Defaults to 3.'),
});

/** What the action needs, as a sentence, or undefined when it is complete. */
function missingFor(args: {
  action: ComputerAction;
  x?: number;
  y?: number;
  text?: string;
  keys?: string;
}): string | undefined {
  if (
    args.action === 'click' ||
    args.action === 'double_click' ||
    args.action === 'right_click' ||
    args.action === 'move' ||
    args.action === 'scroll_up' ||
    args.action === 'scroll_down'
  ) {
    return args.x === undefined || args.y === undefined
      ? `${args.action} needs x and y from the most recent screenshot.`
      : undefined;
  }
  if (args.action === 'type') {
    return args.text === undefined || args.text.trim().length === 0
      ? 'type needs the text to type.'
      : undefined;
  }
  return args.keys === undefined || args.keys.trim().length === 0
    ? 'key needs a key or chord such as "ctrl+s".'
    : undefined;
}

export const controlComputerTool: AnyToolDefinition = {
  name: CONTROL_COMPUTER_TOOL,
  description: CONTROL_DESCRIPTION,
  parameters: controlParameters,
  gate: 'always',
  requiresComputer: true,
  execute: async (args, context: ToolContext): Promise<ToolOutcome> => {
    const computer = context.computer;
    if (computer === undefined) {
      return outcome(false, 'Computer use is not available in this turn.');
    }
    if (context.sessionId === undefined) {
      return outcome(false, 'This turn has no conversation to act in.');
    }
    const action = args.action as ComputerAction;
    const missing = missingFor({
      action,
      ...(typeof args.x === 'number' ? {x: args.x} : {}),
      ...(typeof args.y === 'number' ? {y: args.y} : {}),
      ...(typeof args.text === 'string' ? {text: args.text} : {}),
      ...(typeof args.keys === 'string' ? {keys: args.keys} : {}),
    });
    if (missing !== undefined) {
      return outcome(false, missing);
    }
    try {
      const result = await computer.act({
        action,
        ...(typeof args.x === 'number' ? {x: args.x} : {}),
        ...(typeof args.y === 'number' ? {y: args.y} : {}),
        ...(typeof args.text === 'string' ? {text: args.text} : {}),
        ...(typeof args.keys === 'string' ? {keys: args.keys} : {}),
        ...(typeof args.amount === 'number' ? {amount: args.amount} : {}),
        sessionId: context.sessionId,
        signal: context.signal,
      });
      return result.ok
        ? outcome(true, result.detail)
        : outcome(false, result.problem);
    } catch (error) {
      return outcome(
        false,
        `The computer did not carry out the action: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  },
};

export const COMPUTER_TOOLS: readonly AnyToolDefinition[] = [
  lookAtScreenTool,
  controlComputerTool,
];

export {COMPUTER_TOOL_NAMES};
