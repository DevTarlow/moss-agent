/**
 * The parts of computer use that can be tested without a window.
 *
 * Electron owns the capture and Node owns the child process; what is left is
 * arithmetic, a backend table and the argv each backend runs. That is also the
 * part a wrong assumption lands in, and the assumption this file used to carry
 * was "the pointer is X11". It is not: a Linux desktop may be Wayland, where
 * XTEST reaches no native window, and a person may have `ydotool` instead of
 * `xdotool`. The table below is what makes the driver a choice rather than a
 * guess, and the argv builders are pure so one can be proved on any machine.
 */

/** One display, as Electron describes it. */
export interface DisplayInfo {
  id: number;
  bounds: {x: number; y: number; width: number; height: number};
  scaleFactor: number;
}

/** The tools this build knows how to drive. */
export type InputBackendId = 'xdotool' | 'ydotool' | 'dotool';

/** Every action `control_computer` accepts. */
export type ComputerActionName =
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'move'
  | 'scroll_up'
  | 'scroll_down'
  | 'type'
  | 'key';

export const COMPUTER_ACTIONS: readonly ComputerActionName[] = [
  'click',
  'double_click',
  'right_click',
  'move',
  'scroll_up',
  'scroll_down',
  'type',
  'key',
];

const ALL_ACTIONS: ReadonlySet<ComputerActionName> = new Set(COMPUTER_ACTIONS);
const WITHOUT_SCROLL: ReadonlySet<ComputerActionName> = new Set(
  COMPUTER_ACTIONS.filter(
    (action) => action !== 'scroll_up' && action !== 'scroll_down',
  ),
);

/** How an action reads in a sentence, for a refusal or a status line. */
const ACTION_PHRASE: Record<ComputerActionName, string> = {
  click: 'clicking',
  double_click: 'double-clicking',
  right_click: 'right-clicking',
  move: 'moving the pointer',
  scroll_up: 'scrolling up',
  scroll_down: 'scrolling down',
  type: 'typing',
  key: 'pressing keys',
};

export interface InputBackendInfo {
  id: InputBackendId;
  /** What the card and a refusal call it. */
  label: string;
  /** The actions it can carry out. */
  supports: ReadonlySet<ComputerActionName>;
  /** What a person does to get it, in one sentence. */
  install: string;
  /** What it cannot do, and what does that instead. */
  gap?: string;
}

/**
 * The input backends this build can drive.
 *
 * `xdotool` is X11's, and is the one with no daemon to run. It cannot reach a
 * native Wayland window. `ydotool` and `dotool` both write to `/dev/uinput` and
 * therefore work on either session; `ydotool` needs its daemon and, in 1.0,
 * cannot send a wheel event, while `dotool` reads actions from stdin and can.
 * Nothing here is bundled: each is a system tool the person installs, and an
 * absent one is a sentence rather than a silent no-op.
 */
export const INPUT_BACKENDS: Record<InputBackendId, InputBackendInfo> = {
  xdotool: {
    id: 'xdotool',
    label: 'xdotool',
    supports: ALL_ACTIONS,
    install: 'Install xdotool (for example, sudo apt install xdotool).',
  },
  ydotool: {
    id: 'ydotool',
    label: 'ydotool',
    supports: WITHOUT_SCROLL,
    install:
      'Install ydotool and run ydotoold as your user (for example, sudo apt ' +
      'install ydotool, then start ydotoold once).',
    gap: 'dotool adds the wheel on Wayland.',
  },
  dotool: {
    id: 'dotool',
    label: 'dotool',
    supports: ALL_ACTIONS,
    install:
      'Install dotool, which is packaged on Alpine, Arch (AUR), Nix and Void ' +
      'and builds from source.',
  },
};

