/**
 * Letting a turn look at the screen and touch the pointer and the keyboard,
 * through whichever input backend the machine actually has.
 *
 * The block is one switch. What the switch does *not* do is grant a bot the
 * tools: `look_at_screen` and `control_computer` are ordinary per-bot grants,
 * and every call still asks for approval unless the chat is Full Access. The
 * three layers are deliberate — the switch says this install may use the
 * computer at all, the bot's tool list says this bot may, and the card says
 * this call may.
 *
 * The driver is not part of the contract because it cannot be: Electron's
 * screen capture lives in the main process, and the headless runner has no
 * window to capture. What crosses the boundary is this data, and the service
 * seam in `@marimo/agent`.
 */
import {z} from 'zod';

export const computerSettingsSchema = z.object({
  /**
   * Off by default, and off is not "discouraged": the tools are absent from
   * every catalogue and every turn until the switch is on.
   */
  enabled: z.boolean().default(false),
});

export type ComputerSettings = z.infer<typeof computerSettingsSchema>;

export const computerSettingsPatchSchema = computerSettingsSchema.partial();

export function defaultComputerSettings(): ComputerSettings {
  return {enabled: false};
}

/** What the model can ask the pointer and keyboard to do. */
export const COMPUTER_ACTIONS = [
  'click',
  'double_click',
  'right_click',
  'move',
  'scroll_up',
  'scroll_down',
  'type',
  'key',
] as const;

export const computerActionSchema = z.enum(COMPUTER_ACTIONS);

export type ComputerAction = z.infer<typeof computerActionSchema>;

/** The two tools, in one place so the card, the driver and the tests agree. */
export const LOOK_AT_SCREEN_TOOL = 'look_at_screen';
export const CONTROL_COMPUTER_TOOL = 'control_computer';

export const COMPUTER_TOOL_NAMES = [
  LOOK_AT_SCREEN_TOOL,
  CONTROL_COMPUTER_TOOL,
] as const;

/**
 * What the Settings card can say before anyone tries.
 *
 * The screen half is Electron's availability, not a promise that a capture will
 * succeed: the first real look reports its own failure. The input half is the
 * backend that answered its probe on this machine, and the sentence says what
 * that backend is and what it cannot do, rather than one platform's tool name.
 */
export const computerStatusSchema = z.object({
  screen: z.object({
    available: z.boolean(),
    detail: z.string(),
  }),
  input: z.object({
    available: z.boolean(),
    detail: z.string(),
  }),
  /**
   * Whether the accessibility tree can be read on this machine.
   *
   * The third readiness fact the card can draw, and the one that decides
   * whether **Read the screen tree** can work at all: it shells out to
   * `python3` and `pyatspi`. Optional because a status built without that
   * probe — a test, a driver with no a11y port — is still a status, and the
   * card draws the row only when the answer is there.
   */
  a11y: z
    .object({
      available: z.boolean(),
      detail: z.string(),
    })
    .optional(),
  platform: z.string(),
  /**
   * How much the app's screenshot folder holds.
   *
   * Optional because a status built without a filesystem (a test, a future
   * driver) is still a status; the card draws zero when it is absent.
   */
  screenshotsBytes: z.number().int().nonnegative().optional(),
});

export type ComputerStatus = z.infer<typeof computerStatusSchema>;

/** One picture, as the tool answers it. */
export type ComputerCapture =
  | {ok: true; image: string; width: number; height: number}
  | {ok: false; problem: string};

/** One action, as the tool answers it. */
export type ComputerActionResult =
  | {ok: true; detail: string}
  | {ok: false; problem: string};

/** The fields `control_computer` accepts, shared by the tool and the service. */
export interface ComputerActionInput {
  action: ComputerAction;
  x?: number;
  y?: number;
  text?: string;
  keys?: string;
  amount?: number;
}

/**
 * The picture a `look_at_screen` result names, when it names one.
 *
 * The result is a stored document, so both the driver and the transcript check
 * it rather than trusting it: only this app's own file pattern can name a file
 * either of them will read or draw.
 */
export function screenshotFileName(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) {
    return undefined;
  }
  const image = (result as {image?: unknown}).image;
  return typeof image === 'string' && /^screen-\d+\.png$/u.test(image)
    ? image
    : undefined;
}
