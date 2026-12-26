import {useEffect, useMemo, useState} from 'react';
import type {
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from 'react';

import type {SessionSummary, SpacesInfo} from '@moss/core';

import {PlusIcon, SearchIcon} from './icons';
import {RowMenu} from './RowMenu';
import {SessionRow} from './SessionRow';
import type {RowActions} from './SessionRow';
import type {Agent} from './useAgent';

/**
 * One space and the conversations that belong to it, in the order the rail draws
 * them. `spaceId` is absent for the group that holds conversations naming none.
 */
interface Group {
  key: string;
  name: string;
  spaceId?: string;
  exists: boolean;
  path?: string;
  problem?: string;
  sessions: SessionSummary[];
}

/**
 * The conversations, filed under the space each one records.
 *
 * A conversation names its space once, in the first line of its own log, so this is
 * a sort rather than an inference — with one exception that is shown rather than
 * filed: a conversation that names no space, because it was written before spaces
 * existed or because the space it named has been forgotten. Filing those under
 * whichever folder happens to be first would be the window answering a question the
 * log does not, and the person would have no way to tell the difference.
 *
 * Archived conversations are not in a space's list at all: they are one heading at
 * the foot of the rail, where a person goes on purpose. A row that stayed under its
 * space with a mark on it would be the same list twice.
 */
function groupsFor(
  spaces: SpacesInfo,
  sessions: SessionSummary[],
  filter: string,
): {
  groups: Group[];
  archived: SessionSummary[];
} {
  const wanted = filter.trim().toLowerCase();
  const matching =
    wanted.length === 0
      ? sessions
      : sessions.filter((session) =>
          session.title.toLowerCase().includes(wanted),
        );
  const kept = matching.filter(
    (session) =>
      session.archived !== true &&
      session.kind !== 'room' &&
      session.kind !== 'delegation',
  );
  const archived = matching.filter(
    (session) => session.archived === true && session.kind !== 'delegation',
  );

  const groups: Group[] = spaces.spaces.map((space) => ({
    key: space.id,
    name: space.name,
    spaceId: space.id,
    exists: space.exists,
    path: space.path,
    ...(space.problem === undefined ? {} : {problem: space.problem}),
    sessions: kept.filter((session) => session.spaceId === space.id),
  }));

  const loose = kept.filter(
    (session) =>
      session.spaceId === undefined ||
      !groups.some((group) => group.key === session.spaceId),
  );
  if (loose.length > 0) {
    groups.push({
      key: 'elsewhere',
      name: 'No folder',
      exists: true,
      sessions: loose,
    });
  }
  /*
   * A card waiting for an answer is a turn standing still, so it goes to the top of its
   * space while it waits. Not persisted, and not the order anybody chose: it is the one
   * row that needs the person and the rest keep the newest-first they were read in.
   */
  for (const group of groups) {
    group.sessions = [...group.sessions].sort(
      (left, right) => right.waiting - left.waiting,
    );
  }
  return {groups, archived};
}

/**
 * The spaces, and inside each one the conversations that happened there.
 *
 * A conversation is created inside a space, so the button that creates one belongs
 * beside that space's list rather than in the rail's header — the header's button
 * could only ask afterwards which folder you meant. The twisty folds a space without
 * selecting it, because reading a list and choosing where to work are two things.
 */
export function Rail({
  agent,
  onNewBot,
  onNewRoom,
}: {
  agent: Agent;
  onNewBot?: () => void;
  onNewRoom?: () => void;
}) {
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  /* Its own flag: a space starts open, and the archived group starts folded. */
  const [archivedOpen, setArchivedOpen] = useState(false);
  /** The folder being dragged, and the row it would land on. */
  const [dragging, setDragging] = useState<string>();
  const [dropAt, setDropAt] = useState<number>();
  /** The folder being renamed, and what is being typed. */
  const [renaming, setRenaming] = useState<string>();
  const [nameDraft, setNameDraft] = useState('');
  /*
   * The filter, and whether the box for it is open.
   *
   * A window-side filter over the list the main process already sent: the rail is a few
   * hundred rows at the outside, and asking the disk again for a substring would be a
   * second search to keep in step with the first.
   */
  const [filter, setFilter] = useState('');
  const [filtering, setFiltering] = useState(false);
  /*
   * Memoised on the three things it is made of, not on `agent`.
   *
   * This ran on every render of the window and every render used to arrive with a
   * streamed token: a filter over every conversation, a `.some` per session, a sort per
   * group, and — below — a `findIndex` over the folders for each folder. On a rail of
   * forty the ordering work alone was the most expensive thing in a frame that had
   * nothing to do with the rail.
   */
  const {groups, archived} = useMemo(
    () => groupsFor(agent.spaces, agent.sessions, filter),
    [agent.spaces, agent.sessions, filter],
  );
  const rooms = useMemo(() => {
    const wanted = filter.trim().toLowerCase();
    return agent.sessions.filter(
      (session) =>
        session.kind === 'room' &&
        session.archived !== true &&
        (wanted.length === 0 || session.title.toLowerCase().includes(wanted)),
    );
  }, [agent.sessions, filter]);
  /* Where each folder sits in the document's list, which is what a drop means. */
  const positions = useMemo(() => {
    const map = new Map<string, number>();
    agent.spaces.spaces.forEach((space, index) => {
      map.set(space.id, index);
    });
    return map;
  }, [agent.spaces.spaces]);
  const searching = filtering;
  /*
   * Where a new conversation lands, which is not the row that is marked.
   *
   * The mark says which space the conversation on screen belongs to; this says which
   * folder the next one will run in, and the two part company the moment somebody
   * opens a conversation in another space. Saying it once in the foot is cheaper than a
   * second marker on a row, and a second marker is a thing to misread.
   */
  const landing = agent.spaces.spaces.find(
    (space) => space.id === agent.spaces.activeId,
  )?.name;

  /*
   * One tab stop for the conversation list, and the arrows to move inside it.
   *
   * Every row used to be its own stop, so forty conversations was forty presses of Tab
   * before the transcript, the composer or the file pane could be reached — a rail you
   * can only leave by walking out of it. The rows now carry a roving `tabindex`: exactly
   * one is `0`, everything else is `-1`, and the arrows move the one. The ⋯ is reachable
   * from its row with `ArrowRight` rather than being a second stop per conversation.
   *
   * `tabStop` falls back to the first visible row so the rail is never a set of rows with
   * no way in at all — which is what a roving tabindex whose remembered row has been
   * filtered away, archived or deleted would otherwise be.
   */
  const [focusId, setFocusId] = useState<string>();
  const visibleIds = useMemo(() => {
    const ids: string[] = [];
    for (const room of rooms) {
      ids.push(room.id);
    }
    for (const group of groups) {
      for (const session of group.sessions) {
        ids.push(session.id);
      }
    }
    if (archivedOpen || searching) {
      for (const session of archived) {
        ids.push(session.id);
      }
    }
    return ids;
  }, [rooms, groups, archived, archivedOpen, searching]);
  const tabStop =
    focusId !== undefined && visibleIds.includes(focusId)
      ? focusId
      : visibleIds[0];

  /*
   * The keyboard's way round the rail.
   *
   * Arrow keys move between conversations because a rail of forty rows is a list, and a
   * list that can only be walked with Tab is forty presses. The handler is on the rail and
   * only acts when a conversation row already has focus, so it never steals an arrow from
   * the search box, from a text field, or from Alt+Arrow, which reorders a folder.
   */
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    const rows = [
      ...event.currentTarget.querySelectorAll<HTMLElement>('.session-open'),
    ];
    const at = rows.indexOf(document.activeElement as HTMLElement);

    /*
     * Right into a row's menu, left back out of it. The ⋯ is not a tab stop of its own,
     * so without this the actions on a conversation would be mouse-only again — which is
     * the bug a roving tabindex invites while it fixes the one before it.
     */
    if (event.key === 'ArrowRight' && at !== -1) {
      const more =
        rows[at]?.parentElement?.querySelector<HTMLElement>('.row-more');
      if (more !== undefined && more !== null) {
        event.preventDefault();
        more.focus();
      }
      return;
    }
    if (event.key === 'ArrowLeft') {
      const row = (document.activeElement as HTMLElement | null)?.closest(
        '.session-item',
      );
      const back = row?.querySelector<HTMLElement>('.session-open');
      if (back !== undefined && back !== null) {
        event.preventDefault();
        back.focus();
      }
      return;
    }

    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    if (at === -1) {
      return;
    }
    const next =
      event.key === 'Home'
        ? rows[0]
        : event.key === 'End'
          ? rows[rows.length - 1]
          : rows[event.key === 'ArrowDown' ? at + 1 : at - 1];
    if (next === undefined) {
      return;
    }
    event.preventDefault();
    next.focus();
  };

  /*
   * Whatever the rail focuses becomes the tab stop, by mouse or by keyboard.
   *
   * Without this, Tab after a click would return to a row the person had left long ago:
   * the roving anchor only moved when an arrow moved it.
   */
  const onFocusCapture = (event: ReactFocusEvent<HTMLElement>): void => {
    const row = (event.target as HTMLElement).closest('.session-open');
    const id = row?.getAttribute('data-session');
    if (id !== null && id !== undefined) {
      setFocusId(id);
    }
  };

  /**
   * Starts a conversation in a folder, selecting it first.
   *
   * Selecting is what confines the turn that follows to that folder, and it is why a click
   * on a space means "work here" rather than "look here".
   */
  const startIn = async (spaceId: string | undefined): Promise<void> => {
    if (spaceId !== undefined && spaceId !== agent.spaces.activeId) {
      await agent.selectSpace(spaceId);
    }
    agent.startNew();
  };

  /*
   * The four things a row can do, in one object with one identity.
   *
   * Each of them is already a `useCallback` with no dependencies, so this never
   * changes — which is what lets `SessionRow`'s `memo` mean something. Passing `agent`
   * instead made every row a new component on every token.
   */
  const rowActions: RowActions = useMemo(
    () => ({
      open: agent.open,
      renameSession: agent.renameSession,
      archiveSession: agent.archiveSession,
      removeSession: agent.removeSession,
    }),
    [
      agent.open,
      agent.renameSession,
      agent.archiveSession,
      agent.removeSession,
    ],
  );

  const archivedGroup =
    archived.length === 0 ? null : (
      <li className="rail-group">
        <div className="space-row">
          <button
            type="button"
            className="space-twisty"
            aria-expanded={archivedOpen || searching}
            aria-label={
              archivedOpen || searching
                ? 'Fold the archived conversations'
                : 'Open the archived conversations'
            }
            onClick={() => {
              setArchivedOpen((open) => !open);
            }}
          >
            {archivedOpen || searching ? '▾' : '▸'}
          </button>
          <span className="space-name is-fixed">Archived</span>
          <span className="session-count">{archived.length}</span>
        </div>
        {archivedOpen || searching ? (
          <ul className="session-list">
            {archived.map((session) => (
              <SessionRow
                key={session.id}
                session={session}
                chosen={session.id === agent.selectedId}
                tabbable={session.id === tabStop}
                actions={rowActions}
              />
            ))}
          </ul>
        ) : null}
      </li>
    );

  /*
   * What the menu asked for.
   *
   * Both shortcuts live in the application menu now, which is the only place they are
   * discoverable, and the menu cannot reach into React — so it arrives as a fact and this
   * is the one place that decides what it means. A new conversation starts in the folder
   * you are looking at, which is what that folder's own New conversation row does: a
   * shortcut that quietly wrote into another project would be a worse version of the
   * click.
   */
  useEffect(() => {
    if (agent.command === undefined) {
      return;
    }
    if (agent.command.name === 'find-conversation') {
      setFiltering(true);
      return;
    }
    if (agent.command.name === 'new-conversation') {
      void startIn(agent.shownSpaceId);
    }
  }, [agent.command]);

  return (
    <aside
      className="pane pane-rail"
      aria-label="Spaces and conversations"
      onKeyDown={onKeyDown}
      onFocusCapture={onFocusCapture}
    >
      <div className="rail-bots" aria-label="Specialist bots">
        <div className="rail-subhead">
          <span>Bots</span>
          {onNewBot === undefined ? null : (
            <button
              type="button"
              className="icon-button"
              title="New specialist bot"
              aria-label="New specialist bot"
              onClick={onNewBot}
            >
              <PlusIcon />
            </button>
          )}
        </div>
        <ul className="bot-strip">
          {agent.bots.map((bot) => {
            const selectedBot = bot.id === agent.shownBotId;
            return (
              <li key={bot.id}>
                <button
                  type="button"
                  className={selectedBot ? 'bot-chip is-selected' : 'bot-chip'}
                  aria-current={selectedBot ? 'true' : undefined}
                  title={
                    bot.role.length > 0 ? `${bot.name} — ${bot.role}` : bot.name
                  }
                  onClick={() => {
                    agent.selectBot(bot.id);
                  }}
                >
                  <span
                    className={`bot-dot bot-dot-sm bot-color-${bot.avatar.color}`}
                    aria-hidden="true"
                  >
                    {bot.avatar.glyph}
                  </span>
                  <span className="bot-chip-name">{bot.name}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      {agent.bots.length >= 2 || rooms.length > 0 ? (
        <div className="rail-rooms" aria-label="Team Rooms">
          <div className="rail-subhead">
            <span>Rooms</span>
            {onNewRoom === undefined ? null : (
              <button
                type="button"
                className="icon-button"
                title="New Team Room"
                aria-label="New Team Room"
                onClick={onNewRoom}
              >
                <PlusIcon />
              </button>
            )}
          </div>
          {rooms.length === 0 ? null : (
            <ul className="session-list">
              {rooms.map((room) => (
                <SessionRow
                  key={room.id}
                  session={room}
                  chosen={room.id === agent.selectedId}
                  tabbable={room.id === tabStop}
                  actions={rowActions}
                />
              ))}
            </ul>
          )}
        </div>
      ) : null}

      <div className="pane-head">
        <h2>Spaces</h2>
        <div className="rail-actions">
          <button
            type="button"
            className={searching ? 'icon-button is-on' : 'icon-button'}
            title="Find a conversation"
            /* Named for what it does rather than for what it opens: the box below is
               already called "Find a conversation", and two controls with one name is
               two controls a screen reader user cannot tell apart. */
            aria-label={
              searching ? 'Hide the search box' : 'Find a conversation'
            }
            aria-expanded={searching}
            aria-controls="rail-search"
            onClick={() => {
              setFiltering((open) => !open);
              setFilter('');
            }}
          >
            <SearchIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            title="Add a folder"
            aria-label="Add a folder"
            onClick={() => {
              void agent.addSpace();
            }}
          >
            <PlusIcon />
          </button>
        </div>
      </div>

      {searching ? (
        <input
          className="rail-search"
          id="rail-search"
          value={filter}
          autoFocus
          placeholder="Find a conversation"
          aria-label="Find a conversation"
          onChange={(event) => {
            setFilter(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              setFiltering(false);
              setFilter('');
            }
          }}
        />
      ) : null}

      {agent.spaces.spaces.length === 0 ? (
        <>
          <button type="button" className="rail-new" onClick={agent.startNew}>
            New conversation
          </button>
          {groups.length === 0 ? (
            <p className="empty">
              Nothing here yet. Add a folder and a conversation is created
              inside it; a turn appears here once it writes its first line to
              disk.
            </p>
          ) : (
            <ul className="session-list">
              {groups.map((group) =>
                group.sessions.map((session) => (
                  <SessionRow
                    key={session.id}
                    session={session}
                    chosen={session.id === agent.selectedId}
                    tabbable={session.id === tabStop}
                    actions={rowActions}
                  />
                )),
              )}
              {archivedGroup}
            </ul>
          )}
        </>
      ) : (
        <ul className="rail-spaces">
          {groups.map((group) => {
            /* A search hides what does not match, so it also opens what does. */
            const open = searching || folded[group.key] !== true;
            /*
             * The row marked is the space whose files are on the right, which is the
             * conversation's space rather than the last one clicked — two marks
             * disagreeing with the file pane is the sort of thing nobody can debug.
             */
            const active =
              group.spaceId !== undefined &&
              group.spaceId === agent.shownSpaceId;
            /* Where this folder sits in the document's list, which is what a drop means. */
            const at =
              group.spaceId === undefined
                ? -1
                : (positions.get(group.spaceId) ?? -1);
            const renamingThis =
              group.spaceId !== undefined && renaming === group.spaceId;
            const commitName = (): void => {
              const wanted = nameDraft.trim();
              setRenaming(undefined);
              if (
                group.spaceId !== undefined &&
                wanted.length > 0 &&
                wanted !== group.name
              ) {
                void agent.renameSpace(group.spaceId, wanted);
              }
            };
            return (
              <li key={group.key} className="rail-group">
                {/*
                 * The row is the drag handle, and the twisty, the name and the ⋯ stay
                 * clickable inside it: a drag only starts on a move, so pressing one of
                 * them is still a press. Only a real space drags — "No folder" is a
                 * heading, not a position.
                 */}
                <div
                  className={[
                    'space-row',
                    active ? 'is-active' : '',
                    dropAt === at && at !== -1 ? 'is-drop-target' : '',
                    dragging === group.spaceId ? 'is-dragging' : '',
                  ]
                    .filter((part) => part.length > 0)
                    .join(' ')}
                  draggable={group.spaceId !== undefined && !renamingThis}
                  onDragStart={(event) => {
                    if (group.spaceId === undefined) {
                      event.preventDefault();
                      return;
                    }
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('text/plain', group.spaceId);
                    setDragging(group.spaceId);
                  }}
                  onDragEnd={() => {
                    setDragging(undefined);
                    setDropAt(undefined);
                  }}
                  onDragOver={(event) => {
                    if (dragging === undefined || at === -1) {
                      return;
                    }
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    setDropAt(at);
                  }}
                  onDragLeave={() => {
                    setDropAt((current) =>
                      current === at ? undefined : current,
                    );
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (dragging !== undefined && at !== -1) {
                      void agent.moveSpace(dragging, at);
                    }
                    setDragging(undefined);
                    setDropAt(undefined);
                  }}
                >
                  <button
                    type="button"
                    className="space-twisty"
                    aria-expanded={open}
                    aria-label={open ? 'Fold this space' : 'Open this space'}
                    onClick={() => {
                      setFolded((previous) => ({
                        ...previous,
                        [group.key]: open,
                      }));
                    }}
                  >
                    {open ? '▾' : '▸'}
                  </button>
                  {group.spaceId === undefined ? (
                    // Conversations that name no folder cannot be worked in, so the
                    // row is a heading rather than a door.
                    <span className="space-name is-fixed">{group.name}</span>
                  ) : renamingThis ? (
                    <input
                      className="space-rename"
                      value={nameDraft}
                      aria-label="Folder name"
                      autoFocus
                      onChange={(event) => {
                        setNameDraft(event.target.value);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          if (
                            event.nativeEvent.isComposing ||
                            event.nativeEvent.keyCode === 229
                          ) {
                            return;
                          }
                          event.preventDefault();
                          commitName();
                        }
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          setRenaming(undefined);
                        }
                      }}
                      onBlur={commitName}
                    />
                  ) : (
                    <button
                      type="button"
                      className="space-name"
                      title={group.path ?? group.name}
                      onClick={() => {
                        /*
                         * Choosing a space means working in it, so this does both: it
                         * selects the folder and starts the conversation that will run
                         * there. A click that only moved a highlight left the file pane
                         * showing the conversation you were reading, which reads as a
                         * click that did nothing.
                         */
                        setFolded((previous) => ({
                          ...previous,
                          [group.key]: false,
                        }));
                        void startIn(group.spaceId);
                      }}
                      /* The keyboard's half of the drag: Alt with an arrow moves the row. */
                      onKeyDown={(event) => {
                        if (!event.altKey) {
                          return;
                        }
                        const to =
                          event.key === 'ArrowUp'
                            ? at - 1
                            : event.key === 'ArrowDown'
                              ? at + 1
                              : undefined;
                        if (to === undefined || at === -1) {
                          return;
                        }
                        if (to < 0 || to >= agent.spaces.spaces.length) {
                          return;
                        }
                        event.preventDefault();
                        void agent.moveSpace(group.spaceId ?? '', to);
                      }}
                    >
                      {group.name}
                    </button>
                  )}
                  <span className="session-count">{group.sessions.length}</span>
                  {group.spaceId === undefined ? null : (
                    <RowMenu
                      label={`Actions for ${group.name}`}
                      items={[
                        {
                          text: 'Rename this folder',
                          onPick: () => {
                            setNameDraft(group.name);
                            setRenaming(group.spaceId);
                          },
                        },
                        {
                          text: 'Show it in the file manager',
                          onPick: () => {
                            void agent.revealSpace(group.spaceId ?? '');
                          },
                        },
                        {
                          text: 'Forget it',
                          danger: true,
                          onPick: () => {
                            void agent.removeSpace(group.spaceId ?? '');
                          },
                        },
                      ]}
                    />
                  )}
                </div>

                {group.problem === undefined ? null : (
                  <p className="space-problem">{group.problem}</p>
                )}

                {open ? (
                  <ul className="session-list">
                    {group.sessions.map((session) => (
                      <SessionRow
                        key={session.id}
                        session={session}
                        chosen={session.id === agent.selectedId}
                        tabbable={session.id === tabStop}
                        actions={rowActions}
                      />
                    ))}
                    <li>
                      <button
                        type="button"
                        className="rail-new-in"
                        onClick={() => {
                          void startIn(group.spaceId);
                        }}
                      >
                        New conversation
                      </button>
                    </li>
                  </ul>
                ) : null}
              </li>
            );
          })}
          {archivedGroup}
        </ul>
      )}

      <div className="rail-foot">
        {landing === undefined ? null : (
          <span className="rail-foot-line">
            New conversations go in {landing}
          </span>
        )}
        <span className="rail-foot-line">
          <span className="dot" aria-hidden="true" />
          one turn at a time
        </span>
      </div>
    </aside>
  );
}
