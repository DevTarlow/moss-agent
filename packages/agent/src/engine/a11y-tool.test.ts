/**
 * `desktop_tree` against a tree made by hand.
 *
 * The formatting is the part that reaches the model, so it is what these tests
 * are about: an outline it can read, a cut it can see, and an action it cannot
 * invent. The reading itself is `pyatspi`'s and is proved separately.
 */
import {describe, expect, it} from 'vitest';

import {desktopTreeTool, formatTree} from './a11y-tool.js';
import type {A11yNode, A11yPort, ToolContext} from './tool-contract.js';

const node = (
  role: string,
  name: string,
  path = '',
  children: A11yNode[] = [],
): A11yNode => ({role, name, path, children});

describe('formatTree', () => {
  it('prints a readable outline, names in quotes', () => {
    const tree = formatTree(
      [
        node('frame', 'Files', '/root/files', [
          node('push button', 'Open'),
          node('text', ''),
        ]),
      ],
      false,
    );
    expect(tree).toBe(
      ['frame “Files” /root/files', '  push button “Open”', '  text'].join('\n'),
    );
  });

  it('says when the list is not the whole tree', () => {
    expect(formatTree([node('frame', 'X')], true)).toContain('cut short');
  });

  it('says so when there is nothing readable', () => {
    expect(formatTree([], false)).toContain('Nothing readable');
  });

  it('cuts a very long name and shows the cut', () => {
    const tree = formatTree([node('label', 'x'.repeat(200))], false);
    expect(tree).toContain('…');
  });
});

describe('desktop_tree', () => {
  const harness = (port: A11yPort): ToolContext => ({
    workspaceRoot: '/tmp/space',
    signal: new AbortController().signal,
    a11y: port,
  });

  it('is a card on every action', () => {
    expect(desktopTreeTool.gate).toBe('always');
    expect(desktopTreeTool.requiresA11y).toBe(true);
  });

  it('reads the tree through the port', async () => {
    const result = await desktopTreeTool.execute(
      {action: 'read'},
      harness({
        read: async () => ({
          ok: true,
          apps: [node('frame', 'Files')],
          truncated: false,
        }),
        click: async () => ({ok: true, text: ''}),
      }),
    );
    expect(result.ok).toBe(true);
    expect(String(result.result)).toContain('frame “Files”');
  });

  it('passes a click by name or by path', async () => {
    const seen: Array<{path?: string; name?: string}> = [];
    const port: A11yPort = {
      read: async () => ({ok: false, text: 'unused'}),
      click: async (target) => {
        seen.push(target);
        return {ok: true, text: 'Clicked.'};
      },
    };
    await desktopTreeTool.execute(
      {action: 'click', name: 'Save'},
      harness(port),
    );
    await desktopTreeTool.execute(
      {action: 'click', path: '/root/save'},
      harness(port),
    );
    expect(seen).toEqual([{name: 'Save'}, {path: '/root/save'}]);
  });

  it('refuses a click with nothing to click', async () => {
    const result = await desktopTreeTool.execute(
      {action: 'click'},
      harness({
        read: async () => ({ok: false, text: 'unused'}),
        click: async () => ({ok: true, text: ''}),
      }),
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('needs a name or a path');
  });

  it('answers a sentence on a machine with no tree', async () => {
    const result = await desktopTreeTool.execute(
      {action: 'read'},
      {workspaceRoot: '/tmp/space', signal: new AbortController().signal},
    );
    expect(result.ok).toBe(false);
    expect(String(result.result)).toContain('no accessibility tree');
  });

  it('carries a read failure through unchanged', async () => {
    const result = await desktopTreeTool.execute(
      {action: 'read'},
      harness({
        read: async () => ({ok: false, text: 'Install python3-pyatspi.'}),
        click: async () => ({ok: true, text: ''}),
      }),
    );
    expect(String(result.result)).toBe('Install python3-pyatspi.');
  });
});
