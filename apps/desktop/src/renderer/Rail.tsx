import {useEffect, useState} from 'react';

import type {SessionSummary} from '@moss/core';

import {PlusIcon} from './icons';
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
function groupsFor(agent: Agent): {
  groups: Group[];
  archived: SessionSummary[];
} {
  const {spaces, sessions} = agent;
  const kept = sessions.filter((session) => session.archived !== true);
  const archived = sessions.filter((session) => session.archived === true);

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
export function Rail({agent}: {agent: Agent}) {
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  /* Its own flag: a space starts open, and the archived group starts folded. */
  const [archivedOpen, setArchivedOpen] = useState(false);
  const {groups, archived} = groupsFor(agent);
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

  const startIn = async (group: Group): Promise<void> => {
    if (group.spaceId !== undefined && group.spaceId !== agent.spaces.activeId) {
      // Selecting first, so the turn that follows is confined to this folder.
      await agent.selectSpace(group.spaceId);
    }
    agent.startNew();
  };

  const archivedGroup =
    archived.length === 0 ? null : (
      <li className="rail-group">
        <div className="space-row">
          <button
            type="button"
            className="space-twisty"
            aria-expanded={archivedOpen}
            aria-label={
              archivedOpen
                ? 'Fold the archived conversations'
                : 'Open the archived conversations'
            }
            onClick={() => {
              setArchivedOpen((open) => !open);
            }}
          >
            {archivedOpen ? '▾' : '▸'}
          </button>
          <span className="space-name is-fixed">Archived</span>
          <span className="session-count">{archived.length}</span>
        </div>
        {archivedOpen ? (
          <ul className="session-list">
            {archived.map((session) => (
              <SessionRow key={session.id} agent={agent} session={session} />
            ))}
          </ul>
        ) : null}
      </li>
    );

  return (
    <aside className="pane pane-rail" aria-label="Spaces and conversations">
      <div className="pane-head">
        <h2>Spaces</h2>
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

      {agent.spaces.spaces.length === 0 ? (
        <>
          <button type="button" className="rail-new" onClick={agent.startNew}>
            New conversation
          </button>
          {groups.length === 0 ? (
            <p className="empty">
              Nothing here yet. Add a folder and a conversation is created inside
              it; a turn appears here once it writes its first line to disk.
            </p>
          ) : (
            <ul className="session-list">
              {groups.map((group) =>
                group.sessions.map((session) => (
                  <SessionRow key={session.id} agent={agent} session={session} />
                )),
              )}
              {archivedGroup}
            </ul>
          )}
        </>
      ) : (
        <ul className="rail-spaces">
          {groups.map((group) => {
            const open = folded[group.key] !== true;
            /*
             * The row marked is the space whose files are on the right, which is the
             * conversation's space rather than the last one clicked — two marks
             * disagreeing with the file pane is the sort of thing nobody can debug.
             */
            const active =
              group.spaceId !== undefined && group.spaceId === agent.shownSpaceId;
            return (
              <li key={group.key} className="rail-group">
                <div className={active ? 'space-row is-active' : 'space-row'}>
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
                        setFolded((previous) => ({...previous, [group.key]: false}));
                        void startIn(group);
                      }}
                    >
                      {group.name}
                    </button>
                  )}
                  <span className="session-count">{group.sessions.length}</span>
                  {group.spaceId === undefined ? null : (
                    <button
                      type="button"
                      className="space-drop"
                      title={`Forget ${group.name} (${group.path ?? 'no path'}). Nothing on disk is removed.`}
                      aria-label={`Forget ${group.name}`}
                      onClick={() => {
                        void agent.removeSpace(group.spaceId ?? '');
                      }}
                    >
                      ×
                    </button>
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
                        agent={agent}
                        session={session}
                      />
                    ))}
                    <li>
                      <button
                        type="button"
                        className="rail-new-in"
                        onClick={() => {
                          void startIn(group);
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

/**
 * One conversation, with the three verbs it has besides being talked to.
 *
 * The row is a button and the actions are a menu, which is a shape forced by the
 * markup: a menu button nested inside the button that opens the conversation is
 * invalid, and would swallow the click that opens it. Renaming happens in the row
 * itself — an input in place of the title — because a dialog for one line of text is
 * heavier than the thing it edits.
 */
function SessionRow({agent, session}: {agent: Agent; session: SessionSummary}) {
  const [menuAt, setMenuAt] = useState<{top: number; left: number}>();
  /** The title being typed, or nothing while the row is not being renamed. */
  const [draft, setDraft] = useState<string>();
  const damaged = session.problem !== undefined;
  const chosen = session.id === agent.selectedId;

  /*
   * The menu is fixed to the window rather than placed inside the row.
   *
   * The rail is a scroller, and a menu laid out inside it is cut off by the bottom of
   * the list exactly when it is opened on the last conversation — which is the row
   * somebody is most likely to be tidying up.
   */
  useEffect(() => {
    if (menuAt === undefined) {
      return;
    }
    const close = (): void => {
      setMenuAt(undefined);
    };
    window.addEventListener('click', close);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', close);
    };
  }, [menuAt]);

  const commit = (): void => {
    const wanted = draft?.trim() ?? '';
    setDraft(undefined);
    if (wanted.length > 0 && wanted !== session.title) {
      void agent.renameSession(session.id, wanted);
    }
  };

  const classes = [
    'session-item',
    chosen ? 'is-selected' : '',
    damaged ? 'is-damaged' : '',
  ]
    .filter((part) => part.length > 0)
    .join(' ');

  return (
    <li className={classes}>
      {draft === undefined ? (
        <button
          type="button"
          className="session-open"
          aria-current={chosen ? 'page' : undefined}
          /* The row is where a complaint is, because opening it is what explains it. */
          title={session.problem ?? session.title}
          onClick={() => {
            void agent.open(session.id);
          }}
        >
          <span className="session-title">{session.title}</span>
        </button>
      ) : (
        <input
          className="session-rename"
          value={draft}
          aria-label="Conversation name"
          autoFocus
          onChange={(event) => {
            setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commit();
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              setDraft(undefined);
            }
          }}
          /* Enter is the deliberate save; a click elsewhere keeps what was typed. */
          onBlur={commit}
        />
      )}
      <span className="session-count">
        {damaged ? '!' : session.messageCount}
      </span>
      <button
        type="button"
        className="session-more"
        aria-label={`Actions for ${session.title}`}
        title="Rename, archive or delete"
        onClick={(event) => {
          event.stopPropagation();
          if (menuAt !== undefined) {
            setMenuAt(undefined);
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          const height = MENU_ITEMS * MENU_ROW + 8;
          const below = rect.bottom + 4;
          setMenuAt({
            top:
              below + height > window.innerHeight
                ? Math.max(4, rect.top - height - 4)
                : below,
            left: Math.max(4, rect.right - MENU_WIDTH),
          });
        }}
      >
        ⋯
      </button>
      {menuAt === undefined ? null : (
        <div
          className="session-menu"
          role="menu"
          style={{top: menuAt.top, left: menuAt.left}}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuAt(undefined);
              setDraft(session.title);
            }}
          >
            Rename
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuAt(undefined);
              void agent.archiveSession(session.id, session.archived !== true);
            }}
          >
            {session.archived === true ? 'Put back in the rail' : 'Archive'}
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-danger"
            onClick={() => {
              setMenuAt(undefined);
              void agent.removeSession(session.id);
            }}
          >
            Delete
          </button>
        </div>
      )}
    </li>
  );
}

/* The menu's own measurements, so the flip above the row is arithmetic, not a guess. */
const MENU_ITEMS = 3;
const MENU_ROW = 28;
const MENU_WIDTH = 168;
