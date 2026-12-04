import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, describe, expect, it, vi} from 'vitest';

import {resolveHarness} from '../harness/resolve.js';
import type {
  HarnessAppDefaults,
  HarnessProfile,
  HarnessSpec,
} from '../harness/spec.js';
import {CORE_TOOLS, gateFor, toolsFor} from './core-tools.js';
import type {ImageGenerationProvider} from '../tools/image-tool.js';
import type {ComputerService, ToolContext} from './tool-contract.js';

const app: HarnessAppDefaults = {
  model: {provider: 'deepseek', model: 'deepseek-chat'},
  allowPrivateNetworkFetch: false,
  learning: {mode: 'propose', retainTraces: false},
};

const profile: HarnessProfile = {
  id: 'writer',
  name: 'Writer',
  role: 'Write.',
  enabledTools: [
    'read_file',
    'list_dir',
    'write_file',
    'run_shell',
    'current_time',
  ],
  enabledSkills: [],
};

const roots: string[] = [];

async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(process.cwd(), '.marimo-core-tools-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((dir) =>
        rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 20}),
      ),
  );
});

function harness(
  root?: string,
  grants?: string[],
  permission?: 'read-only' | 'workspace-write' | 'full-access',
): HarnessSpec {
  return resolveHarness({
    profile:
      grants === undefined ? profile : {...profile, enabledTools: grants},
    app,
    version: 1,
    ...(root === undefined ? {} : {workspaceRoot: root}),
    ...(permission === undefined ? {} : {conversation: {permission}}),
  });
}

function tool(name: string) {
  const found = CORE_TOOLS.find((candidate) => candidate.name === name);
  if (found === undefined) {
    throw new Error(`No tool ${name}`);
  }
  return found;
}

function context(root: string): ToolContext {
  return {workspaceRoot: root, signal: new AbortController().signal};
}

describe('toolsFor', () => {
  it('offers only the tools the profile granted', () => {
    expect(
      toolsFor(harness(undefined, ['current_time'])).map((tool) => tool.name),
    ).toEqual(['current_time']);
  });

  it('does not offer a workspace tool when there is no Space', () => {
    const names = toolsFor(
      harness(undefined, ['current_time', 'read_file']),
    ).map((tool) => tool.name);
    expect(names).toEqual(['current_time']);
  });

  /*
   * The request tools are the one pair whose availability is about the runtime
   * rather than the Space. A turn with no inbox cannot record a proposal, and a
   * tool that answers "cannot ask" is a capability the model would narrate.
   */
  it('offers a request tool only when there is an inbox to record into', () => {
    const spec = harness('/tmp/space', ['request_tool', 'request_connector']);
    expect(toolsFor(spec, {}).map((entry) => entry.name)).toEqual([]);
    expect(toolsFor(spec, {learning: true}).map((entry) => entry.name)).toEqual(
      ['request_tool', 'request_connector'],
    );
  });

  it('offers a workspace tool when there is a Space', () => {
    expect(
      toolsFor(harness('/tmp/space', ['current_time', 'read_file'])).map(
        (tool) => tool.name,
      ),
    ).toEqual(['current_time', 'read_file']);
  });

  /*
   * The grant is the profile's and stays whole so a ledger restore does not
   * take tools away; the mode decides what this turn is offered.
   */
  it('does not offer the tools that change a Space in a read-only chat', () => {
    const spec = harness('/tmp/space', undefined, 'read-only');
    const names = toolsFor(spec).map((entry) => entry.name);
    expect(names).toEqual(['current_time', 'read_file', 'list_dir']);
    expect(names).not.toContain('write_file');
    expect(names).not.toContain('run_shell');
    // The grant itself is untouched, which is what the harness report restores.
    expect(spec.tools.grants).toContain('write_file');
    expect(spec.tools.grants).toContain('run_shell');
  });
});

describe('gateFor', () => {
  it('gates the shell always and an overwrite on the arguments', () => {
    const spec = harness('/tmp/space');
    expect(gateFor(spec, 'run_shell')).toBe('always');
    expect(gateFor(spec, 'write_file')).toBe('on-overwrite');
    expect(gateFor(spec, 'move_file')).toBe('on-overwrite');
    expect(gateFor(spec, 'delete_file')).toBe('always');
    expect(gateFor(spec, 'read_file')).toBe('never');
    // Renaming asks nothing, because it refuses a taken name rather than
    // replacing what is there: there is nothing for a card to warn about.
    expect(gateFor(spec, 'rename_file')).toBe('never');
  });
});

