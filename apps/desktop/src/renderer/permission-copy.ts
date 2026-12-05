/**
 * What the composer's approval chooser says.
 *
 * The three labels are the user's words for the modes, not the stored values: a
 * badge reading `workspace-write` would be a machine name leaking into the one
 * row a person reads while typing. The stored value keeps its old name because
 * sessions and turn hashes already record it; the label says what the default
 * does — asks first. Kept out of the component so the label, the description and
 * the menu order are one decision.
 */
import {permissionOf} from '@marimo/protocol';
import type {PermissionMode} from '@marimo/protocol';

export const PERMISSION_LABELS: Record<PermissionMode, string> = {
  'read-only': 'Read Only',
  'workspace-write': 'Ask First',
  'full-access': 'Full Access',
};

/**
 * One line under a mode in the menu.
 *
 * It says what the mode does to the tools the bot already has rather than what
 * it might gain: a Standard bot has no write tool to begin with, and a chooser
 * that promised it write access would be the app advertising a capability the
 * profile never granted.
 */
export const PERMISSION_DESCRIPTIONS: Record<PermissionMode, string> = {
  'read-only':
    'The tools that change files or run a command are switched off for this chat, and a connector’s tool is offered only when the server marks it read-only.',
  'workspace-write':
    'The default. It asks before replacing or deleting a file, or running a command.',
  'full-access':
    'No approval cards in this chat: a tool the bot already has runs without asking. It still cannot leave its folder. Only for a task you trust.',
};

/** The order they are offered in: the careful one first, the hands-off last. */
export const PERMISSION_ORDER: readonly PermissionMode[] = [
  'read-only',
  'workspace-write',
  'full-access',
];

/** The badge's label, with absence answered by the default. */
export function permissionLabel(mode: PermissionMode | undefined): string {
  return PERMISSION_LABELS[permissionOf(mode)];
}

/** Why the badge shows what it shows, for the hover title. */
export function permissionTitle(mode: PermissionMode | undefined): string {
  const current = permissionOf(mode);
  return `${PERMISSION_LABELS[current]} — ${PERMISSION_DESCRIPTIONS[current]} Applies from the next turn.`;
}

/** The badge's own colour class: only the hands-off mode needs one. */
export function permissionTone(
  mode: PermissionMode | undefined,
): 'quiet' | 'careful' | 'open' {
  const current = permissionOf(mode);
  return current === 'read-only'
    ? 'careful'
    : current === 'full-access'
      ? 'open'
      : 'quiet';
}

/** Whether choosing this mode needs the risk question first. */
export function needsRiskConfirmation(mode: PermissionMode): boolean {
  return mode === 'full-access';
}
