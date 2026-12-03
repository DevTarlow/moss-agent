/**
 * Computer use, with the window and the child process faked.
 *
 * The real driver is Electron plus `xdotool`; this machine is Wayland and has
 * neither, so the proof that has to hold here is the part that decides where a
 * click lands and which argv runs. A wrong ratio or a shell string would pass a
 * manual test on a 1× display and fail on the person's laptop.
 */
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {
  inputAvailability,
  mapImagePoint,
  pointerCommand,
  type ComputerDriver,
  type DisplayInfo,
} from '../src/main/computer-driver.js';
import {createDesktopComputer} from '../src/main/computer-service.js';

const displays: DisplayInfo[] = [
  {id: 1, bounds: {x: 0, y: 0, width: 1_280, height: 720}, scaleFactor: 1},
];

function driver(overrides: Partial<ComputerDriver> = {}): ComputerDriver {
  return {
    platform: 'linux',
    sessionType: 'x11',
    displays: () => displays,
    capture: async () => ({
      png: Buffer.from([137, 80, 78, 71]),
      width: 1_280,
      height: 720,
    }),
    run: async () => ({stdout: '', stderr: ''}),
    hasXdotool: async () => true,
    ...overrides,
  };
}

describe('inputAvailability', () => {
  it('says why Wayland cannot click', () => {
    const status = inputAvailability(
      {platform: 'linux', sessionType: 'wayland'},
      true,
    );
    expect(status.available).toBe(false);
    expect(status.detail).toContain('Wayland');
  });

  it('names the missing tool', () => {
    const status = inputAvailability(
      {platform: 'linux', sessionType: 'x11'},
      false,
    );
    expect(status.available).toBe(false);
    expect(status.detail).toContain('xdotool');
  });

  it('is honest about the other platforms', () => {
    const status = inputAvailability(
      {platform: 'darwin', sessionType: 'x11'},
      true,
    );
    expect(status.available).toBe(false);
    expect(status.detail).toContain('Linux');
  });

  it('is available on X11 with the tool', () => {
    expect(
      inputAvailability({platform: 'linux', sessionType: 'x11'}, true)
        .available,
    ).toBe(true);
  });
});

describe('mapImagePoint', () => {
  it('maps a downscaled picture back to the display', () => {
    expect(
      mapImagePoint(
        {x: 640, y: 360},
        {width: 1_280, height: 720},
        { ...displays[0]!, bounds: {x: 0, y: 0, width: 2_560, height: 1_440} },
      ),
    ).toEqual({x: 1_280, y: 720});
  });

  it('applies the display scale and origin', () => {
    expect(
      mapImagePoint(
        {x: 100, y: 50},
        {width: 1_000, height: 500},
        {
          id: 2,
          bounds: {x: 1_920, y: 0, width: 1_000, height: 500},
          scaleFactor: 2,
        },
      ),
    ).toEqual({x: 4_040, y: 100});
  });

  it('refuses a point outside the picture', () => {
    const mapped = mapImagePoint(
      {x: 1_280, y: 0},
      {width: 1_280, height: 720},
      displays[0]!,
    );
    expect('problem' in mapped && mapped.problem).toContain('outside');
  });
});

describe('pointerCommand', () => {
  it('builds one argv with no shell', () => {
    expect(
      pointerCommand({action: 'click', point: {x: 640, y: 360}}),
    ).toEqual({
      file: 'xdotool',
      args: ['mousemove', '--sync', '640', '360', 'click', '1'],
    });
  });

  it('keeps typed text in one argument after the --', () => {
    expect(
      pointerCommand({action: 'type', text: '--not an option', point: undefined}),
    ).toEqual({
      file: 'xdotool',
      args: ['type', '--clearmodifiers', '--delay', '12', '--', '--not an option'],
    });
  });

  it('refuses an action with no coordinates', () => {
    const command = pointerCommand({action: 'click'});
    expect('problem' in command).toBe(true);
  });
});

describe('DesktopComputerService', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) {
      await rm(dir, {recursive: true, force: true});
      dir = undefined;
    }
  });

  async function service(
    overrides: Partial<ComputerDriver> = {},
    now = 1_000,
  ) {
    dir ??= await mkdtemp(join(process.cwd(), '.marimo-computer-'));
    return createDesktopComputer({
      root: dir,
      driver: driver(overrides),
      now: () => now,
      delay: async () => undefined,
    });
  }

  it('captures into the conversation and turn', async () => {
    const computer = await service();
    const captured = await computer.capture({
      sessionId: 'session',
      turnId: 'turn',
    });
    expect(captured).toEqual({
      ok: true,
      image: 'screen-1.png',
      width: 1_280,
      height: 720,
    });
    expect(
      await readdir(join(dir!, 'session', 'turn')),
    ).toEqual(['screen-1.png']);
  });

  it('clicks where the picture said, then waits for the screen to settle', async () => {
    const calls: Array<{file: string; args: readonly string[]}> = [];
    const computer = await service({
      run: async (file, args) => {
        calls.push({file, args});
        return {stdout: '', stderr: ''};
      },
    });
    await computer.capture({sessionId: 'session', turnId: 'turn'});
    const result = await computer.act({
      action: 'click',
      x: 640,
      y: 360,
      sessionId: 'session',
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ok: true, detail: 'Clicked at 640, 360.'});
    expect(calls).toEqual([
      {
        file: 'xdotool',
        args: ['mousemove', '--sync', '640', '360', 'click', '1'],
      },
    ]);
  });

  it('refuses to act before a look', async () => {
    const computer = await service();
    const result = await computer.act({
      action: 'click',
      x: 1,
      y: 1,
      sessionId: 'session',
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.problem).toContain('Look at the screen first');
  });

  it('refuses a point outside the picture', async () => {
    const computer = await service();
    await computer.capture({sessionId: 'session', turnId: 'turn'});
    const result = await computer.act({
      action: 'click',
      x: 5_000,
      y: 1,
      sessionId: 'session',
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.problem).toContain('outside the picture');
  });

  it('shows the Wayland refusal in the status', async () => {
    const computer = await service({sessionType: 'wayland'});
    const status = await computer.status();
    expect(status.input.available).toBe(false);
    expect(status.input.detail).toContain('Wayland');
  });

  it('probes the capture path without keeping the picture', async () => {
    const computer = await service();
    const result = await computer.test();
    expect(result.ok).toBe(true);
    expect(result.width).toBe(1_280);
    await expect(readdir(dir!)).resolves.toEqual([]);
  });

  it('clears every screenshot and reports what it freed', async () => {
    const computer = await service();
    await computer.capture({sessionId: 'session', turnId: 'turn'});
    const cleared = await computer.clear();
    expect(cleared.freedBytes).toBeGreaterThan(0);
    await expect(readdir(dir!)).rejects.toThrow();
  });
});
