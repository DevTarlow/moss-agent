/**
 * The accessibility tree, reduced to what a model can use.
 *
 * The fixture is the shape `pyatspi` reports through the script in `a11y.ts`.
 * It is checked here because that script cannot be run without a live
 * accessibility session, and this is the part of it a test can hold.
 */
import {describe, expect, it} from 'vitest';

import {normaliseTree} from '../src/main/a11y.js';

const fixture = {
  truncated: true,
  nodes: [
    {
      role: 'frame',
      name: 'Files',
      path: '/root/files',
      children: [
        {role: 'push button', name: 'Open', path: '/root/files/open', children: []},
        // A layout box: no role, no name, nothing under it.
        {role: '', name: '', path: '/root/files/box', children: []},
        {
          role: 'panel',
          name: '',
          path: '/root/files/panel',
          children: [{role: 'label', name: 'Recent', path: '', children: []}],
        },
      ],
    },
  ],
};

describe('normaliseTree', () => {
  it('keeps roles, names and paths, and the truncation flag', () => {
    const {apps, truncated} = normaliseTree(fixture);
    expect(truncated).toBe(true);
    expect(apps[0]?.role).toBe('frame');
    expect(apps[0]?.children[0]).toEqual({
      role: 'push button',
      name: 'Open',
      path: '/root/files/open',
      children: [],
    });
  });

  it('drops a node that says nothing and contains nothing', () => {
    const {apps} = normaliseTree(fixture);
    expect(apps[0]?.children.map((child) => child.role)).toEqual([
      'push button',
      'panel',
    ]);
  });

  it('keeps a nameless container that has something under it', () => {
    const {apps} = normaliseTree(fixture);
    const panel = apps[0]?.children[1];
    expect(panel?.children[0]?.name).toBe('Recent');
  });

  it('survives whatever another process sends', () => {
    expect(normaliseTree(null).apps).toEqual([]);
    expect(normaliseTree({nodes: 'nope'}).apps).toEqual([]);
    expect(normaliseTree({nodes: [42, {role: 1}]}).apps).toEqual([]);
  });

  it('caps the depth it will descend', () => {
    let deep: Record<string, unknown> = {role: 'label', name: 'x', children: []};
    for (let i = 0; i < 20; i += 1) {
      deep = {role: 'panel', name: '', path: '', children: [deep]};
    }
    const {apps} = normaliseTree({nodes: [deep]});
    let depth = 0;
    let cursor = apps[0];
    while (cursor !== undefined && cursor.children.length > 0) {
      cursor = cursor.children[0];
      depth += 1;
    }
    expect(depth).toBeLessThanOrEqual(6);
  });
});
