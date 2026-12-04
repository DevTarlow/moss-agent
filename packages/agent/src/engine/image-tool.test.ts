/**
 * `generate_image`, against a provider that draws nothing real.
 *
 * The cases are the ones that lose somebody's file: a second picture with the
 * same prompt, a name that is not a name, and a picture that came back empty.
 * The tool is a core definition now, so the context is the one the engine hands
 * it rather than an ADK tool context.
 */
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import type {ImageGenerationProvider} from '../tools/image-tool.js';
import {imageName} from '../tools/image-tool.js';
import {generateImageTool} from './image-tool.js';
import type {ToolContext} from './tool-contract.js';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);

function context(
  root: string,
  image: ImageGenerationProvider,
): ToolContext {
  return {workspaceRoot: root, signal: new AbortController().signal, image};
}

function draws(bytes: Uint8Array = PNG): ImageGenerationProvider {
  return {generate: async () => ({bytes, mime: 'image/png'})};
}

async function call(
  root: string,
  prompt: string,
  provider: ImageGenerationProvider = draws(),
): Promise<{ok: boolean; text: string}> {
  const result = await generateImageTool.execute(
    {prompt},
    context(root, provider),
  );
  return {ok: result.ok, text: String(result.result)};
}

describe('imageName', () => {
  it('makes a name a person could find', () => {
    expect(imageName('A moss ball at sunset')).toBe('a-moss-ball-at-sunset');
    expect(imageName('  ???  ')).toBe('picture');
    expect(imageName('one two three four five six seven eight')).toBe(
      'one-two-three-four-five-six',
    );
  });
});

describe('generate_image', () => {
  let root = '';

  beforeEach(async () => {
    root = await mkdtemp(join(process.cwd(), '.marimo-image-'));
  });

  afterEach(async () => {
    await rm(root, {recursive: true, force: true, maxRetries: 5});
  });

  it('is offered only where a picture maker exists', () => {
    expect(generateImageTool.requiresImage).toBe(true);
    expect(generateImageTool.requiresWorkspace).toBe(true);
  });

  it('writes the picture into the Space and names the file', async () => {
    const result = await call(root, 'A moss ball');
    expect(result.ok).toBe(true);
    expect(result.text).toContain('images/a-moss-ball.png');
    expect(await readFile(join(root, 'images', 'a-moss-ball.png'))).toEqual(
      Buffer.from(PNG),
    );
  });

  it('never replaces a picture that is already there', async () => {
    await call(root, 'A moss ball');
    const second = await call(root, 'A moss ball');
    expect(second.text).toContain('images/a-moss-ball-2.png');
    // And the first one is untouched.
    expect(await readFile(join(root, 'images', 'a-moss-ball.png'))).toEqual(
      Buffer.from(PNG),
    );
  });

  it('says so when the provider draws nothing', async () => {
    const result = await call(root, 'nothing', draws(new Uint8Array()));
    expect(result.ok).toBe(false);
    expect(result.text).not.toContain('images/');
    expect(
      await readFile(join(root, 'images', 'nothing.png')).catch(() => null),
    ).toBeNull();
  });

  it('reports a provider failure as a sentence', async () => {
    const result = await call(root, 'x', {
      generate: async () => {
        throw new Error('the provider is down');
      },
    });
    expect(result.ok).toBe(false);
    expect(result.text).toContain('could not be drawn');
    expect(result.text).toContain('the provider is down');
  });

  it('leaves a file somebody put there alone', async () => {
    await mkdir(join(root, 'images'), {recursive: true});
    await writeFile(join(root, 'images', 'x.png'), 'not ours');
    const result = await call(root, 'x');
    expect(result.text).toContain('images/x-2.png');
    expect(await readFile(join(root, 'images', 'x.png'), 'utf8')).toBe(
      'not ours',
    );
  });

  it('answers a sentence when the turn has no picture maker', async () => {
    const result = await generateImageTool.execute(
      {prompt: 'x'},
      {workspaceRoot: root, signal: new AbortController().signal},
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('no picture maker');
  });
});
