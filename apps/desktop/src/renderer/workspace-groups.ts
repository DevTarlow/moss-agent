/**
 * The rail's reading of the conversation list.
 *
 * Pure and separate from the component because the grouping *is* the feature: a
 * conversation belongs to the space it was started in, and the two ways that
 * can go wrong — a space nobody lists any more, and a conversation the app
 * started rather than the user — are rules worth testing without a DOM.
 *
 * `source` outranks `workspaceId`. A Discord mention arrives in a space it has
 * nothing to do with if the app happens to be pointed at one, and burying it
 * there is exactly what a "Social" heading prevents.
 *
 * It also decides how much of a group the rail draws before it asks for more:
 * `sliceSessions` is the one rule for that, so a space and "Other chats" cannot
 * disagree about whether the open conversation is visible.
 */
import type {SessionSummary, Workspace} from '@marimo/protocol';

export type RailGroup =
  | {kind: 'workspace'; workspace: Workspace; sessions: SessionSummary[]}
  | {kind: 'social'; sessions: SessionSummary[]}
  | {kind: 'other'; sessions: SessionSummary[]};

/**
 * The groups the rail draws, in the order it draws them.
 *
 * Every workspace gets a group even when it holds nothing, because that is where
 * its "new chat" button lives — a space that vanished until it had a
 * conversation in it would be a space nobody could start one in.
 */
export function groupSessions(options: {
  workspaces: readonly Workspace[];
  sessions: readonly SessionSummary[];
  activeSessionId: string | null;
}): RailGroup[] {
  /*
   * A conversation with no messages is not listed — it exists the moment the
   * window opens one, and a rail whose first entry is an empty chat the user
   * never asked for is a rail that lies about what they have. The exception is
   * the one on screen: hiding it would make the rail look like the app had lost
   * the conversation being read.
   */
  const listed = options.sessions.filter(
    (session) =>
      session.messageCount > 0 || session.id === options.activeSessionId,
  );

  const known = new Set(options.workspaces.map((workspace) => workspace.id));
  const byWorkspace = new Map<string, SessionSummary[]>();
  const social: SessionSummary[] = [];
  const other: SessionSummary[] = [];

  for (const session of listed) {
    if (session.source === 'discord') {
      social.push(session);
      continue;
    }
    /*
     * An id that names no space is not an error: it is a conversation from
     * before spaces existed, or one whose space has since been forgotten.
     * Both belong in "Other chats", and both stay reachable.
     */
    if (session.workspaceId === undefined || !known.has(session.workspaceId)) {
      other.push(session);
      continue;
    }
    const bucket = byWorkspace.get(session.workspaceId) ?? [];
    bucket.push(session);
    byWorkspace.set(session.workspaceId, bucket);
  }

  const groups: RailGroup[] = options.workspaces.map((workspace) => ({
    kind: 'workspace',
    workspace,
    sessions: byWorkspace.get(workspace.id) ?? [],
  }));
  if (social.length > 0) {
    groups.push({kind: 'social', sessions: social});
  }
  if (other.length > 0) {
    groups.push({kind: 'other', sessions: other});
  }
  return groups;
}

/** How many conversations a group shows before asking for more. */
export const RAIL_SESSIONS_SHOWN = 5;

/**
 * The rows one group draws, and how many it holds back.
 *
 * Five is the cap because a space with a year of chats turns the rail into a
 * scroll where the next space is never on screen. The conversation on screen is
 * never one of the held-back rows: a rail that hid the chat being read would
 * look like the app had lost it, so an older open one is pinned after the first
 * five rather than dropped. Its date says it is older, and its active row says
 * which one it is.
 */
export function sliceSessions(options: {
  sessions: readonly SessionSummary[];
  /** True when the person asked this group for all of it. */
  expanded: boolean;
  activeSessionId: string | null;
  limit?: number;
}): {visible: SessionSummary[]; hidden: number} {
  const limit = options.limit ?? RAIL_SESSIONS_SHOWN;
  const total = options.sessions.length;
  if (options.expanded || total <= limit) {
    return {visible: [...options.sessions], hidden: 0};
  }
  const visible = options.sessions.slice(0, limit);
  const open =
    options.activeSessionId === null
      ? undefined
      : options.sessions.find(
          (session) => session.id === options.activeSessionId,
        );
  if (open !== undefined && !visible.includes(open)) {
    visible.push(open);
  }
  return {visible, hidden: total - visible.length};
}

/**
 * The space the open conversation works in.
 *
 * The conversation's own space, or — for one that has none, or whose space has
 * been forgotten — the space a turn would actually fall back to. It answers the
 * same question `workspaceRootFor` does on the main-process side, from the
 * window's copy of the two lists.
 *
 * One function rather than two, because two places ask it: the header prints
 * this space's folder, and the documents drawer lists this space's files. A
 * second implementation of "which space is this" is how a drawer ends up
 * listing a different folder from the path printed above it.
 */
export function spaceForSession(options: {
  workspaces: readonly Workspace[];
  sessions: readonly SessionSummary[];
  sessionId: string | null;
  activeWorkspaceId: string | null;
}): Workspace | null {
  const open = options.sessions.find(
    (session) => session.id === options.sessionId,
  );
  const filed = open?.workspaceId;
  return (
    (filed === undefined
      ? undefined
      : options.workspaces.find((entry) => entry.id === filed)) ??
    options.workspaces.find((entry) => entry.id === options.activeWorkspaceId) ??
    null
  );
}

/** That space's directory, for the header. */
export function folderForSession(options: {
  workspaces: readonly Workspace[];
  sessions: readonly SessionSummary[];
  sessionId: string | null;
  activeWorkspaceId: string | null;
}): string | null {
  return spaceForSession(options)?.path ?? null;
}
