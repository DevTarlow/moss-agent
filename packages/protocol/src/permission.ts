/**
 * How a conversation treats the approvals a turn would otherwise ask for.
 *
 * The mode belongs to one chat rather than to the install or the bot: a person
 * may want a careful chat for tidying a repository and a hands-off chat for
 * watching a build, without re-deciding the bot's whole tool grant. It is a
 * ceiling over the profile's grants, not a second grant — `read-only` narrows
 * what the bot may touch, `full-access` removes the cards the profile would
 * have raised, and neither can hand the bot a tool the profile never had.
 *
 * The values are kebab-case because they sit in a stored document next to
 * `workspaceId` and `purpose`, not because they are shown: the window draws the
 * three labels itself.
 */
import {z} from 'zod';

export const permissionModeSchema = z.enum([
  'read-only',
  'workspace-write',
  'full-access',
]);

export type PermissionMode = z.infer<typeof permissionModeSchema>;

/**
 * Absent means this: every conversation that existed before the field did, and
 * every new one that has not chosen otherwise.
 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'workspace-write';

/**
 * The tools a read-only chat does not have. They are the file tools that
 * change something plus the shell, which cannot be confined to reading: this
 * app has no OS sandbox, so an offered `run_shell` is a write waiting to
 * happen. Reads, memory, jobs and skills are left alone. A connector's grant
 * is left alone too, but the tools offered from it are narrowed to the ones
 * its server annotated read-only: a trusted connector's call is otherwise
 * ungated, so an unannotated tool would be a write the ceiling never saw.
 */
export const SPACE_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'write_file',
  'move_file',
  'rename_file',
  'delete_file',
  /*
   * A drawn picture is a new file in the Space. It is not one of the four file
   * tools, so it has to be named here or a Read Only chat could create files
   * through the picture maker while being told it cannot write.
   */
  'generate_image',
  'run_shell',
]);

/**
 * Everything a Read Only chat does not offer.
 *
 * The Space-mutating set plus the three tools that act on the world: a
 * read-only chat may still *look* at the screen if the bot has the tool,
 * because looking changes nothing, but it may not move the pointer, type, or
 * reach into a page. `browser` and `desktop_tree` each bundle an acting action
 * with a looking one, and a tool list offers tools rather than actions, so a
 * Read Only chat keeps the look-only paths (`look_at_screen`, `http_fetch`)
 * instead of half a tool.
 */
export const READ_ONLY_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  ...SPACE_MUTATING_TOOLS,
  'control_computer',
  'browser',
  'desktop_tree',
]);

/** The stored value, with the absent case answered by the default. */
export function permissionOf(mode: PermissionMode | undefined): PermissionMode {
  return mode ?? DEFAULT_PERMISSION_MODE;
}
