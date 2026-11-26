/**
 * The runner's side of a hosted provider's key.
 *
 * The runner is the same binary started as plain Node, so it has no `app`
 * object and therefore no `safeStorage`. A key the person let it read comes back
 * present; an encrypted one comes back `unreadable` with the store's sentence.
 * That is the difference between a scheduled job that works while the window is
 * closed and one that fails at nine in the morning with a `401` nobody can
 * explain.
 */
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  FileSecretStore,
  modelSecretFile,
  resolveAppPaths,
} from '@marimo/runtime';
import type {AppPaths, SecretCipher} from '@marimo/runtime';

import {modelKeyReader} from '../src/runner/run-due.js';

describe('modelKeyReader', () => {
  let dir: string;
  let paths: AppPaths;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-model-key-'));
    paths = resolveAppPaths(dir);
  });

  afterEach(async () => {
    await rm(dir, {recursive: true, force: true, maxRetries: 5});
  });

  it('reports no key before one is stored', async () => {
    expect(await modelKeyReader(paths)('openai')).toEqual({state: 'absent'});
  });

  it('reads a key the person let the runner read', async () => {
    await new FileSecretStore(
      modelSecretFile(paths, 'openai'),
      'OpenAI API key',
    ).set('sk-runner', {allowPlaintext: true});

    expect(await modelKeyReader(paths)('openai')).toEqual({
      state: 'present',
      value: 'sk-runner',
    });
  });

  it('cannot read a key the app encrypted', async () => {
    const cipher: SecretCipher = {
      available: () => true,
      encrypt: (value) => Buffer.from(value, 'utf8'),
      decrypt: (payload) => payload.toString('utf8'),
    };
    await new FileSecretStore(
      modelSecretFile(paths, 'openai'),
      'OpenAI API key',
      cipher,
    ).set('sk-encrypted');

    const read = await modelKeyReader(paths)('openai');
    expect(read.state).toBe('unreadable');
    if (read.state === 'unreadable') {
      expect(read.reason).toContain('OpenAI API key');
      expect(read.reason).toContain('cannot decrypt');
    }
  });
});
