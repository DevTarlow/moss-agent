/**
 * The parts of computer use that can be tested without a window.
 *
 * Electron owns the capture and Node owns the child process; what is left is
 * arithmetic and a command table, and those are the two places a click lands in
 * the wrong part of the screen. Keeping them here means the mapping and the
 * argv can be asserted on a machine with no X server and no `xdotool`, which is
 * the only honest way to ship this feature on the development machine.
 */

/** One display, as Electron describes it. */
export interface DisplayInfo {
  id: number;
  bounds: {x: number; y: number; width: number; height: number};
  scaleFactor: number;
}

/** How the driver takes a picture and runs a command. */
export interface ComputerDriver {
  readonly platform: NodeJS.Platform;
  /**
   * `x11`, `wayland`, or undefined when the session does not say.
   *
   * The input driver is X11-only in this build; this is what lets the card say
   * why before the model tries, rather than a click that silently does nothing.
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
    options: {timeoutMs: number; signal?: AbortSignal},
  ): Promise<{stdout: string; stderr: string}>;
  hasXdotool(): Promise<boolean>;
}

export interface InputAvailability {
  available: boolean;
  detail: string;
}

/**
 * Whether pointer and keyboard control can work here.
 *
 * The order is the order somebody would fix them: the platform first, because
 * nothing else matters on macOS or Windows in this build; then the session,
 * because XWayland is not an X11 session; then the tool.
 */
export function inputAvailability(
  driver: Pick<ComputerDriver, 'platform' | 'sessionType'>,
  hasXdotool: boolean,
): InputAvailability {
  if (driver.platform !== 'linux') {
    return {
      available: false,
      detail:
        'Pointer and keyboard control is implemented for Linux/X11 in this ' +
        'build.',
    };
  }
  if (driver.sessionType !== 'x11') {
    return {
      available: false,
      detail:
        driver.sessionType === 'wayland'
          ? 'This is a Wayland session. Pointer and keyboard control needs an ' +
            'X11 session.'
          : 'This session does not report X11. Pointer and keyboard control ' +
            'needs an X11 session.',
    };
  }
  if (!hasXdotool) {
    return {
      available: false,
      detail:
        'xdotool is not installed. Install it (for example, sudo apt install ' +
        'xdotool) to let a bot control the pointer and keyboard.',
    };
  }
  return {
    available: true,
    detail: 'Pointer and keyboard control are available.',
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

export interface PointerCommand {
  file: string;
  args: string[];
}

/**
 * The `xdotool` argv for one action.
 *
 * Every argument is separate and there is never a shell: the text to type is
 * one argv element, and a text beginning with a dash is protected by the `--`
 * that follows `type`'s options.
 */
export function pointerCommand(input: {
  action: string;
  point?: ScreenPoint;
  text?: string;
  keys?: string;
  amount?: number;
}): PointerCommand | {problem: string} {
  const at =
    input.point === undefined
      ? []
      : ['mousemove', '--sync', String(input.point.x), String(input.point.y)];
  const steps = input.amount ?? 3;
  switch (input.action) {
    case 'click':
      return at.length === 0
        ? {problem: 'click needs x and y.'}
        : {file: 'xdotool', args: [...at, 'click', '1']};
    case 'double_click':
      return at.length === 0
        ? {problem: 'double_click needs x and y.'}
        : {file: 'xdotool', args: [...at, 'click', '--repeat', '2', '1']};
    case 'right_click':
      return at.length === 0
        ? {problem: 'right_click needs x and y.'}
        : {file: 'xdotool', args: [...at, 'click', '3']};
    case 'move':
      return at.length === 0
        ? {problem: 'move needs x and y.'}
        : {file: 'xdotool', args: at};
    case 'scroll_up':
      return at.length === 0
        ? {problem: 'scroll_up needs x and y.'}
        : {file: 'xdotool', args: [...at, 'click', '--repeat', String(steps), '4']};
    case 'scroll_down':
      return at.length === 0
        ? {problem: 'scroll_down needs x and y.'}
        : {file: 'xdotool', args: [...at, 'click', '--repeat', String(steps), '5']};
    case 'type':
      return input.text === undefined || input.text.length === 0
        ? {problem: 'type needs the text to type.'}
        : {
            file: 'xdotool',
            args: ['type', '--clearmodifiers', '--delay', '12', '--', input.text],
          };
    case 'key':
      return input.keys === undefined || input.keys.trim().length === 0
        ? {problem: 'key needs a key or chord such as "ctrl+s".'}
        : {
            file: 'xdotool',
            args: ['key', '--clearmodifiers', input.keys],
          };
    default:
      return {problem: `There is no "${input.action}" action.`};
  }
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
