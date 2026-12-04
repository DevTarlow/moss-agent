/**
 * Computer use, with the window and the child process injected.
 *
 * The service owns the files, the last capture's geometry and the decision
 * whether this machine can act at all. The driver owns Electron's capture and
 * `xdotool`; splitting them is what lets the mapping, the caps and the refusals
 * be tested on a Wayland machine with no `xdotool`, while the Electron half
 * stays a thin adapter.
 *
 * A screenshot lives under `userData/computer/<session>/<turn>/`, is readable
 * only by the user, and is deleted with the conversation (the runtime's session
 * delete) or by **Clear screenshots**. The model only ever sees the newest
 * picture in the replayed conversation; older files stay for the transcript.
 */
import {
  mkdir,
  readdir,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import {basename, join} from 'node:path';

import type {
  ComputerActionInput,
  ComputerActionResult,
  ComputerCapture,
  ComputerStatus,
} from '@marimo/protocol';
import type {ComputerService} from '@marimo/agent';

import {
  describeAction,
  inputAvailability,
  mapImagePoint,
  pointerCommand,
  type ComputerDriver,
  type DisplayInfo,
  type ImageSize,
  type InputBackendId,
  type ScreenPoint,
} from './computer-driver.js';

/** The largest width a screenshot is downscaled to before it reaches a model. */
const MAX_IMAGE_WIDTH = 1280;
/** A turn that looks more than this many times keeps the newest pictures only. */
const MAX_PER_TURN = 20;
/** The whole session's screenshots are pruned oldest-turn-first past this. */
const MAX_SESSION_BYTES = 256 * 1024 * 1024;
/** A click based on a five-minute-old picture is a click on a different screen. */
const LAST_CAPTURE_MS = 5 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 5_000;
const SETTLE_MS = 200;
const INPUT_CACHE_MS = 5_000;

export interface DesktopComputer extends ComputerService {
  /** The Settings card's explicit probe; it captures and throws the picture away. */
  test(): Promise<{
    ok: boolean;
    detail: string;
    width?: number;
    height?: number;
  }>;
  /** Deletes every screenshot this app has taken. */
  clear(): Promise<{freedBytes: number}>;
}

interface LastCapture {
  image: ImageSize;
  display: DisplayInfo;
  at: number;
}

export interface DesktopComputerOptions {
  root: string;
  driver: ComputerDriver;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
}

export function createDesktopComputer(
  options: DesktopComputerOptions,
): DesktopComputer {
  return new DesktopComputerService(options);
}

class DesktopComputerService implements DesktopComputer {
  private readonly root: string;
  private readonly driver: ComputerDriver;
  private readonly now: () => number;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly last = new Map<string, LastCapture>();
  private inputCache:
    | {
        at: number;
        value: ReturnType<typeof inputAvailability> & {backend?: InputBackendId};
      }
    | undefined;

  constructor(options: DesktopComputerOptions) {
    this.root = options.root;
    this.driver = options.driver;
    this.now = options.now ?? Date.now;
    this.delay = options.delay ?? sleep;
  }

  async status(): Promise<ComputerStatus> {
    const displays = this.driver.displays();
    const input = await this.input();
    return {
      screen:
        displays.length === 0
          ? {
              available: false,
              detail: 'Electron cannot see a display to capture.',
            }
          : {
              available: true,
              detail:
                'Screen capture is available. A capture may still need the ' +
                'desktop’s permission the first time.',
            },
      input: {available: input.available, detail: input.detail},
      platform: this.driver.platform,
      screenshotsBytes: await bytesIn(this.root),
    };
  }

  async capture(request: {
    sessionId: string;
    turnId: string;
  }): Promise<ComputerCapture> {
    const display = this.driver.displays()[0];
    if (display === undefined) {
      return {ok: false, problem: 'There is no display to capture.'};
    }
    if (request.sessionId.length === 0 || request.turnId.length === 0) {
      return {
        ok: false,
        problem: 'This turn has no conversation to keep a picture in.',
      };
    }
    try {
      const image = await this.driver.capture(display, MAX_IMAGE_WIDTH);
      const directory = join(this.root, request.sessionId, request.turnId);
      await mkdir(directory, {recursive: true});
      const file = join(directory, `screen-${await nextIndex(directory)}.png`);
      await writeFile(file, image.png, {mode: 0o600});
      this.last.set(request.sessionId, {
        image: {width: image.width, height: image.height},
        display,
        at: this.now(),
      });
      await pruneTurn(directory);
      await pruneSession(
        join(this.root, request.sessionId),
        request.turnId,
      );
      return {
        ok: true,
        image: basename(file),
        width: image.width,
        height: image.height,
      };
    } catch (error) {
      return {
        ok: false,
        problem: `The screen could not be captured: ${describe(error)}`,
      };
    }
  }

  async act(
    request: ComputerActionInput & {
      sessionId: string;
      signal: AbortSignal;
    },
  ): Promise<ComputerActionResult> {
    const input = await this.input();
    if (!input.available) {
      return {ok: false, problem: input.detail};
    }
    if (request.signal.aborted) {
      return {ok: false, problem: 'The turn was stopped before the action ran.'};
    }
    const capture = this.last.get(request.sessionId);
    if (capture === undefined) {
      return {
        ok: false,
        problem: 'Look at the screen first so the coordinates are current.',
      };
    }
    if (this.now() - capture.at > LAST_CAPTURE_MS) {
      return {
        ok: false,
        problem:
          'The last screenshot is more than five minutes old. Look at the ' +
          'screen again.',
      };
    }
    let point: ScreenPoint | undefined;
    if (
      request.action !== 'type' &&
      request.action !== 'key'
    ) {
      if (request.x === undefined || request.y === undefined) {
        return {
          ok: false,
          problem: `${request.action} needs x and y from the screenshot.`,
        };
      }
      const mapped = mapImagePoint(
        {x: request.x, y: request.y},
        capture.image,
        capture.display,
      );
      if ('problem' in mapped) {
        return {ok: false, problem: mapped.problem};
      }
      point = mapped;
    }
    if (input.backend === undefined) {
      return {ok: false, problem: input.detail};
    }
    const command = pointerCommand(input.backend, {
      action: request.action,
      ...(point === undefined ? {} : {point}),
      ...(request.text === undefined ? {} : {text: request.text}),
      ...(request.keys === undefined ? {} : {keys: request.keys}),
      ...(request.amount === undefined ? {} : {amount: request.amount}),
    });
    if ('problem' in command) {
      return {ok: false, problem: command.problem};
    }
    try {
      for (const step of command.steps) {
        await this.driver.run(step.file, step.args, {
          timeoutMs: COMMAND_TIMEOUT_MS,
          signal: request.signal,
          ...(step.stdin === undefined ? {} : {stdin: step.stdin}),
        });
      }
    } catch (error) {
      if (request.signal.aborted) {
        return {ok: false, problem: 'The action was stopped.'};
      }
      return {
        ok: false,
        problem: `The computer did not carry out the action: ${describe(error)}`,
      };
    }
    /*
     * A click followed immediately by the next screenshot often catches the
     * window before it has painted. The pause is after every action, not just a
     * click, because typing and scrolling need it too.
     */
    await this.delay(SETTLE_MS);
    return {
      ok: true,
      detail: describeAction(request.action, point, {
        ...(request.text === undefined ? {} : {text: request.text}),
        ...(request.keys === undefined ? {} : {keys: request.keys}),
        ...(request.amount === undefined ? {} : {amount: request.amount}),
      }, input.backend),
    };
  }

  async test(): Promise<{
    ok: boolean;
    detail: string;
    width?: number;
    height?: number;
  }> {
    const display = this.driver.displays()[0];
    if (display === undefined) {
      return {ok: false, detail: 'Electron cannot see a display to capture.'};
    }
    try {
      const image = await this.driver.capture(display, 640);
      return {
        ok: true,
        detail: `Captured a ${String(image.width)}×${String(image.height)} picture.`,
        width: image.width,
        height: image.height,
      };
    } catch (error) {
      return {
        ok: false,
        detail: `The screen could not be captured: ${describe(error)}`,
      };
    }
  }

  async clear(): Promise<{freedBytes: number}> {
    const freedBytes = await bytesIn(this.root);
    await rm(this.root, {recursive: true, force: true});
    this.last.clear();
    return {freedBytes};
  }

  private async input(): Promise<
    ReturnType<typeof inputAvailability> & {backend?: InputBackendId}
  > {
    const now = this.now();
    if (
      this.inputCache !== undefined &&
      now - this.inputCache.at < INPUT_CACHE_MS
    ) {
      return this.inputCache.value;
    }
    let backend: InputBackendId | undefined;
    try {
      backend = await this.driver.inputBackend();
    } catch {
      backend = undefined;
    }
    const value = {
      ...inputAvailability(this.driver, backend),
      ...(backend === undefined ? {} : {backend}),
    };
    this.inputCache = {at: now, value};
    return value;
  }
}

/** The next free `screen-N.png` index in one turn's folder. */
async function nextIndex(directory: string): Promise<number> {
  const names = await readdir(directory).catch(() => []);
  let highest = 0;
  for (const name of names) {
    const match = /^screen-(\d+)\.png$/u.exec(name);
    if (match !== null) {
      highest = Math.max(highest, Number(match[1]));
    }
  }
  return highest + 1;
}

/** Keeps the newest pictures in one turn, so a look-loop cannot fill the disk. */
async function pruneTurn(directory: string): Promise<void> {
  const names = (await readdir(directory).catch(() => []))
    .map((name) => {
      const match = /^screen-(\d+)\.png$/u.exec(name);
      return match === null ? undefined : {name, index: Number(match[1])};
    })
    .filter(
      (entry): entry is {name: string; index: number} => entry !== undefined,
    )
    .sort((left, right) => left.index - right.index);
  for (const entry of names.slice(0, Math.max(0, names.length - MAX_PER_TURN))) {
    await unlink(join(directory, entry.name)).catch(() => undefined);
  }
}

/**
 * Prunes whole turns once a conversation's screenshots pass the cap.
 *
 * The current turn is never deleted: the picture the model may be about to see
 * is worth more than the oldest look, and the next capture will try again.
 */
async function pruneSession(
  sessionDirectory: string,
  currentTurn: string,
): Promise<void> {
  let total = await bytesIn(sessionDirectory);
  if (total <= MAX_SESSION_BYTES) {
    return;
  }
  const entries = await readdir(sessionDirectory, {withFileTypes: true}).catch(
    () => [],
  );
  const turns: Array<{name: string; at: number}> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === currentTurn) {
      continue;
    }
    const info = await stat(join(sessionDirectory, entry.name)).catch(
      () => undefined,
    );
    if (info !== undefined) {
      turns.push({name: entry.name, at: info.mtimeMs});
    }
  }
  turns.sort((left, right) => left.at - right.at);
  for (const turn of turns) {
    if (total <= MAX_SESSION_BYTES) {
      break;
    }
    const directory = join(sessionDirectory, turn.name);
    const size = await bytesIn(directory);
    await rm(directory, {recursive: true, force: true}).catch(() => undefined);
    total -= size;
  }
}

/** Bytes under a directory, missing directories counting as zero. */
async function bytesIn(directory: string): Promise<number> {
  const entries = await readdir(directory, {withFileTypes: true}).catch(
    () => [],
  );
  let total = 0;
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      total += await bytesIn(path);
    } else if (entry.isFile()) {
      total += (await stat(path).catch(() => undefined))?.size ?? 0;
    }
  }
  return total;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
