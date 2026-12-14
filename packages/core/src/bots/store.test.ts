import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {DEFAULT_BOT_ID} from './presets.js';
import {BotStore, BotStoreError} from './store.js';

const temps: string[] = [];

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir !== undefined) {
      await rm(dir, {recursive: true, force: true});
    }
  }
});

describe('BotStore', () => {
  it('seeds the built-in Moss bot and refuses to delete it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'moss-bots-'));
    temps.push(root);
    const store = new BotStore(root);

    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: DEFAULT_BOT_ID,
      name: 'Moss',
      isMain: true,
      permissionPreset: 'ask-writes',
    });

    await expect(store.remove(DEFAULT_BOT_ID)).rejects.toThrow(BotStoreError);
  });

  it('creates, updates, stores private memory for, and removes specialist bots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'moss-bots-'));
    temps.push(root);
    const store = new BotStore(root);

    const reviewer = await store.create({
      name: 'Scout',
      role: 'Code Review',
      instructions: 'Review code carefully.',
      permissionPreset: 'read-only',
    });
    expect(reviewer.id).toBe('scout');
    expect(reviewer.permissionPreset).toBe('read-only');

    const mem = store.memoryStoreFor(reviewer.id);
    await mem.add('Notes', 'Always check symlink confinement.');
    expect(await mem.read()).toContain('symlink confinement');

    const updated = await store.update(reviewer.id, {
      role: 'Security Review',
      endpointId: 'fast-helper',
    });
    expect(updated.role).toBe('Security Review');
    expect(updated.endpointId).toBe('fast-helper');

    await store.remove(reviewer.id);
    expect(await store.get(reviewer.id)).toBeUndefined();
    expect(await mem.read()).toBe('');
  });
});
