/**
 * Computer use, with the window and the child process faked.
 *
 * The real driver is Electron plus whichever input backend answered its probe.
 * The proof that has to hold here is the part that decides where a click lands
 * and which argv runs: a wrong ratio or a shell string would pass a manual test
 * on a 1× display and fail on the person's laptop, and an argv built for the
 * wrong display server fails with nothing on screen to explain it.
 */
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {
  inputAvailability,
  mapImagePoint,
  pointerCommand,
  ydotoolKeys,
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
    inputBackend: async () => 'xdotool',
    ...overrides,
  };
}

describe('inputAvailability', () => {
  it('names a Wayland backend when one answered', () => {
    const status = inputAvailability(
      {platform: 'linux', sessionType: 'wayland'},
      'ydotool',
    );
    expect(status.available).toBe(true);
    expect(status.detail).toContain('ydotool');
    // ydotool 1.0 cannot send a wheel event; the card says how it scrolls.
    expect(status.detail).toContain('Page Up');
    expect(status.detail).toContain('Page Down');
    expect(status.detail).not.toContain('except');
  });

  it('does not send a Wayland user to an X11 tool', () => {
    const status = inputAvailability(
      {platform: 'linux', sessionType: 'wayland'},
      undefined,
    );
    expect(status.available).toBe(false);
    expect(status.detail).toContain('Wayland');
    expect(status.detail).toContain('ydotool');
    expect(status.detail).toContain('dotool');
  });

  it('names xdotool on X11 when nothing answered', () => {
    const status = inputAvailability(
      {platform: 'linux', sessionType: 'x11'},
      undefined,
    );
    expect(status.available).toBe(false);
    expect(status.detail).toContain('xdotool');
    expect(status.detail).toContain('ydotool');
  });

  it('is honest about the other platforms', () => {
    const mac = inputAvailability(
      {platform: 'darwin', sessionType: undefined},
      undefined,
    );
    expect(mac.available).toBe(false);
    expect(mac.detail).toContain('macOS');

    const windows = inputAvailability(
      {platform: 'win32', sessionType: undefined},
      undefined,
    );
    expect(windows.available).toBe(false);
    expect(windows.detail).toContain('Windows');
  });

  it('is available on X11 with the tool', () => {
    expect(
      inputAvailability({platform: 'linux', sessionType: 'x11'}, 'xdotool')
        .available,
    ).toBe(true);
  });

  it('says how a backend scrolls when it has no wheel', () => {
    const status = inputAvailability(
      {platform: 'linux', sessionType: 'wayland'},
      'ydotool',
    );
    expect(status.detail).toContain('cannot send a wheel event');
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
      pointerCommand('xdotool', {action: 'click', point: {x: 640, y: 360}}),
    ).toEqual({
      steps: [
        {
          file: 'xdotool',
          args: ['mousemove', '--sync', '640', '360', 'click', '1'],
        },
      ],
    });
  });

  it('keeps typed text in one argument after the --', () => {
    expect(
      pointerCommand('xdotool', {
        action: 'type',
        text: '--not an option',
        point: undefined,
      }),
    ).toEqual({
      steps: [
        {
          file: 'xdotool',
          args: [
            'type',
            '--clearmodifiers',
            '--delay',
            '12',
            '--',
            '--not an option',
          ],
        },
      ],
    });
  });

  it('refuses an action with no coordinates', () => {
    const command = pointerCommand('xdotool', {action: 'click'});
    expect('problem' in command).toBe(true);
  });
});

