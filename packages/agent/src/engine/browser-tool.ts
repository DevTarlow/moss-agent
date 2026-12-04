/**
 * `browser`: the app's own window, driven by name rather than by pixel.
 *
 * This is the reach the desktop agent was missing. A picture of a page cannot be
 * read back, and a click on a screenshot cannot say what it was clicking; a page
 * has selectors and text, so the model can act on what it can name.
 *
 * **Every action is a card**, for the reason computer use is: the window reaches
 * the internet on the person's behalf, and it holds whatever they logged into.
 * The queue in the service means the card is also the pace.
 *
 * **It is absent when the app has no browser**, which is the headless runner and
 * its own rule: a scheduled job must not drive a window nobody is watching.
 */
import {z} from 'zod';

import {
  outcome,
  type AnyToolDefinition,
  type BrowserCommand,
  type ToolOutcome,
} from './tool-contract.js';

const DESCRIPTION =
  'Use the browser this app owns to read and act on a web page. Open an address ' +
  'first; then read the page, or click a link or button by its visible text or ' +
  'a CSS selector, or type into a field named by its label, placeholder or ' +
  'name. When the person says "open a browser", "go to" or "look this up", ' +
  'this is the tool; if they gave no address, ask which one rather than ' +
  'guessing. The person approves every action unless this chat is Full Access. ' +
  'It is a separate browser with its own logins: it cannot see anything the ' +
  'person has open elsewhere. Read before acting, and act on what you read ' +
  'rather than on what you assume the page says.';

const ACTIONS = [
  'open',
  'read',
  'click',
  'type',
  'press',
  'back',
  'close',
] as const;

export const browserTool: AnyToolDefinition = {
  name: 'browser',
  description: DESCRIPTION,
  parameters: z.object({
    action: z
      .enum(ACTIONS)
      .describe(
        'open loads an address; read returns the page text; click and type ' +
          'act on it; back goes one page back; close shuts the window.',
      ),
    url: z
      .string()
      .trim()
      .max(2_048)
      .optional()
      .describe('The http or https address, for open.'),
    target: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe(
        'What to click or type into: an exact label, a field label or ' +
          'placeholder, or a CSS selector.',
      ),
    by: z
      .enum(['text', 'selector'])
      .optional()
      .describe(
        'How to read target. Defaults to text: a visible label for click, or ' +
          'a field label, placeholder or name for type. selector means a CSS ' +
          'selector.',
      ),
    text: z
      .string()
      .max(4_000)
      .optional()
      .describe('What to type, for the type action. Never a password.'),
    enter: z
      .boolean()
      .optional()
      .describe('Press Enter after typing. Defaults to true.'),
    key: z
      .string()
      .trim()
      .max(40)
      .optional()
      .describe('A key name for press, such as Return or Tab.'),
  }),
  gate: 'always',
  requiresBrowser: true,
  execute: async (args, context): Promise<ToolOutcome> => {
    const port = context.browser;
    if (port === undefined) {
      return outcome(false, 'This turn has no browser.');
    }
    const command = commandFrom(args);
    if (typeof command === 'string') {
      return outcome(false, command);
    }
    const answer = await port.act(command);
    return outcome(answer.ok, answer.text);
  },
};

/**
 * What the model's arguments mean, or the sentence saying which one is missing.
 *
 * Checked here rather than in the schema because "url is required for open" is a
 * sentence a model can act on, and a schema failure is a refusal it cannot.
 */
function commandFrom(
  args: Record<string, unknown>,
): BrowserCommand | string {
  const action = args['action'];
  const url = stringArg(args['url']);
  const target = stringArg(args['target']);
  const text = typeof args['text'] === 'string' ? args['text'] : undefined;
  const key = stringArg(args['key']);
  const by = args['by'] === 'selector' ? 'selector' : 'text';
  switch (action) {
    case 'open':
      return url === undefined
        ? 'The open action needs a url.'
        : {kind: 'open', url};
    case 'read':
      return {kind: 'read'};
    case 'click':
      return target === undefined
        ? 'The click action needs a target.'
        : {kind: 'click', target, by};
    case 'type':
      return target === undefined
        ? 'The type action needs a target field.'
        : text === undefined
          ? 'The type action needs text.'
          : {kind: 'type', target, text, enter: args['enter'] !== false, by};
    case 'press':
      return key === undefined
        ? 'The press action needs a key.'
        : {kind: 'press', key};
    case 'back':
      return {kind: 'back'};
    case 'close':
      return {kind: 'close'};
    default:
      return 'That is not a browser action.';
  }
}

function stringArg(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}
