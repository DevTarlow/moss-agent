import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  DEFAULT_SETTINGS,
  SETTINGS_VERSION,
  SettingsError,
  SettingsStore,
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
  it('is version 2', () => {
    expect(SETTINGS_VERSION).toBe(2);
    expect(DEFAULT_SETTINGS.version).toBe(2);
  });

  it('reads a version 1 file as this shape, without losing its address', async () => {
    /*
     * The migration is the read: version 1 had neither block, so reading it as "unset"
     * drops nothing and guesses nothing. A step that renamed a field could not work
     * this way, which is why the comment in settings.ts says so.
     */
    await write({
      version: 1,
      modelUrl: 'http://127.0.0.1:9999/v1',
      spaceRoot: '/tmp/a-space',
    });
    const loaded = await new SettingsStore(root).load();
    expect(loaded.version).toBe(2);
    expect(loaded.modelUrl).toBe('http://127.0.0.1:9999/v1');
    expect(loaded.spaceRoot).toBe('/tmp/a-space');
    expect(loaded.samplingMode).toBeUndefined();
    expect(loaded.budgets).toBeUndefined();
  });

  it('writes version 2 on the next save, so the file has migrated', async () => {
    await write({version: 1, modelUrl: 'http://127.0.0.1:8080/v1'});
    const store = new SettingsStore(root);
    await store.save({samplingMode: 'creative'});
    const onDisk = JSON.parse(
      await readFile(join(root, 'settings.json'), 'utf8'),
    ) as {version: number; samplingMode?: string};
    expect(onDisk.version).toBe(2);
    expect(onDisk.samplingMode).toBe('creative');
  });

  it('refuses a file a newer build wrote rather than overwriting it', async () => {
    await write({
      version: SETTINGS_VERSION + 1,
      modelUrl: 'http://127.0.0.1:8080/v1',
    });
    const store = new SettingsStore(root);
    // The read is lenient so the window opens; the write is the refusal.
    await expect(store.load()).resolves.toMatchObject({version: 2});
    await expect(
      store.save({modelUrl: 'http://127.0.0.1:8080/v1'}),
    ).rejects.toThrow(SettingsError);
    const onDisk = JSON.parse(
      await readFile(join(root, 'settings.json'), 'utf8'),
    ) as {version: number};
    expect(onDisk.version).toBe(SETTINGS_VERSION + 1);
  });

  it('clears the sampling mode when given an empty string', async () => {
    const store = new SettingsStore(root);
    await store.save({samplingMode: 'direct'});
    await expect(store.load()).resolves.toMatchObject({samplingMode: 'direct'});
    const cleared = await store.save({samplingMode: ''});
    expect(cleared.samplingMode).toBeUndefined();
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
      version: 2,
      modelUrl: 'http://127.0.0.1:8080/v1',
      budgets: {maxSteps: 'lots'},
    });
    const loaded = await new SettingsStore(root).load();
    expect(loaded.budgets).toBeUndefined();
  });

  it('falls back to the defaults when the file will not parse', async () => {
    await writeFile(join(root, 'settings.json'), '{ not json', 'utf8');
    await expect(new SettingsStore(root).load()).resolves.toMatchObject({
      version: 2,
      modelUrl: DEFAULT_SETTINGS.modelUrl,
    });
  });
});