/** How the driver takes a picture and runs a command. */
export interface ComputerDriver {
  readonly platform: NodeJS.Platform;
  /**
   * `x11`, `wayland`, or undefined when the session does not say.
   *
   * It decides which candidates are worth probing; it is not what makes the
   * decision, because the tool that is actually installed is.
   */
  readonly sessionType: string | undefined;
  /** The display to capture and click on. The first is the primary. */
  displays(): DisplayInfo[];
  capture(
    display: DisplayInfo,
    maxWidth: number,
  ): Promise<{png: Buffer; width: number; height: number}>;
  run(
    file: string,
    args: readonly string[],
    options: {timeoutMs: number; signal?: AbortSignal; stdin?: string},
  ): Promise<{stdout: string; stderr: string}>;
  /** The first backend whose harmless probe answered, or undefined. */
  inputBackend(): Promise<InputBackendId | undefined>;
}

export interface InputAvailability {
  available: boolean;
  detail: string;
}

/**
 * Whether pointer and keyboard control can work here, and through what.
 *
 * A backend that answered its probe is the answer; what it cannot do is named
 * in the same line rather than left for the model to discover. With no backend,
 * the sentence is the one for this platform and this session — never one
 * machine's tool name, which is how a Wayland user was once told to install
 * xdotool.
 */
export function inputAvailability(
  driver: Pick<ComputerDriver, 'platform' | 'sessionType'>,
  backend: InputBackendId | undefined,
): InputAvailability {
  if (backend !== undefined) {
    const info = INPUT_BACKENDS[backend];
    const missing = COMPUTER_ACTIONS.filter(
      (action) => !info.supports.has(action),
    );
    if (missing.length === 0) {
      return {
        available: true,
        detail: `Pointer and keyboard control are available through ${info.label}.`,
      };
    }
    return {
      available: true,
      detail:
        `Pointer and keyboard control are available through ${info.label}, ` +
        `except ${missing.map((action) => ACTION_PHRASE[action]).join(' and ')}.` +
        (info.gap === undefined ? '' : ` ${info.gap}`),
    };
  }
  if (driver.platform === 'linux') {
    return {
      available: false,
      detail:
        driver.sessionType === 'wayland'
          ? 'This is a Wayland session, and neither dotool nor ydotool is ' +
            'ready. Install ydotool and start ydotoold as your user, or ' +
            'install dotool. xdotool cannot move the pointer on Wayland.'
          : 'xdotool is not installed. Install it, or install ydotool and ' +
            'start its daemon.',
    };
  }
  if (driver.platform === 'darwin') {
    return {
      available: false,
      detail:
        'Pointer and keyboard control is not implemented on macOS in this ' +
        'build. The app’s own browser is the reach path that works there.',
    };
  }
  if (driver.platform === 'win32') {
    return {
      available: false,
      detail:
        'Pointer and keyboard control is not implemented on Windows in this ' +
        'build. The app’s own browser is the reach path there.',
    };
  }
  return {
    available: false,
    detail: `Pointer and keyboard control is not implemented on ${driver.platform}.`,
  };
}