describe('computer use', () => {
  const grants = ['look_at_screen', 'control_computer'];

  function computerContext(computer: ComputerService): ToolContext {
    return {
      ...context('/tmp/space'),
      sessionId: 'session',
      turnId: 'turn',
      computer,
    };
  }

  function fakeComputer(
    calls: Array<Parameters<ComputerService['act']>[0]>,
  ): ComputerService {
    return {
      capture: async () => ({
        ok: true,
        image: 'screen-1.png',
        width: 1_280,
        height: 720,
      }),
      act: async (request) => {
        calls.push(request);
        return {ok: true, detail: 'Clicked at 640, 360.'};
      },
      status: async () => ({
        screen: {available: true, detail: 'ok'},
        input: {available: true, detail: 'ok'},
        platform: 'linux',
      }),
    };
  }

  it('offers neither tool when the install has no driver', () => {
    const spec = harness('/tmp/space', grants);
    expect(toolsFor(spec, {}).map((entry) => entry.name)).toEqual([]);
  });

  it('offers both when the switch is on and the bot has them', () => {
    const spec = harness('/tmp/space', grants);
    expect(
      toolsFor(spec, {computer: true}).map((entry) => entry.name),
    ).toEqual(grants);
  });

  it('lets a Read Only chat look but not act', () => {
    const spec = harness('/tmp/space', grants, 'read-only');
    expect(
      toolsFor(spec, {computer: true}).map((entry) => entry.name),
    ).toEqual(['look_at_screen']);
  });

  it('gates every look and every action', () => {
    // The definition's gate, not the harness policy: the policy table keeps
    // only the tools whose gate can be overridden, and a computer action is
    // always gated by the tool itself.
    expect(tool('look_at_screen').gate).toBe('always');
    expect(tool('control_computer').gate).toBe('always');
  });

  it('returns the picture the driver captured', async () => {
    const result = await tool('look_at_screen').execute(
      {},
      computerContext(fakeComputer([])),
    );
    expect(result.ok).toBe(true);
    expect(result.ok && result.result).toMatchObject({
      image: 'screen-1.png',
      width: 1_280,
      height: 720,
    });
  });

  it('refuses an action with no point before asking the driver', async () => {
    const calls: Array<Parameters<ComputerService['act']>[0]> = [];
    const result = await tool('control_computer').execute(
      {action: 'click'},
      computerContext(fakeComputer(calls)),
    );
    expect(result.ok).toBe(false);
    expect(!result.ok && result.result).toContain('x and y');
    expect(calls).toEqual([]);
  });

  it('passes a click, its point and the stop signal to the driver', async () => {
    const calls: Array<Parameters<ComputerService['act']>[0]> = [];
    const result = await tool('control_computer').execute(
      {action: 'click', x: 640, y: 360},
      computerContext(fakeComputer(calls)),
    );
    expect(result).toEqual({ok: true, result: 'Clicked at 640, 360.'});
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      action: 'click',
      x: 640,
      y: 360,
      sessionId: 'session',
    });
    expect(calls[0]?.['signal']).toBeInstanceOf(AbortSignal);
  });
});