describe('the Wayland backends', () => {
  it('moves and clicks in two ydotool steps', () => {
    expect(
      pointerCommand('ydotool', {action: 'click', point: {x: 40, y: 50}}),
    ).toEqual({
      steps: [
        {file: 'ydotool', args: ['mousemove', '--absolute', '40', '50']},
        {file: 'ydotool', args: ['click', '0xC0']},
      ],
    });
    const right = pointerCommand('ydotool', {
      action: 'right_click',
      point: {x: 1, y: 2},
    });
    expect('problem' in right ? undefined : right.steps[1]).toEqual({
      file: 'ydotool',
      args: ['click', '0xC1'],
    });
  });

  it('sends ydotool text on stdin, so a dash is never an option', () => {
    expect(
      pointerCommand('ydotool', {action: 'type', text: '-rf /'}),
    ).toEqual({
      steps: [
        {file: 'ydotool', args: ['type', '-f', '-'], stdin: '-rf /'},
      ],
    });
  });

  it('turns a chord into Linux input codes for ydotool', () => {
    expect(ydotoolKeys('ctrl+s')).toEqual({
      codes: ['29:1', '31:1', '31:0', '29:0'],
    });
    expect(ydotoolKeys('cTRL+SHIFT+Tab')).toEqual({
      codes: ['29:1', '42:1', '15:1', '15:0', '42:0', '29:0'],
    });
    expect('problem' in ydotoolKeys('ctrl+banana')).toBe(true);
    expect('problem' in ydotoolKeys('')).toBe(true);
  });

  /*
   * ydotool 1.0 has no wheel event, so "scroll" becomes the key a person would
   * press. The move stays first because a focus-follows-mouse desktop uses it
   * to give the window under the point the keyboard focus Page Down acts on.
   */
  it('scrolls on ydotool with the page keys', () => {
    expect(
      pointerCommand('ydotool', {action: 'scroll_down', point: {x: 1, y: 2}}),
    ).toEqual({
      steps: [
        {file: 'ydotool', args: ['mousemove', '--absolute', '1', '2']},
        {file: 'ydotool', args: ['key', '109:1', '109:0']},
      ],
    });
    expect(
      pointerCommand('ydotool', {action: 'scroll_up', point: {x: 1, y: 2}}),
    ).toEqual({
      steps: [
        {file: 'ydotool', args: ['mousemove', '--absolute', '1', '2']},
        {file: 'ydotool', args: ['key', '104:1', '104:0']},
      ],
    });
  });

  it('writes one dotool script, scrolling included', () => {
    expect(
      pointerCommand('dotool', {action: 'click', point: {x: 7, y: 8}}),
    ).toEqual({
      steps: [{file: 'dotool', args: [], stdin: 'mouseto 7 8\nclick left\n'}],
    });
    expect(
      pointerCommand('dotool', {
        action: 'scroll_up',
        point: {x: 0, y: 0},
        amount: 2,
      }),
    ).toEqual({
      steps: [{file: 'dotool', args: [], stdin: 'mouseto 0 0\nwheel 2\n'}],
    });
  });

  it('types multiline dotool text with an Enter between lines', () => {
    expect(
      pointerCommand('dotool', {action: 'type', text: 'one\ntwo'}),
    ).toEqual({
      steps: [
        {
          file: 'dotool',
          args: [],
          stdin: 'type one\nkey enter\ntype two\n',
        },
      ],
    });
  });

  it('refuses an action it does not know', () => {
    expect(
      'problem' in pointerCommand('xdotool', {action: 'drag'}),
    ).toBe(true);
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
    const computer = await service({
      sessionType: 'wayland',
      inputBackend: async () => undefined,
    });
    const status = await computer.status();
    expect(status.input.available).toBe(false);
    expect(status.input.detail).toContain('Wayland');
  });

  it('drives a Wayland click through ydotool, one step at a time', async () => {
    const calls: Array<{file: string; args: readonly string[]}> = [];
    const computer = await service({
      sessionType: 'wayland',
      inputBackend: async () => 'ydotool',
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
    expect(result.ok).toBe(true);
    expect(calls).toEqual([
      {file: 'ydotool', args: ['mousemove', '--absolute', '640', '360']},
      {file: 'ydotool', args: ['click', '0xC0']},
    ]);
  });

  it('scrolls a ydotool screen with Page Down and says so', async () => {
    const calls: Array<{file: string; args: readonly string[]}> = [];
    const computer = await service({
      sessionType: 'wayland',
      inputBackend: async () => 'ydotool',
      run: async (file, args) => {
        calls.push({file, args});
        return {stdout: '', stderr: ''};
      },
    });
    await computer.capture({sessionId: 'session', turnId: 'turn'});
    const result = await computer.act({
      action: 'scroll_down',
      x: 640,
      y: 360,
      sessionId: 'session',
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    expect(result.ok && result.detail).toContain('Pressed Page Down');
    expect(calls).toEqual([
      {file: 'ydotool', args: ['mousemove', '--absolute', '640', '360']},
      {file: 'ydotool', args: ['key', '109:1', '109:0']},
    ]);
  });

  it('passes a dotool action on stdin, and its text with it', async () => {
    const calls: Array<{file: string; args: readonly string[]; stdin?: string}> =
      [];
    const computer = await service({
      sessionType: 'wayland',
      inputBackend: async () => 'dotool',
      run: async (file, args, options) => {
        calls.push({
          file,
          args,
          ...(options.stdin === undefined ? {} : {stdin: options.stdin}),
        });
        return {stdout: '', stderr: ''};
      },
    });
    await computer.capture({sessionId: 'session', turnId: 'turn'});
    const result = await computer.act({
      action: 'type',
      text: 'hello\nworld',
      sessionId: 'session',
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    expect(calls).toEqual([
      {
        file: 'dotool',
        args: [],
        stdin: 'type hello\nkey enter\ntype world\n',
      },
    ]);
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