export interface ImageSize {
  width: number;
  height: number;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

/**
 * A point in the screenshot, as a point on the display.
 *
 * The model is told the picture's pixels are the coordinate system, because
 * that is the one thing it can see. The screenshot is downscaled for the model
 * and the display may be scaled by the OS, so both ratios are applied here,
 * including the display's own origin on a multi-monitor desktop.
 */
export function mapImagePoint(
  point: ScreenPoint,
  image: ImageSize,
  display: DisplayInfo,
): ScreenPoint | {problem: string} {
  if (
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    point.x < 0 ||
    point.y < 0 ||
    point.x >= image.width ||
    point.y >= image.height
  ) {
    return {
      problem:
        'The point is outside the picture. Look at the screen again and use ' +
        'its pixels.',
    };
  }
  const scale = display.scaleFactor;
  const physicalWidth = display.bounds.width * scale;
  const physicalHeight = display.bounds.height * scale;
  const x = Math.round(
    display.bounds.x * scale + (point.x / image.width) * physicalWidth,
  );
  const y = Math.round(
    display.bounds.y * scale + (point.y / image.height) * physicalHeight,
  );
  if (
    x < display.bounds.x * scale ||
    y < display.bounds.y * scale ||
    x >= display.bounds.x * scale + physicalWidth ||
    y >= display.bounds.y * scale + physicalHeight
  ) {
    return {problem: 'The point mapped outside the display.'};
  }
  return {x, y};
}

/** One child process an action needs. `stdin` is written and closed. */
export interface InputStep {
  file: string;
  args: string[];
  stdin?: string;
}

export type PointerCommand = {steps: InputStep[]} | {problem: string};

export interface PointerInput {
  action: string;
  point?: ScreenPoint;
  text?: string;
  keys?: string;
  amount?: number;
}

/**
 * The steps for one action, with no shell anywhere.
 *
 * Every argument is separate, and text reaches the backend on stdin where that
 * backend has one (`ydotool type -f -`, `dotool`). That is what keeps a typed
 * string from being read as an option or as a second command.
 */
export function pointerCommand(
  backend: InputBackendId,
  input: PointerInput,
): PointerCommand {
  if (!(COMPUTER_ACTIONS as readonly string[]).includes(input.action)) {
    return {problem: `There is no "${input.action}" action.`};
  }
  const action = input.action as ComputerActionName;
  switch (backend) {
    case 'xdotool':
      return xdotoolCommand(action, input);
    case 'ydotool':
      return ydotoolCommand(action, input);
    case 'dotool':
      return dotoolCommand(action, input);
  }
}

/** What `click` means as a ydotool button value. */
const YDOTOOL_BUTTON: Record<'click' | 'right_click', string> = {
  click: '0xC0',
  right_click: '0xC1',
};

function xdotoolCommand(
  action: ComputerActionName,
  input: PointerInput,
): PointerCommand {
  const at =
    input.point === undefined
      ? []
      : ['mousemove', '--sync', String(input.point.x), String(input.point.y)];
  const steps = (args: string[]): PointerCommand => ({
    steps: [{file: 'xdotool', args}],
  });
  switch (action) {
    case 'click':
      return at.length === 0
        ? {problem: 'click needs x and y.'}
        : steps([...at, 'click', '1']);
    case 'double_click':
      return at.length === 0
        ? {problem: 'double_click needs x and y.'}
        : steps([...at, 'click', '--repeat', '2', '1']);
    case 'right_click':
      return at.length === 0
        ? {problem: 'right_click needs x and y.'}
        : steps([...at, 'click', '3']);
    case 'move':
      return at.length === 0 ? {problem: 'move needs x and y.'} : steps(at);
    case 'scroll_up':
      return at.length === 0
        ? {problem: 'scroll_up needs x and y.'}
        : steps([
            ...at,
            'click',
            '--repeat',
            String(input.amount ?? 3),
            '4',
          ]);
    case 'scroll_down':
      return at.length === 0
        ? {problem: 'scroll_down needs x and y.'}
        : steps([
            ...at,
            'click',
            '--repeat',
            String(input.amount ?? 3),
            '5',
          ]);
    case 'type':
      return input.text === undefined || input.text.length === 0
        ? {problem: 'type needs the text to type.'}
        : steps([
            'type',
            '--clearmodifiers',
            '--delay',
            '12',
            '--',
            input.text,
          ]);
    case 'key':
      return input.keys === undefined || input.keys.trim().length === 0
        ? {problem: 'key needs a key or chord such as "ctrl+s".'}
        : steps(['key', '--clearmodifiers', input.keys]);
  }
}

/**
 * `ydotool`'s steps.
 *
 * It has no way to move and click in one invocation, so a click is two steps.
 * Text goes through `type -f -` because a leading dash in an argument would be
 * read as an option, and `key` needs Linux input codes rather than the chord a
 * person writes.
 */
function ydotoolCommand(
  action: ComputerActionName,
  input: PointerInput,
): PointerCommand {
  const move =
    input.point === undefined
      ? undefined
      : {
          file: 'ydotool',
          args: [
            'mousemove',
            '--absolute',
            String(input.point.x),
            String(input.point.y),
          ],
        };
  const steps = (...after: InputStep[]): PointerCommand => ({
    steps: [...(move === undefined ? [] : [move]), ...after],
  });
  switch (action) {
    case 'click':
      return move === undefined
        ? {problem: 'click needs x and y.'}
        : steps({file: 'ydotool', args: ['click', YDOTOOL_BUTTON.click]});
    case 'double_click':
      return move === undefined
        ? {problem: 'double_click needs x and y.'}
        : steps({
            file: 'ydotool',
            args: ['click', '--repeat', '2', YDOTOOL_BUTTON.click],
          });
    case 'right_click':
      return move === undefined
        ? {problem: 'right_click needs x and y.'}
        : steps({file: 'ydotool', args: ['click', YDOTOOL_BUTTON.right_click]});
    case 'move':
      return move === undefined
        ? {problem: 'move needs x and y.'}
        : steps();
    case 'type':
      return input.text === undefined || input.text.length === 0
        ? {problem: 'type needs the text to type.'}
        : {
            steps: [
              {file: 'ydotool', args: ['type', '-f', '-'], stdin: input.text},
            ],
          };
    case 'key': {
      const codes = ydotoolKeys(input.keys ?? '');
      if ('problem' in codes) {
        return codes;
      }
      return {steps: [{file: 'ydotool', args: ['key', ...codes.codes]}]};
    }
    case 'scroll_up':
    case 'scroll_down':
      return {
        problem:
          'ydotool cannot scroll on this machine. Install dotool for the ' +
          'wheel, or use the keyboard to move the page.',
      };
  }
}

/**
 * A chord as ydotool's `key` wants it: press the modifiers, press the key,
 * release in reverse. Non-interpretable values in ydotool only cause a delay,
 * so an unknown name is refused here rather than typed as nothing.
 */
export function ydotoolKeys(
  chord: string,
): {codes: string[]} | {problem: string} {
  const parts = chord
    .toLowerCase()
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return {problem: 'key needs a key or chord such as "ctrl+s".'};
  }
  const key = parts.pop();
  const modifiers = parts.map((part) => YDOTOOL_KEYS[part]);
  const code = key === undefined ? undefined : YDOTOOL_KEYS[key];
  if (code === undefined || modifiers.some((entry) => entry === undefined)) {
    return {
      problem:
        `ydotool does not know the key "${chord}". Use a single key or a ` +
        'chord such as ctrl+s.',
    };
  }
  return {
    codes: [
      ...modifiers.map((entry) => `${String(entry)}:1`),
      `${String(code)}:1`,
      `${String(code)}:0`,
      ...[...modifiers].reverse().map((entry) => `${String(entry)}:0`),
    ],
  };
}

