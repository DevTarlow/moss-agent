/**
 * The Electron half of computer use: the capture and the child process.
 *
 * Everything that can be tested without a window lives in
 * `computer-service.ts` and `computer-driver.ts`; this file is the adapter the
 * main process injects. It imports Electron, which the packages cannot, and it
 * starts `xdotool`, which is why the AGENTS invariant about child processes now
 * says "nothing starts a chat model" rather than "there is only one child".
 */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

import {desktopCapturer, screen} from 'electron';

import type {
  ComputerDriver,
  DisplayInfo,
} from './computer-driver.js';
import {
  createDesktopComputer,
  type DesktopComputer,
} from './computer-service.js';

const execFileAsync = promisify(execFile);
const MAX_CAPTURE_WIDTH = 2_560;
const MAX_CAPTURE_HEIGHT = 1_600;
const COMMAND_MAX_BUFFER = 1024 * 1024;

/**
 * What the session calls itself.
 *
 * `XDG_SESSION_TYPE` is the answer on a normal Linux login; the two display
 * variables are the fallback for a session that does not set it, and the order
 * matters because an XWayland window has both.
 */
function sessionType(): string | undefined {
  const reported = process.env['XDG_SESSION_TYPE']?.toLowerCase();
  if (reported === 'x11' || reported === 'wayland') {
    return reported;
  }
  if (process.env['WAYLAND_DISPLAY']) {
    return 'wayland';
  }
  if (process.env['DISPLAY']) {
    return 'x11';
  }
  return undefined;
}

function primaryDisplay(): DisplayInfo {
  const display = screen.getPrimaryDisplay();
  return {
    id: display.id,
    bounds: {
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
    },
    scaleFactor: display.scaleFactor,
  };
}

function electronDriver(): ComputerDriver {
  return {
    platform: process.platform,
    sessionType: sessionType(),
    displays() {
      return [primaryDisplay()];
    },
    async capture(display, maxWidth) {
      const scale = display.scaleFactor;
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: {
          width: Math.min(
            Math.round(display.bounds.width * scale),
            MAX_CAPTURE_WIDTH,
          ),
          height: Math.min(
            Math.round(display.bounds.height * scale),
            MAX_CAPTURE_HEIGHT,
          ),
        },
      });
      const source =
        sources.find((candidate) => candidate.display_id === String(display.id)) ??
        sources[0];
      if (source === undefined) {
        throw new Error('Electron reported no screen to capture.');
      }
      let image = source.thumbnail;
      const before = image.getSize();
      if (before.width === 0 || before.height === 0) {
        throw new Error('The screen capture was empty.');
      }
      if (before.width > maxWidth) {
        image = image.resize({width: maxWidth});
      }
      const size = image.getSize();
      return {png: image.toPNG(), width: size.width, height: size.height};
    },
    async run(file, args, options) {
      const result = await execFileAsync(file, [...args], {
        timeout: options.timeoutMs,
        maxBuffer: COMMAND_MAX_BUFFER,
        ...(options.signal === undefined ? {} : {signal: options.signal}),
      });
      return {stdout: result.stdout, stderr: result.stderr};
    },
    async hasXdotool() {
      try {
        await execFileAsync('which', ['xdotool'], {
          timeout: 2_000,
          maxBuffer: 64 * 1024,
        });
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** The service the main process owns, built on Electron's capture. */
export function createComputer(root: string): DesktopComputer {
  return createDesktopComputer({root, driver: electronDriver()});
}
