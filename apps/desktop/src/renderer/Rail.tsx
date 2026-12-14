import {useState} from 'react';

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
 */
function groupsFor(agent: Agent): Group[] {
  const {spaces, sessions} = agent;
  const groups: Group[] = spaces.spaces.map((space) => ({
    key: space.id,
    name: space.name,
    spaceId: space.id,
    exists: space.exists,
    path: space.path,
    ...(space.problem === undefined ? {} : {problem: space.problem}),
    sessions: sessions.filter((session) => session.spaceId === space.id),
  }));

  const loose = sessions.filter(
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
  return groups;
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
  const groups = groupsFor(agent);
  /*
   * Where a new conversation lands, which is not the row that is marked.
   *
   * The mark says which conversation you are reading; this says which folder the next
   * one will run in, and the two part company the moment somebody opens a conversation
   * in another space. Saying it once in the foot is cheaper than a second marker on a
   * row, and a second marker is a thing to misread.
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

  return (
    <aside className="pane pane-rail">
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
          {agent.sessions.length === 0 ? (
            <p className="empty">
              Nothing here yet. Add a folder and a conversation is created inside
              it; a turn appears here once it writes its first line to disk.
            </p>
          ) : (
            <ul className="session-list">
              {agent.sessions.map((session) => (
                <SessionRow key={session.id} agent={agent} session={session} />
              ))}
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
                      title="Forget this folder. Nothing on disk is removed."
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

function SessionRow({agent, session}: {agent: Agent; session: SessionSummary}) {
  const damaged = session.problem !== undefined;
  const classes = [
    'session-item',
    session.id === agent.selectedId ? 'is-selected' : '',
    damaged ? 'is-damaged' : '',
  ]
    .filter((part) => part.length > 0)
    .join(' ');
  return (
    <li
      className={classes}
      /* The row is where the complaint is, because opening it is what explains it. */
      title={session.problem ?? session.title}
      onClick={() => {
        void agent.open(session.id);
      }}
    >
      <span className="session-title">{session.title}</span>
      <span className="session-count">
        {damaged ? '!' : session.messageCount}
      </span>
    </li>
  );
}
