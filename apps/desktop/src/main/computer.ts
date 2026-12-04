/**
 * The Electron half of computer use: the capture and the child process.
 *
 * Everything that can be tested without a window lives in
 * `computer-service.ts` and `computer-driver.ts`; this file is the adapter the
 * main process injects. It imports Electron, which the packages cannot, and it
 * starts the input backend's process, which is why the AGENTS invariant about
 * child processes now says "nothing starts a chat model" rather than "there is
 * only one child".
 *
 * **The backend is probed, not assumed.** `xdotool` is X11's and cannot reach a
 * native Wayland window; `ydotool` and `dotool` write to `/dev/uinput` and work
 * on either session. Each probe is a harmless command — `which`, `ydotool
 * debug` (which contacts the daemon and injects nothing), or `dotool` with
 * empty stdin — so a backend is offered only after it has answered.
 */
import {spawn} from 'node:child_process';

import {desktopCapturer, screen} from 'electron';

import type {
  ComputerDriver,
  DisplayInfo,
  InputBackendId,
} from './computer-driver.js';
import {
  createDesktopComputer,
  type DesktopComputer,
} from './computer-service.js';

const MAX_CAPTURE_WIDTH = 2_560;
const MAX_CAPTURE_HEIGHT = 1_600;
const COMMAND_MAX_BUFFER = 1024 * 1024;
const PROBE_TIMEOUT_MS = 3_000;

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

/**
 * One child process with bounded output, an optional stdin and the turn's stop.
 *
 * `execFile` cannot write to stdin, and two of the backends read their action
 * from it; that is the whole reason this is a `spawn` rather than a promisified
 * `execFile`.
 */
function runCommand(
  file: string,
  args: readonly string[],
  options: {timeoutMs: number; signal?: AbortSignal; stdin?: string},
): Promise<{stdout: string; stderr: string}> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {stdio: ['pipe', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onAbort !== undefined) {
        options.signal?.removeEventListener('abort', onAbort);
      }
      if (error === undefined) {
        resolve({stdout, stderr});
      } else {
        reject(error);
      }
    };
    onAbort = (): void => {
      child.kill('SIGKILL');
      finish(new Error('The action was stopped.'));
    };
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`${file} did not finish in ${String(options.timeoutMs)}ms.`));
    }, options.timeoutMs);
    options.signal?.addEventListener('abort', onAbort, {once: true});
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < COMMAND_MAX_BUFFER) {
        stdout += chunk;
      }
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < COMMAND_MAX_BUFFER) {
        stderr += chunk;
      }
    });
    child.on('error', (error) => {
      finish(error);
    });
    child.on('close', (code) => {
      if (code === 0) {
        finish();
        return;
      }
      finish(
        new Error(
          stderr.trim().length > 0
            ? stderr.trim().slice(0, 300)
            : `${file} exited with ${String(code)}.`,
        ),
      );
    });
    child.stdin.end(options.stdin ?? '');
  });
}

/** The probe for one backend: a command that injects nothing. */
async function probeBackend(id: InputBackendId): Promise<boolean> {
  try {
    if (id === 'xdotool') {
      await runCommand('which', ['xdotool'], {timeoutMs: 2_000});
    } else if (id === 'ydotool') {
      await runCommand('ydotool', ['debug'], {timeoutMs: PROBE_TIMEOUT_MS});
    } else {
      await runCommand('dotool', [], {
        timeoutMs: PROBE_TIMEOUT_MS,
        stdin: '',
      });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Which input backend this machine has.
 *
 * On Wayland only the uinput family can reach a native window, so xdotool is
 * not a candidate there even if it is installed. On X11 xdotool is preferred
 * because it needs no daemon; if it is missing, the uinput tools still work on
 * an X11 screen, which is the case this order exists for.
 */
async function inputBackend(): Promise<InputBackendId | undefined> {
  if (process.platform !== 'linux') {
    return undefined;
  }
  const candidates: InputBackendId[] =
    sessionType() === 'wayland'
      ? ['dotool', 'ydotool']
      : ['xdotool', 'dotool', 'ydotool'];
  for (const candidate of candidates) {
    if (await probeBackend(candidate)) {
      return candidate;
    }
  }
  return undefined;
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
      return await runCommand(file, args, options);
    },
    async inputBackend() {
      return await inputBackend();
    },
  };
}

/** The service the main process owns, built on Electron's capture. */
export function createComputer(root: string): DesktopComputer {
  return createDesktopComputer({root, driver: electronDriver()});
}