/**
 * Linux input event codes, by the name a person writes.
 *
 * This is the table ydotool needs and xdotool does not: xdotool takes a
 * keysym, ydotool takes the kernel's number.
 */
const YDOTOOL_KEYS: Record<string, number> = {
  escape: 1,
  esc: 1,
  '1': 2,
  '2': 3,
  '3': 4,
  '4': 5,
  '5': 6,
  '6': 7,
  '7': 8,
  '8': 9,
  '9': 10,
  '0': 11,
  minus: 12,
  equal: 13,
  backspace: 14,
  tab: 15,
  q: 16,
  w: 17,
  e: 18,
  r: 19,
  t: 20,
  y: 21,
  u: 22,
  i: 23,
  o: 24,
  p: 25,
  '[': 26,
  leftbrace: 26,
  ']': 27,
  rightbrace: 27,
  enter: 28,
  return: 28,
  ctrl: 29,
  control: 29,
  a: 30,
  s: 31,
  d: 32,
  f: 33,
  g: 34,
  h: 35,
  j: 36,
  k: 37,
  l: 38,
  ';': 39,
  semicolon: 39,
  apostrophe: 40,
  '`': 41,
  grave: 41,
  shift: 42,
  '\\': 43,
  backslash: 43,
  z: 44,
  x: 45,
  c: 46,
  v: 47,
  b: 48,
  n: 49,
  m: 50,
  ',': 51,
  comma: 51,
  '.': 52,
  period: 52,
  dot: 52,
  '/': 53,
  slash: 53,
  alt: 56,
  space: 57,
  spacebar: 57,
  f1: 59,
  f2: 60,
  f3: 61,
  f4: 62,
  f5: 63,
  f6: 64,
  f7: 65,
  f8: 66,
  f9: 67,
  f10: 68,
  f11: 87,
  f12: 88,
  super: 125,
  meta: 125,
  win: 125,
  command: 125,
  home: 102,
  up: 103,
  pageup: 104,
  pgup: 104,
  left: 105,
  right: 106,
  end: 107,
  down: 108,
  pagedown: 109,
  pgdn: 109,
  insert: 110,
  delete: 111,
  del: 111,
};