describe('the core tools', () => {
  /*
   * The old live tool answered `new Date().toISOString()`, and a model read its
   * leading token as the time: at 23:37 local it said "6:37 PM". The answer now
   * leads with the wall clock and keeps the instant as a footnote, the form the
   * hosted date-only prompt points at when it says to call this tool.
   */
  it('answers the local time first, with the instant as a footnote', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-09T06:37:50.589Z'));
    try {
      const result = await tool('current_time').execute(
        {},
        {
          workspaceRoot: '',
          signal: new AbortController().signal,
        },
      );
      const now = new Date();
      const hour12 = ((now.getHours() + 11) % 12) + 1;
      const minute = String(now.getMinutes()).padStart(2, '0');
      const meridiem = now.getHours() < 12 ? 'AM' : 'PM';
      const text = String(result.ok ? result.result : '');

      expect(result.ok).toBe(true);
      expect(text.startsWith(`${hour12}:${minute} ${meridiem}`)).toBe(true);
      expect(text.startsWith(now.toISOString())).toBe(false);
      expect(text).toContain("the machine's local time");
      expect(text).toContain(now.toISOString());
      expect(text).toMatch(/UTC[+-]\d{2}:\d{2}/u);
    } finally {
      vi.useRealTimers();
    }
  });

  it('creates parent folders and writes a file', async () => {
    const dir = await workDir();
    const result = await tool('write_file').execute(
      {path: 'notes/today.md', content: 'hello'},
      context(dir),
    );
    expect(result.ok).toBe(true);
    expect(await readFile(join(dir, 'notes/today.md'), 'utf8')).toBe('hello');
  });

  it('takes a checkpoint before a write and before a delete', async () => {
    const dir = await workDir();
    const captured: Array<{action: string; path: string}> = [];
    const checkpoint: NonNullable<ToolContext['checkpoint']> = {
      capture: async (request) => {
        captured.push({action: request.action, path: request.path});
      },
      noteCommand: async () => undefined,
    };
    const withCheckpoint = (): ToolContext => ({
      ...context(dir),
      checkpoint,
    });

    await tool('write_file').execute(
      {path: 'notes.md', content: 'hello'},
      withCheckpoint(),
    );
    await writeFile(join(dir, 'gone.md'), 'body', 'utf8');
    await tool('delete_file').execute({path: 'gone.md'}, withCheckpoint());

    // The write is captured before the file exists, the delete before it goes.
    expect(captured).toEqual([
      {action: 'write', path: 'notes.md'},
      {action: 'delete', path: 'gone.md'},
    ]);
  });

  it('notes a command before running it', async () => {
    const dir = await workDir();
    const commands: string[] = [];
    const result = await tool('run_shell').execute(
      {command: 'true'},
      {
        ...context(dir),
        checkpoint: {
          capture: async () => undefined,
          noteCommand: async (command) => {
            commands.push(command);
          },
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(commands).toEqual(['true']);
  });

  it('refuses a path that leaves the Space', async () => {
    const dir = await workDir();
    const result = await tool('read_file').execute(
      {path: '../outside.txt'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('outside the workspace');
  });

  it('truncates a large read and says so', async () => {
    const dir = await workDir();
    await writeFile(
      join(dir, 'large.txt'),
      'x'.repeat(1024 * 1024 + 10),
      'utf8',
    );
    const result = await tool('read_file').execute(
      {path: 'large.txt'},
      context(dir),
    );
    expect(result.ok).toBe(true);
    expect(String(result.result)).toContain('[truncated:');
  });

  it('deletes one file', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'old.txt'), 'x', 'utf8');
    const result = await tool('delete_file').execute(
      {path: 'old.txt'},
      context(dir),
    );
    expect(result.ok).toBe(true);
    expect(String(result.result)).toContain('Deleted old.txt');
    await expect(stat(join(dir, 'old.txt'))).rejects.toThrow();
  });

  /*
   * One file per call, and never a folder. A recursive delete would put files
   * outside the turn's checkpoint, so the shape of the call makes it impossible
   * rather than the prompt asking nicely.
   */
  it('refuses to delete a folder', async () => {
    const dir = await workDir();
    await mkdir(join(dir, 'notes'));
    const result = await tool('delete_file').execute(
      {path: 'notes'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('folder');
    expect((await stat(join(dir, 'notes'))).isDirectory()).toBe(true);
  });

  it('refuses to delete a path that leaves the Space', async () => {
    const dir = await workDir();
    const result = await tool('delete_file').execute(
      {path: '../outside.txt'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('outside the workspace');
  });

  it('refuses to delete a file that is not there', async () => {
    const dir = await workDir();
    const result = await tool('delete_file').execute(
      {path: 'missing.txt'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('no such file');
  });

  it('renames a file and creates the folder it moves into', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'draft.md'), 'hello', 'utf8');
    const result = await tool('move_file').execute(
      {path: 'draft.md', to: 'archive/2026/draft.md'},
      context(dir),
    );
    expect(result.ok).toBe(true);
    expect(String(result.result)).toContain('Moved draft.md');
    expect(await readFile(join(dir, 'archive/2026/draft.md'), 'utf8')).toBe(
      'hello',
    );
    await expect(stat(join(dir, 'draft.md'))).rejects.toThrow();
  });

  it('replaces an existing destination', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'new.txt'), 'new', 'utf8');
    await writeFile(join(dir, 'old.txt'), 'old', 'utf8');
    const result = await tool('move_file').execute(
      {path: 'new.txt', to: 'old.txt'},
      context(dir),
    );
    expect(result.ok).toBe(true);
    expect(String(result.result)).toContain('Replaced new.txt → old.txt');
    expect(await readFile(join(dir, 'old.txt'), 'utf8')).toBe('new');
  });

  it('refuses to move a folder', async () => {
    const dir = await workDir();
    await mkdir(join(dir, 'notes'));
    const result = await tool('move_file').execute(
      {path: 'notes', to: 'archive'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('folder');
  });

  it('refuses to move onto a folder', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'file.txt'), 'x', 'utf8');
    await mkdir(join(dir, 'notes'));
    const result = await tool('move_file').execute(
      {path: 'file.txt', to: 'notes'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('folder');
  });

  it('refuses a move that leaves the Space', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'file.txt'), 'x', 'utf8');
    const result = await tool('move_file').execute(
      {path: 'file.txt', to: '../outside.txt'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('outside the workspace');
  });

  it('refuses a move onto itself', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'file.txt'), 'x', 'utf8');
    const result = await tool('move_file').execute(
      {path: 'file.txt', to: './file.txt'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('already at that path');
  });

  it('renames a file in the folder it is already in', async () => {
    const dir = await workDir();
    await mkdir(join(dir, 'notes'));
    await writeFile(join(dir, 'notes/draft.md'), 'hello', 'utf8');
    const result = await tool('rename_file').execute(
      {path: 'notes/draft.md', name: 'garden.md'},
      context(dir),
    );
    expect(result.ok).toBe(true);
    expect(String(result.result)).toContain(
      'Renamed notes/draft.md → garden.md',
    );
    expect(await readFile(join(dir, 'notes/garden.md'), 'utf8')).toBe('hello');
    await expect(stat(join(dir, 'notes/draft.md'))).rejects.toThrow();
    // The folder stays where it was: that is the whole difference from move_file.
    expect((await stat(join(dir, 'notes'))).isDirectory()).toBe(true);
  });

  it('refuses a name that is already taken instead of replacing it', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'draft.md'), 'draft', 'utf8');
    await writeFile(join(dir, 'final.md'), 'final', 'utf8');
    const result = await tool('rename_file').execute(
      {path: 'draft.md', name: 'final.md'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('will not replace');
    // Both files survive with their own contents: a refusal writes nothing.
    expect(await readFile(join(dir, 'draft.md'), 'utf8')).toBe('draft');
    expect(await readFile(join(dir, 'final.md'), 'utf8')).toBe('final');
  });

  it('refuses a new name that is a path rather than a name', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'draft.md'), 'x', 'utf8');
    for (const name of ['archive/draft.md', '../draft.md', '..']) {
      const result = await tool('rename_file').execute(
        {path: 'draft.md', name},
        context(dir),
      );
      expect(result.ok).toBe(false);
      expect(String(result.result)).toContain('is a path, not a name');
    }
  });

  it('refuses to rename a folder', async () => {
    const dir = await workDir();
    await mkdir(join(dir, 'notes'));
    const result = await tool('rename_file').execute(
      {path: 'notes', name: 'archive'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('folder');
  });

  it('refuses to rename a file that is not there', async () => {
    const dir = await workDir();
    const result = await tool('rename_file').execute(
      {path: 'missing.md', name: 'other.md'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('no such file');
  });

  it('refuses a rename that leaves the Space', async () => {
    const dir = await workDir();
    const result = await tool('rename_file').execute(
      {path: '../outside.md', name: 'inside.md'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('outside the workspace');
  });

  it('says when a file already has that name', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'draft.md'), 'x', 'utf8');
    const result = await tool('rename_file').execute(
      {path: 'draft.md', name: 'draft.md'},
      context(dir),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('already named that');
  });

  it('lists a folder and marks a directory', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'file.txt'), 'x', 'utf8');
    const result = await tool('list_dir').execute({path: '.'}, context(dir));
    expect(result.ok).toBe(true);
    expect(String(result.result)).toContain('file file.txt');
    expect(String(result.result)).toContain('entry');
  });
});

