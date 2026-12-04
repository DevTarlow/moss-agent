/**
 * `desktop_tree`: what is on screen, by name rather than by pixel.
 *
 * The computer tools take a picture and click coordinates. That works
 * everywhere and it is the reason they exist, but it is the wrong tool for
 * "press the Save button": the model has to find the words in an image, and a
 * coordinate it read off a downscaled screenshot is a guess with a click
 * attached. A desktop publishes the same tree a screen reader uses, and reading
 * it costs a few fragments of context instead of a 1280-pixel picture.
 *
 * Both actions are cards, for the same reason a screenshot is: the tree is the
 * person's screen — other windows, messages, whatever is open — and reading it
 * is not free of them.
 */
import {z} from 'zod';

import {
  outcome,
  type A11yNode,
  type AnyToolDefinition,
  type ToolOutcome,
} from './tool-contract.js';

const DESCRIPTION =
  'Read the desktop’s accessibility tree — the names and roles of what is on ' +
  'screen — and click one of them. Use it before the screen tools when the ' +
  'person names something to press, open or choose: it acts on a name instead ' +
  'of a coordinate. The person approves every call unless this chat is Full ' +
  'Access. It is Linux only, and needs accessibility turned on.';

/** How much of the tree reaches the model, so one read cannot fill the window. */
const MAX_LINES = 220;
const MAX_NAME = 80;

export const desktopTreeTool: AnyToolDefinition = {
  name: 'desktop_tree',
  description: DESCRIPTION,
  parameters: z.object({
    action: z
      .enum(['read', 'click'])
      .describe('read lists what is on screen; click activates one named thing.'),
    name: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe('The accessible name to click, as the read listed it.'),
    path: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe('The exact path a read listed, when a name is not unique.'),
  }),
  gate: 'always',
  requiresA11y: true,
  execute: async (args, context): Promise<ToolOutcome> => {
    const tree = context.a11y;
    if (tree === undefined) {
      return outcome(false, 'This machine has no accessibility tree to read.');
    }
    const action = args['action'];
    if (action === 'read') {
      const read = await tree.read();
      return read.ok
        ? outcome(true, formatTree(read.apps, read.truncated))
        : outcome(false, read.text);
    }
    if (action === 'click') {
      const name = stringArg(args['name']);
      const path = stringArg(args['path']);
      if (name === undefined && path === undefined) {
        return outcome(
          false,
          'The click action needs a name or a path from a read.',
        );
      }
      const answer = await tree.click({
        ...(name === undefined ? {} : {name}),
        ...(path === undefined ? {} : {path}),
      });
      return outcome(answer.ok, answer.text);
    }
    return outcome(false, 'That is not an action this tool has.');
  },
};

/**
 * The tree as indented text.
 *
 * Text rather than JSON: a model reads an outline, and the same tree as JSON is
 * three times the tokens for braces and quotes. An unnamed node prints its role
 * only, and a name longer than a line is cut — which is a truncation the person
 * can see, so the model does not believe it read the whole label.
 */
export function formatTree(
  apps: readonly A11yNode[],
  truncated: boolean,
): string {
  const lines: string[] = [];
  let cut = false;
  const walk = (node: A11yNode, depth: number): void => {
    if (lines.length >= MAX_LINES) {
      cut = true;
      return;
    }
    const indent = '  '.repeat(depth);
    const name =
      node.name.length > MAX_NAME
        ? `${node.name.slice(0, MAX_NAME)}…`
        : node.name;
    const label = name.length === 0 ? '' : ` “${name}”`;
    const at =
      depth === 0 && node.path.length > 0 ? ` ${node.path}` : '';
    lines.push(`${indent}${node.role}${label}${at}`);
    for (const child of node.children) {
      walk(child, depth + 1);
    }
  };
  for (const app of apps) {
    walk(app, 0);
  }
  if (lines.length === 0) {
    return 'Nothing readable is on screen.';
  }
  if (truncated || cut) {
    lines.push(
      '[the tree was cut short — it is larger than this list, so read a ' +
        'window rather than assuming it is complete]',
    );
  }
  return lines.join('\n');
}

function stringArg(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}
