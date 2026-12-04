/**
 * `generate_image`, against a provider that draws nothing real.
 *
 * The cases are the ones that lose somebody's file: a second picture with the
 * same prompt, a name that is not a name, and a picture that came back empty.
 */
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import type {BaseTool, Context} from '@google/adk';

import {createGenerateImageTool, imageName} from './image-tool.js';

/** Tool invocation, the way the engine does it. */
async function run(
  tool: BaseTool,
  args: Record<string, unknown>,
): Promise<string> {
  const result = await tool.runAsync({
    args,
    toolContext: undefined as unknown as Context,
  });
  return typeof result === 'string' ? result : JSON.stringify(result);
}

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);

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

  function tool(bytes: Uint8Array = PNG) {
    return createGenerateImageTool({
      workspaceRoot: root,
      provider: {generate: async () => ({bytes, mime: 'image/png'})},
    });
  }

  async function call(prompt: string, bytes: Uint8Array = PNG): Promise<string> {
    return await run(tool(bytes), {prompt});
  }

  it('writes the picture into the Space and names the file', async () => {
    const result = await call('A moss ball');
    expect(result).toContain('images/a-moss-ball.png');
    expect(await readFile(join(root, 'images', 'a-moss-ball.png'))).toEqual(
      Buffer.from(PNG),
    );
  });

  it('never replaces a picture that is already there', async () => {
    await call('A moss ball');
    const second = await call('A moss ball');
    expect(second).toContain('images/a-moss-ball-2.png');
    // And the first one is untouched.
    expect(await readFile(join(root, 'images', 'a-moss-ball.png'))).toEqual(
      Buffer.from(PNG),
    );
  });

  it('says so when the provider draws nothing', async () => {
    const result = await call('nothing', new Uint8Array());
    expect(result).not.toContain('images/');
    expect(
      await readFile(join(root, 'images', 'nothing.png')).catch(() => null),
    ).toBeNull();
  });

  it('reports a provider failure as a sentence', async () => {
    const failing = createGenerateImageTool({
      workspaceRoot: root,
      provider: {
        generate: async () => {
          throw new Error('the provider is down');
        },
      },
    });
    const result = await run(failing, {prompt: 'x'});
    expect(result).toContain('could not be drawn');
    expect(result).toContain('the provider is down');
  });

  it('leaves a file somebody put there alone', async () => {
    await mkdir(join(root, 'images'), {recursive: true});
    await writeFile(join(root, 'images', 'x.png'), 'not ours');
    const result = await call('x');
    expect(result).toContain('images/x-2.png');
    expect(await readFile(join(root, 'images', 'x.png'), 'utf8')).toBe('not ours');
  });
});
