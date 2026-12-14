import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';

import {readSpaceNotes} from '../prompt/space-notes.js';
import {describeGate} from './gate.js';
import {proposeSkillTool, slugifySkillName} from './skill-capture.js';

describe('propose_skill', () => {
  it('always pauses for approval, previews exact SKILL.md, and writes a discoverable Space skill', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'moss-skill-'));
    try {
      expect(slugifySkillName('Release Checklist!')).toBe('release-checklist');
      expect(
        proposeSkillTool.needsApproval?.(
          {name: 'Release Checklist', description: 'Verify builds', body: '1. Run tests'},
          {workspaceRoot: dir, signal: new AbortController().signal},
        ),
      ).toBe(true);

      const gate = await describeGate(
        proposeSkillTool,
        {
          name: 'Release Checklist',
          description: 'Run tests before tagging a release',
          body: '# Release\n\n1. Run `pnpm test`.',
        },
        dir,
      );
      expect(gate.hint).toContain('.agents/skills/release-checklist/SKILL.md');
      expect(gate.preview?.after).toContain('name: release-checklist');

      const res = await proposeSkillTool.execute(
        {
          name: 'Release Checklist',
          description: 'Run tests before tagging a release',
          body: '# Release\n\n1. Run `pnpm test`.',
        },
        {workspaceRoot: dir, signal: new AbortController().signal},
      );
      expect(res.ok).toBe(true);

      const written = await readFile(
        join(dir, '.agents', 'skills', 'release-checklist', 'SKILL.md'),
        'utf8',
      );
      expect(written).toContain('description: Run tests before tagging a release');

      // Confirmed discoverable by Moss's existing Space skill reader.
      const notes = await readSpaceNotes(dir);
      expect(notes.skills.some((s) => s.name === 'release-checklist')).toBe(true);
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  });
});
