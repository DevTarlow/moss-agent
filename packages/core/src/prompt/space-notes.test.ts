import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {MAX_NOTES_CHARS, MAX_SKILLS, readSpaceNotes} from './space-notes.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.moss-space-'));
});

afterEach(async () => {
  await rm(root, {recursive: true, force: true});
});

const skill = async (name: string, body: string): Promise<void> => {
  await mkdir(join(root, '.agents', 'skills', name), {recursive: true});
  await writeFile(join(root, '.agents', 'skills', name, 'SKILL.md'), body, 'utf8');
};

describe('a space’s own notes', () => {
  it('reads nothing from a folder that has nothing', async () => {
    // A folder with no AGENTS.md and no skills is the ordinary case, not a problem.
    await expect(readSpaceNotes(root)).resolves.toEqual({skills: []});
  });

  it('carries AGENTS.md as it stands', async () => {
    await writeFile(join(root, 'AGENTS.md'), 'Use tabs.\n\nRun the tests.\n', 'utf8');
    const notes = await readSpaceNotes(root);
    expect(notes.notes).toBe('Use tabs.\n\nRun the tests.');
  });

  it('cuts a long AGENTS.md and says where to read the rest', async () => {
    /*
     * This repository's own AGENTS.md is 29 KB. Carrying it whole into every request
     * would spend a third of a 32K window on notes about a folder, and a cap that
     * shortened it silently would leave the model following half a policy it believes
     * is whole.
     */
    await writeFile(join(root, 'AGENTS.md'), 'x'.repeat(MAX_NOTES_CHARS + 500), 'utf8');
    const notes = await readSpaceNotes(root);
    expect(notes.notes?.length).toBeLessThan(MAX_NOTES_CHARS + 200);
    expect(notes.notes).toContain('Read the whole file with read_file');
  });

  it('lists a skill by its frontmatter description', async () => {
    await skill(
      'docs',
      ['---', 'name: docs', 'description: How this project writes its docs.', '---', '', '# Docs', ''].join(
        '\n',
      ),
    );
    const {skills} = await readSpaceNotes(root);
    expect(skills).toEqual([
      {
        name: 'docs',
        description: 'How this project writes its docs.',
        path: '.agents/skills/docs/SKILL.md',
      },
    ]);
  });

  it('falls back to the heading, then to the first line', async () => {
    await skill('release', '# Cutting a release\n\nBump the version.\n');
    await skill('tests', 'Run vitest before anything else.\n');
    const {skills} = await readSpaceNotes(root);
    expect(skills.map((entry) => [entry.name, entry.description])).toEqual([
      ['release', 'Cutting a release'],
      ['tests', 'Run vitest before anything else.'],
    ]);
  });

  it('skips a folder with no SKILL.md rather than offering a file that is not there', async () => {
    await mkdir(join(root, '.agents', 'skills', 'empty'), {recursive: true});
    await skill('real', '# Do the thing\n');
    const {skills} = await readSpaceNotes(root);
    expect(skills.map((entry) => entry.name)).toEqual(['real']);
  });

  it('lists a capped number of skills and says how many it left out', async () => {
    for (let index = 0; index < MAX_SKILLS + 3; index += 1) {
      await skill(`skill-${String(index).padStart(2, '0')}`, `# Skill ${String(index)}\n`);
    }
    const notes = await readSpaceNotes(root);
    expect(notes.skills).toHaveLength(MAX_SKILLS);
    expect(notes.more).toBe(3);
  });

  it('keeps a description to one line', async () => {
    await skill(
      'long',
      `# ${'a very long heading that keeps going '.repeat(8)}\n`,
    );
    const {skills} = await readSpaceNotes(root);
    expect(skills[0]?.description.endsWith('…')).toBe(true);
    expect(skills[0]?.description.length).toBeLessThanOrEqual(120);
  });
});
