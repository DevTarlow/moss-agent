/**
 * The browser tool, against a port that records instead of navigating.
 *
 * What is asserted is the contract between the model's arguments and the
 * service: which command each action becomes, and what the model is told when an
 * argument is missing. The window itself is Electron's, and is tested by hand.
 */
import {describe, expect, it} from 'vitest';

import {browserTool} from './browser-tool.js';
import type {BrowserCommand, BrowserPort, ToolContext} from './tool-contract.js';

function harness(): {seen: BrowserCommand[]; context: ToolContext} {
  const seen: BrowserCommand[] = [];
  const port: BrowserPort = {
    act: async (command) => {
      seen.push(command);
      return {ok: true, text: 'done'};
    },
  };
  return {
    seen,
    context: {
      workspaceRoot: '/tmp/space',
      signal: new AbortController().signal,
      browser: port,
    },
  };
}

async function run(args: Record<string, unknown>, context?: ToolContext) {
  const {seen, context: made} = harness();
  const result = await browserTool.execute(args, context ?? made);
  return {result, seen};
}

describe('browser', () => {
  it('is offered only when the turn has a browser', () => {
    expect(browserTool.gate).toBe('always');
    expect(browserTool.requiresBrowser).toBe(true);
  });

  it('turns each action into a command', async () => {
    expect((await run({action: 'open', url: 'https://example.com'})).seen).toEqual([
      {kind: 'open', url: 'https://example.com'},
    ]);
    expect((await run({action: 'read'})).seen).toEqual([{kind: 'read'}]);
    expect(
      (await run({action: 'click', target: 'Sign in'})).seen,
    ).toEqual([{kind: 'click', target: 'Sign in', by: 'text'}]);
    expect(
      (await run({action: 'click', target: '#go', by: 'selector'})).seen,
    ).toEqual([{kind: 'click', target: '#go', by: 'selector'}]);
    expect(
      (await run({action: 'type', target: '#q', text: 'hello'})).seen,
    ).toEqual([
      {kind: 'type', target: '#q', text: 'hello', enter: true, by: 'text'},
    ]);
    expect(
      (
        await run({
          action: 'type',
          target: 'Search',
          text: 'moss',
          by: 'selector',
        })
      ).seen,
    ).toEqual([
      {
        kind: 'type',
        target: 'Search',
        text: 'moss',
        enter: true,
        by: 'selector',
      },
    ]);
    expect((await run({action: 'press', key: 'Return'})).seen).toEqual([
      {kind: 'press', key: 'Return'},
    ]);
    expect((await run({action: 'back'})).seen).toEqual([{kind: 'back'}]);
  });

  it('says what an incomplete action needs instead of failing a schema', async () => {
    const noUrl = await run({action: 'open'});
    expect(noUrl.seen).toEqual([]);
    expect(String(noUrl.result.result)).toContain('needs a url');

    const noTarget = await run({action: 'click'});
    expect(String(noTarget.result.result)).toContain('needs a target');

    const noText = await run({action: 'type', target: '#q'});
    expect(String(noText.result.result)).toContain('needs text');
  });

  it('answers a sentence when the turn has no browser', async () => {
    const result = await browserTool.execute(
      {action: 'read'},
      {workspaceRoot: '/tmp/space', signal: new AbortController().signal},
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('no browser');
  });
});