/**
 * `dotool`'s steps, as one stdin script.
 *
 * It is the only Wayland backend here that scrolls, and it is also the only one
 * that reads a small action language (`mouseto`, `click left`, `wheel`,
 * `type`, `key`). A newline in typed text would end the `type` line early, so
 * each line is typed and then an Enter is pressed between them.
 */
function dotoolCommand(
  action: ComputerActionName,
  input: PointerInput,
): PointerCommand {
  const lines: string[] = [];
  if (action !== 'type' && action !== 'key') {
    if (input.point === undefined) {
      return {problem: `${action} needs x and y.`};
    }
    lines.push(`mouseto ${String(input.point.x)} ${String(input.point.y)}`);
  }
  switch (action) {
    case 'click':
      lines.push('click left');
      break;
    case 'double_click':
      lines.push('click left', 'click left');
      break;
    case 'right_click':
      lines.push('click right');
      break;
    case 'move':
      break;
    case 'scroll_up':
      lines.push(`wheel ${String(input.amount ?? 3)}`);
      break;
    case 'scroll_down':
      lines.push(`wheel -${String(input.amount ?? 3)}`);
      break;
    case 'key':
      if (input.keys === undefined || input.keys.trim().length === 0) {
        return {problem: 'key needs a key or chord such as "ctrl+s".'};
      }
      lines.push(`key ${input.keys}`);
      break;
    case 'type': {
      if (input.text === undefined || input.text.length === 0) {
        return {problem: 'type needs the text to type.'};
      }
      const parts = input.text.split('\n');
      for (const [index, part] of parts.entries()) {
        if (part.length > 0) {
          lines.push(`type ${part}`);
        }
        if (index < parts.length - 1) {
          lines.push('key enter');
        }
      }
      break;
    }
  }
  return {
    steps: [{file: 'dotool', args: [], stdin: `${lines.join('\n')}\n`}],
  };
}

/** A sentence for the approval card and the tool result. */
export function describeAction(
  action: string,
  point: ScreenPoint | undefined,
  details: {text?: string; keys?: string; amount?: number},
): string {
  const at = point === undefined ? '' : ` at ${String(point.x)}, ${String(point.y)}`;
  switch (action) {
    case 'click':
      return `Clicked${at}.`;
    case 'double_click':
      return `Double-clicked${at}.`;
    case 'right_click':
      return `Right-clicked${at}.`;
    case 'move':
      return `Moved the mouse${at}.`;
    case 'scroll_up':
      return `Scrolled up ${String(details.amount ?? 3)} steps${at}.`;
    case 'scroll_down':
      return `Scrolled down ${String(details.amount ?? 3)} steps${at}.`;
    case 'type':
      return `Typed ${String(details.text?.length ?? 0)} characters.`;
    case 'key':
      return `Pressed ${details.keys ?? 'a key'}.`;
    default:
      return 'The action ran.';
  }
}
