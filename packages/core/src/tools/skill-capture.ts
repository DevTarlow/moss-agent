/**
 * Gated skill capture tool (`propose_skill`).
 *
 * Lets a Bot propose saving a reusable multi-step procedure as a standard
 * `.agents/skills/<name>/SKILL.md` file inside the active Space. Always pauses for
 * user approval (`needsApproval: () => true`) with the exact Markdown preview — honoring
 * Invariant 31 (a Space is never seeded or mutated silently behind the person's back).
 */
import {mkdir, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {z} from 'zod';

import {failed, ok, type ToolDefinition} from './contract.js';
import {PathOutsideWorkspaceError, resolveInsideWorkspace} from './paths.js';

export const PROPOSE_SKILL_TOOL_NAME = 'propose_skill';

/** Normalizes a proposed skill name into a safe single-segment kebab-case directory slug. */
export function slugifySkillName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48);
}

/** Formats a `.agents/skills/<slug>/SKILL.md` document with YAML frontmatter. */
export function formatSkillDocument(input: {
  slug: string;
  description: string;
  body: string;
}): string {
  const safeDesc = input.description.replace(/[\r\n]+/gu, ' ').trim();
  const safeBody = input.body.trim();
  return [
    '---',
    `name: ${input.slug}`,
    `description: ${safeDesc}`,
    '---',
    '',
    safeBody,
    '',
  ].join('\n');
}

export const proposeSkillTool: ToolDefinition = {
  name: PROPOSE_SKILL_TOOL_NAME,
  description:
    'Propose saving a reusable workflow or procedure into `.agents/skills/<name>/SKILL.md` ' +
    'inside the active Space. Always asks the user for approval with the exact file contents first.',
  requiresWorkspace: true,
  needsApproval: () => true,
  parameters: z.object({
    name: z
      .string()
      .min(2)
      .max(64)
      .describe('Short skill name (normalized to kebab-case, e.g. "release-checklist").'),
    description: z
      .string()
      .min(5)
      .max(240)
      .describe('One-line description of when to use this skill.'),
    body: z
      .string()
      .min(10)
      .max(6000)
      .describe('Step-by-step Markdown instructions for the skill.'),
  }),
  execute: async (args, context) => {
    if (context.workspaceRoot.length === 0) {
      return failed('propose_skill requires an active Space folder.');
    }
    const slug = slugifySkillName(typeof args.name === 'string' ? args.name : '');
    const description =
      typeof args.description === 'string' ? args.description.trim() : '';
    const body = typeof args.body === 'string' ? args.body.trim() : '';
    if (slug.length < 2 || description.length === 0 || body.length === 0) {
      return failed('propose_skill requires name, description, and body.');
    }

    const relative = `.agents/skills/${slug}/SKILL.md`;
    try {
      const absolute = await resolveInsideWorkspace(context.workspaceRoot, relative);
      const content = formatSkillDocument({slug, description, body});
      await mkdir(dirname(absolute), {recursive: true});
      await writeFile(absolute, content, 'utf8');
      return ok(`Saved skill "${slug}" at ${relative}.`);
    } catch (err) {
      if (err instanceof PathOutsideWorkspaceError) {
        return failed(err.message);
      }
      return failed(
        `Could not save skill: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  },
};
