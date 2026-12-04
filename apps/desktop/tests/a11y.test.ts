/**
 * The accessibility tree, reduced to what a model can use.
 *
 * The fixture is the shape `pyatspi` reports through the script in `a11y.ts`.
 * It is checked here because that script cannot be run without a live
 * accessibility session, and this is the part of it a test can hold.
 */
import {describe, expect, it} from 'vitest';

import {normaliseTree, screenTreeInstallHint} from '../src/main/a11y.js';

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

/**
 * The install sentence, in the words of the person's own distribution.
 *
 * The failure this replaced was one machine's answer: a Fedora or Arch user was
 * told to run `sudo apt install`. AT-SPI is the same bus everywhere; only the
 * package name moves, and `/etc/os-release` is where every Linux distribution
 * says which one applies.
 */
describe('screenTreeInstallHint', () => {
  const debian = 'ID=ubuntu\nID_LIKE=debian\n';
  const fedora = 'ID=fedora\n';
  const arch = 'ID=arch\n';
  const suse = 'ID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"\n';

  it('names apt on a Debian-family machine', () => {
    const hint = screenTreeInstallHint('linux', debian);
    expect(hint).toContain('sudo apt install python3-pyatspi');
    expect(hint).toContain('accessibility');
  });

  it('names dnf, pacman and zypper for their families', () => {
    expect(screenTreeInstallHint('linux', fedora)).toContain(
      'sudo dnf install python3-pyatspi',
    );
    expect(screenTreeInstallHint('linux', arch)).toContain(
      'sudo pacman -S python-pyatspi',
    );
    expect(screenTreeInstallHint('linux', suse)).toContain(
      'sudo zypper install python3-pyatspi',
    );
  });

  it('does not guess apt when the file says nothing', () => {
    const hint = screenTreeInstallHint('linux', '');
    expect(hint).not.toContain('sudo apt');
    expect(hint).toContain('python3-pyatspi');
  });

  it('tells a non-Linux machine the truth rather than a Linux package', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const hint = screenTreeInstallHint(platform, '');
      expect(hint).not.toContain('apt');
      expect(hint).toContain('Linux');
      expect(hint).toContain('screen tools');
    }
  });
});