/*
 * The three tools that reach outside the Space.
 *
 * They share a rule: the port is the switch. A browser with no window, a tree
 * with no accessibility session and a picture maker with no endpoint are all
 * absent rather than offered and refused, because a model that is told it can
 * act will narrate the action it could not take.
 */
describe('the reach tools', () => {
  const grants = ['browser', 'desktop_tree', 'generate_image'];

  const image: ImageGenerationProvider = {
    generate: async () => ({bytes: Uint8Array.from([1]), mime: 'image/png'}),
  };

  it('offers each one only where its port exists', () => {
    const spec = harness('/tmp/space', grants);
    expect(toolsFor(spec, {}).map((entry) => entry.name)).toEqual([]);
    expect(
      toolsFor(spec, {browser: true}).map((entry) => entry.name),
    ).toEqual(['browser']);
    expect(
      toolsFor(spec, {a11y: true}).map((entry) => entry.name),
    ).toEqual(['desktop_tree']);
    expect(
      toolsFor(spec, {image}).map((entry) => entry.name),
    ).toEqual(['generate_image']);
  });

  it('gates every browser and tree action', () => {
    expect(tool('browser').gate).toBe('always');
    expect(tool('desktop_tree').gate).toBe('always');
    // Drawing a new picture asks nothing: it writes a file that did not exist.
    expect(tool('generate_image').gate).toBeUndefined();
  });

  it('lets a Read Only chat act on nothing outside the Space', () => {
    const spec = harness('/tmp/space', grants, 'read-only');
    expect(
      toolsFor(spec, {browser: true, a11y: true, image}).map(
        (entry) => entry.name,
      ),
    ).toEqual([]);
  });
});
