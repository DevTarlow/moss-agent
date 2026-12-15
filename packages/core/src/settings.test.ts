import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  CHAT_MIN_PX,
  DEFAULT_SETTINGS,
  PANE_BOUNDS,
  SETTINGS_VERSION,
  SettingsError,
  SettingsStore,
  endpointIn,
  paneWidth,
  spaceIdFor,
  workspaceIn,
} from './settings.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.moss-settings-'));
});

afterEach(async () => {
  await rm(root, {recursive: true, force: true});
});

const write = async (document: unknown): Promise<void> => {
  await writeFile(
    join(root, 'settings.json'),
    JSON.stringify(document, null, 2),
    'utf8',
  );
};

describe('the settings document', () => {
  it('is version 4', () => {
    expect(SETTINGS_VERSION).toBe(4);
    expect(DEFAULT_SETTINGS.version).toBe(4);
    expect(DEFAULT_SETTINGS.spaces).toEqual([]);
  });

  it('reads a version 1 file as this shape, without losing its folder', async () => {
    /*
     * The space step is the first one that *moved* a field rather than adding one:
     * version 1 and 2 named a single `spaceRoot`, and this build names a list. The
     * carry is what stops an install that upgrades from being told it never chose
     * a folder.
     */
    await write({
      version: 1,
      modelUrl: 'http://127.0.0.1:9999/v1',
      spaceRoot: '/tmp/a-space',
    });
    const loaded = await new SettingsStore(root).load();
    expect(loaded.version).toBe(4);
    expect(loaded.modelUrl).toBe('http://127.0.0.1:9999/v1');
    expect(loaded.spaces).toEqual([
      {id: spaceIdFor('/tmp/a-space'), name: 'a-space', path: '/tmp/a-space'},
    ]);
    expect(loaded.samplingMode).toBeUndefined();
    expect(loaded.budgets).toBeUndefined();
  });

  it('keeps a version 2 space as the first of the list', async () => {
    await write({
      version: 2,
      modelUrl: 'http://127.0.0.1:8080/v1',
      spaceRoot: '/home/somebody/projects/moss',
    });
    const loaded = await new SettingsStore(root).load();
    expect(loaded.spaces.map((space) => space.path)).toEqual([
      '/home/somebody/projects/moss',
    ]);
    expect(loaded.spaces[0]?.name).toBe('moss');
  });

  it('writes the current version on the next save, so the file has migrated', async () => {
    await write({version: 1, modelUrl: 'http://127.0.0.1:8080/v1'});
    const store = new SettingsStore(root);
    await store.save({samplingMode: 'creative'});
    const onDisk = JSON.parse(
      await readFile(join(root, 'settings.json'), 'utf8'),
    ) as {version: number; samplingMode?: string; spaces?: unknown};
    expect(onDisk.version).toBe(4);
    expect(onDisk.samplingMode).toBe('creative');
    expect(onDisk.spaces).toEqual([]);
  });

  it('keeps plugin approval fingerprints keyed by path', async () => {
    await write({
      version: 4,
      modelUrl: 'http://127.0.0.1:8080/v1',
      plugins: {
        '/tmp/space-one/notes/index.mjs': {
          enabled: true,
          approved: true,
          fingerprint: 'abc123',
          config: {topic: 'one'},
        },
        '/tmp/space-two/notes/index.mjs': {
          enabled: false,
          approved: false,
          fingerprint: 'def456',
        },
      },
    });
    const loaded = await new SettingsStore(root).load();
    expect(loaded.plugins?.['/tmp/space-one/notes/index.mjs']).toEqual({
      enabled: true,
      approved: true,
      fingerprint: 'abc123',
      config: {topic: 'one'},
    });
    expect(loaded.plugins?.['/tmp/space-two/notes/index.mjs']).toEqual({
      enabled: false,
      approved: false,
      fingerprint: 'def456',
    });
  });

  it('refuses a file a newer build wrote rather than overwriting it', async () => {
    await write({
      version: SETTINGS_VERSION + 1,
      modelUrl: 'http://127.0.0.1:8080/v1',
    });
    const store = new SettingsStore(root);
    // The read is lenient so the window opens; the write is the refusal.
    await expect(store.load()).resolves.toMatchObject({version: 4});
    await expect(
      store.save({modelUrl: 'http://127.0.0.1:8080/v1'}),
    ).rejects.toThrow(SettingsError);
    const onDisk = JSON.parse(
      await readFile(join(root, 'settings.json'), 'utf8'),
    ) as {version: number};
    expect(onDisk.version).toBe(SETTINGS_VERSION + 1);
  });

  it('gives a folder an id that does not change when the file is read twice', async () => {
    /*
     * The id is recorded in conversations, so it has to be a function of the folder
     * rather than a value generated when the document happens to be read — a
     * regenerated id would tie a conversation to a space that no longer exists.
     */
    await write({version: 3, modelUrl: 'http://127.0.0.1:8080/v1', spaces: [
      {name: 'one', path: '/tmp/one'},
    ]});
    const first = await new SettingsStore(root).load();
    const second = await new SettingsStore(root).load();
    expect(first.spaces[0]?.id).toBe(second.spaces[0]?.id);
    expect(first.spaces[0]?.id).toBe(spaceIdFor('/tmp/one'));
  });

  it('drops a duplicate folder and a space with no path', async () => {
    await write({
      version: 3,
      modelUrl: 'http://127.0.0.1:8080/v1',
      spaces: [
        {path: '/tmp/one'},
        {path: '/tmp/one'},
        {name: 'no path'},
        {path: '   '},
        {path: '/tmp/two'},
      ],
    });
    const loaded = await new SettingsStore(root).load();
    expect(loaded.spaces.map((space) => space.path)).toEqual([
      '/tmp/one',
      '/tmp/two',
    ]);
  });

  it('names two folders that share a name differently', async () => {
    await write({
      version: 3,
      modelUrl: 'http://127.0.0.1:8080/v1',
      spaces: [{path: '/work/api/src'}, {path: '/work/web/src'}],
    });
    const loaded = await new SettingsStore(root).load();
    expect(loaded.spaces.map((space) => space.name)).toEqual([
      'src',
      'web/src',
    ]);
  });

  it('forgets a selection that names no space in the list', async () => {
    await write({
      version: 3,
      modelUrl: 'http://127.0.0.1:8080/v1',
      spaces: [{path: '/tmp/one'}],
      activeSpaceId: 'gone',
    });
    const loaded = await new SettingsStore(root).load();
    expect(loaded.activeSpaceId).toBeUndefined();
  });

  it('adds a folder and selects it, and adding it twice is one row', async () => {
    const store = new SettingsStore(root);
    const added = await store.addSpace('/tmp/project');
    expect(added.spaces.map((space) => space.path)).toEqual(['/tmp/project']);
    expect(added.activeSpaceId).toBe(spaceIdFor('/tmp/project'));

    const again = await store.addSpace('/tmp/project');
    expect(again.spaces).toHaveLength(1);

    const second = await store.addSpace('/tmp/other');
    expect(second.spaces).toHaveLength(2);
    expect(second.activeSpaceId).toBe(spaceIdFor('/tmp/other'));
  });

  it('forgets a folder without touching the disk, and moves the selection', async () => {
    const store = new SettingsStore(root);
    await store.addSpace('/tmp/one');
    const two = await store.addSpace('/tmp/two');
    const left = await store.removeSpace(two.activeSpaceId ?? '');

    expect(left.spaces.map((space) => space.path)).toEqual(['/tmp/one']);
    // The selection named the space that went, so nothing is selected and the
    // first folder answers instead of the composer having none.
    expect(left.activeSpaceId).toBeUndefined();
    const onDisk = JSON.parse(
      await readFile(join(root, 'settings.json'), 'utf8'),
    ) as {spaces: unknown[]};
    expect(onDisk.spaces).toHaveLength(1);
  });

  /*
   * The three answers this build used to give, in one place.
   *
   * A conversation records the folder it began in. When that folder is no longer in
   * the list, the honest answer is "none": no file tools, and a pane that says why.
   * Falling back to the selected space was a silent relocation — the turn edited
   * whichever project happened to be open, while the rail filed the conversation
   * under "No folder" and the file pane showed the first space.
   */
  it('answers a conversation whose space is gone with no folder at all', () => {
    const kept = {id: spaceIdFor('/tmp/one'), name: 'one', path: '/tmp/one'};
    const document = {spaces: [kept], activeSpaceId: kept.id};
    expect(workspaceIn(document, spaceIdFor('/tmp/gone'))).toBeUndefined();
    expect(workspaceIn(document, kept.id)).toBe('/tmp/one');
  });

  it('gives a conversation that names no space the selected one', () => {
    const one = {id: spaceIdFor('/tmp/one'), name: 'one', path: '/tmp/one'};
    const two = {id: spaceIdFor('/tmp/two'), name: 'two', path: '/tmp/two'};
    // Written before spaces existed, which is a fact about the log and not a
    // reason to leave the turn with no tools.
    expect(workspaceIn({spaces: [one, two], activeSpaceId: two.id}, undefined)).toBe(
      '/tmp/two',
    );
    // And with no selection the first one answers, so the composer always has a folder.
    expect(workspaceIn({spaces: [one, two]}, undefined)).toBe('/tmp/one');
    expect(workspaceIn({spaces: []}, undefined)).toBeUndefined();
  });

  /*
   * A folder's name is its label and nothing else.
   *
   * The id is derived from the path, so a rename cannot make a conversation's record of
   * where it works disagree with the folder — which is why this is a name and not a
   * move, and why the path is asserted beside it.
   */
  it('renames a folder without touching its path or its id', async () => {
    const store = new SettingsStore(root);
    const added = await store.addSpace('/tmp/one');
    const id = added.spaces[0]?.id ?? '';
    const renamed = await store.renameSpace(id, 'garden');
    expect(renamed.spaces[0]).toMatchObject({
      id,
      name: 'garden',
      path: '/tmp/one',
    });
    // An empty name is not a rename, and a space that is not there is not an error.
    expect((await store.renameSpace(id, '   ')).spaces[0]?.name).toBe('garden');
    expect((await store.renameSpace('nope', 'x')).spaces).toHaveLength(1);
  });

  /*
   * The order of the array is the order of the rail, in the file as well as in memory —
   * there is no order field and no second copy to fall out of step with the list.
   */
  it('reorders the list, and the new order is what the file holds', async () => {
    const store = new SettingsStore(root);
    await store.addSpace('/tmp/one');
    await store.addSpace('/tmp/two');
    const three = await store.addSpace('/tmp/three');
    const first = three.spaces[0]?.id ?? '';

    const moved = await store.moveSpace(first, 2);
    expect(moved.spaces.map((space) => space.path)).toEqual([
      '/tmp/two',
      '/tmp/three',
      '/tmp/one',
    ]);
    const onDisk = JSON.parse(
      await readFile(join(root, 'settings.json'), 'utf8'),
    ) as {spaces: Array<{path: string}>};
    expect(onDisk.spaces.map((space) => space.path)).toEqual([
      '/tmp/two',
      '/tmp/three',
      '/tmp/one',
    ]);

    // A position past the end is the end, not a discarded move.
    const far = await store.moveSpace(first, 99);
    expect(far.spaces.map((space) => space.path)).toEqual([
      '/tmp/two',
      '/tmp/three',
      '/tmp/one',
    ]);
    const back = await store.moveSpace(first, 0);
    expect(back.spaces[0]?.path).toBe('/tmp/one');
  });

  it('clears the sampling mode when given an empty string', async () => {
    const store = new SettingsStore(root);
    await store.save({samplingMode: 'direct'});
    await expect(store.load()).resolves.toMatchObject({samplingMode: 'direct'});
    const cleared = await store.save({samplingMode: ''});
    expect(cleared.samplingMode).toBeUndefined();
  });

  /*
   * The theme is a word, and a word with no meaning is not written. A file that said
   * `theme: "purple"` would read back as no theme at all and light the window by the
   * desktop's setting while the screen that chose it showed nothing chosen.
   */
  it('stores the theme, and a word it does not know leaves the choice alone', async () => {
    await write({version: 4, modelUrl: 'http://127.0.0.1:8080/v1', spaces: []});
    const store = new SettingsStore(root);
    expect((await store.load()).theme).toBeUndefined();
    expect((await store.save({theme: 'light'})).theme).toBe('light');
    const onDisk = JSON.parse(await readFile(join(root, 'settings.json'), 'utf8'));
    expect(onDisk.theme).toBe('light');

    const unchanged = await store.save({theme: 'purple' as 'dark'});
    expect(unchanged.theme).toBe('light');
    expect(await new SettingsStore(root).load()).toMatchObject({theme: 'light'});
  });

  /*
   * The frame of the window, which is the theme's kind of fact rather than a
   * conversation's: it is remembered, it is absent in a file that predates it, and it is
   * clamped where it is read so a hand-edited number cannot take the chat pane away.
   */
  it('stores the two pane widths and whether the panes are open', async () => {
    await write({version: 4, modelUrl: 'http://127.0.0.1:8080/v1', spaces: []});
    const store = new SettingsStore(root);
    expect((await store.load()).panes).toBeUndefined();

    const saved = await store.save({
      panes: {railWidth: 340, inspectorWidth: 420, railCollapsed: true},
    });
    expect(saved.panes).toEqual({
      railWidth: 340,
      inspectorWidth: 420,
      railCollapsed: true,
    });
    const onDisk = JSON.parse(await readFile(join(root, 'settings.json'), 'utf8'));
    expect(onDisk.panes.railWidth).toBe(340);
    expect(await new SettingsStore(root).load()).toMatchObject({
      panes: {railWidth: 340, inspectorWidth: 420, railCollapsed: true},
    });
  });

  it('replaces the block whole, so a reset width is a width that is gone', async () => {
    const store = new SettingsStore(root);
    await store.save({panes: {railWidth: 340, inspectorWidth: 420}});
    const reset = await store.save({panes: {inspectorWidth: 420}});
    expect(reset.panes).toEqual({inspectorWidth: 420});
  });

  it('ignores a pane block that says nothing a window can be drawn from', async () => {
    await write({
      version: 4,
      modelUrl: 'http://127.0.0.1:8080/v1',
      spaces: [],
      panes: {railWidth: -20, inspectorWidth: 'wide', railCollapsed: 'yes'},
    });
    expect((await new SettingsStore(root).load()).panes).toBeUndefined();
  });

  it('holds a dragged width to its bounds, and the chat to its own room', () => {
    expect(paneWidth('rail', 5000, 900)).toBe(PANE_BOUNDS.rail.max);
    expect(paneWidth('rail', 20, 900)).toBe(PANE_BOUNDS.rail.min);
    // A window with no room left floors the pane rather than producing a negative width.
    expect(paneWidth('inspector', 400, -50)).toBe(PANE_BOUNDS.inspector.min);
    // The room in the window outranks the pane's own maximum.
    expect(paneWidth('inspector', 520, 300)).toBe(300);
    expect(CHAT_MIN_PX).toBeGreaterThan(0);
  });

  it('merges budgets rather than replacing the block', async () => {
    const store = new SettingsStore(root);
    await store.save({budgets: {maxSteps: 6}});
    const merged = await store.save({budgets: {timeoutMs: 60_000}});
    expect(merged.budgets).toEqual({maxSteps: 6, timeoutMs: 60_000});
  });

  it('refuses a budget outside its bounds instead of clamping it', async () => {
    /*
     * Clamping would leave the field showing 5,000 while the file holds 40, and the
     * person would have no way to know which one the app obeys.
     */
    const store = new SettingsStore(root);
    await expect(store.save({budgets: {maxSteps: 5000}})).rejects.toThrow(
      /between 1 and 40/,
    );
    await expect(store.save({budgets: {timeoutMs: 1000}})).rejects.toThrow(
      /between 30000 and 1800000/,
    );
    const stored = await store.load();
    expect(stored.budgets).toBeUndefined();
  });

  it('ignores numbers a hand-edited file cannot mean', async () => {
    await write({
      version: 3,
      modelUrl: 'http://127.0.0.1:8080/v1',
      budgets: {maxSteps: 'lots'},
    });
    const loaded = await new SettingsStore(root).load();
    expect(loaded.budgets).toBeUndefined();
  });

  it('falls back to the defaults when the file will not parse', async () => {
    await writeFile(join(root, 'settings.json'), '{ not json', 'utf8');
    await expect(new SettingsStore(root).load()).resolves.toMatchObject({
      version: 4,
      modelUrl: DEFAULT_SETTINGS.modelUrl,
    });
  });

  it('adds, switches, resolves, and removes named model endpoints while syncing modelUrl', async () => {
    const store = new SettingsStore(root);
    const added = await store.upsertEndpoint({
      name: 'Fast Helper',
      url: 'http://127.0.0.1:8081/v1',
      model: 'qwen-4b',
      authRef: 'env:LOCAL_KEY',
      maxConcurrent: 2,
    });
    expect(added.endpoints).toHaveLength(2);
    expect(endpointIn(added, 'fast-helper')).toMatchObject({
      url: 'http://127.0.0.1:8081/v1',
      model: 'qwen-4b',
      maxConcurrent: 2,
    });

    const switched = await store.setDefaultEndpoint('fast-helper');
    expect(switched.defaultEndpointId).toBe('fast-helper');
    expect(switched.modelUrl).toBe('http://127.0.0.1:8081/v1');

    const removed = await store.removeEndpoint('fast-helper');
    expect(removed.endpoints).toHaveLength(1);
    expect(removed.defaultEndpointId).toBe('default');
  });
});
