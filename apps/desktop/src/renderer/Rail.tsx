import {useEffect, useRef, useState} from 'react';
import type {KeyboardEvent as ReactKeyboardEvent} from 'react';

import type {SessionSummary} from '@moss/core';

import {PlusIcon, SearchIcon} from './icons';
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
  agent: Agent,
  filter: string,
): {
  groups: Group[];
  archived: SessionSummary[];
} {
  const {spaces, sessions} = agent;
  const wanted = filter.trim().toLowerCase();
  const matching =
    wanted.length === 0
      ? sessions
      : sessions.filter((session) =>
          session.title.toLowerCase().includes(wanted),
        );
  const kept = matching.filter((session) => session.archived !== true);
  const archived = matching.filter((session) => session.archived === true);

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
export function Rail({agent}: {agent: Agent}) {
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
  const {groups, archived} = groupsFor(agent, filter);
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
   * The keyboard's way round the rail.
   *
   * Arrow keys move between conversations because a rail of forty rows is a list, and a
   * list that can only be walked with Tab is forty presses. The handler is on the rail and
   * only acts when a conversation row already has focus, so it never steals an arrow from
   * the search box, from a text field, or from Alt+Arrow, which reorders a folder.
   */
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
      return;
    }
    const rows = [
      ...event.currentTarget.querySelectorAll<HTMLElement>('.session-open'),
    ];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    if (at === -1) {
      return;
    }
    const next = rows[event.key === 'ArrowDown' ? at + 1 : at - 1];
    if (next === undefined) {
      return;
    }
    event.preventDefault();
    next.focus();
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
            {archivedOpen || searching ? '▾' : '▸'}
          </button>
          <span className="space-name is-fixed">Archived</span>
          <span className="session-count">{archived.length}</span>
        </div>
        {archivedOpen || searching ? (
          <ul className="session-list">
            {archived.map((session) => (
              <SessionRow key={session.id} agent={agent} session={session} />
            ))}
          </ul>
        ) : null}
      </li>
    );

  /*
   * Ctrl or Command with N, which is where a new conversation lives in every window that
   * has one. It starts the conversation in the folder you are looking at, which is what
   * that folder's own New conversation row does — a shortcut that quietly wrote into
   * another project would be a worse version of the click.
   */
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'n') {
        return;
      }
      event.preventDefault();
      void startIn(agent.shownSpaceId);
    };
    window.addEventListener('keydown', onShortcut);
    return () => {
      window.removeEventListener('keydown', onShortcut);
    };
  }, [agent.shownSpaceId, agent.spaces.activeId, agent.selectSpace, agent.startNew]);

  return (
    <aside
      className="pane pane-rail"
      aria-label="Spaces and conversations"
      onKeyDown={onKeyDown}
    >
      <div className="pane-head">
        <h2>Spaces</h2>
        <div className="rail-actions">
          <button
            type="button"
            className={searching ? 'icon-button is-on' : 'icon-button'}
            title="Find a conversation"
            aria-label="Find a conversation"
            aria-expanded={searching}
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
            /* A search hides what does not match, so it also opens what does. */
            const open = searching || folded[group.key] !== true;
            /*
             * The row marked is the space whose files are on the right, which is the
             * conversation's space rather than the last one clicked — two marks
             * disagreeing with the file pane is the sort of thing nobody can debug.
             */
            const active =
              group.spaceId !== undefined && group.spaceId === agent.shownSpaceId;
            /* Where this folder sits in the document's list, which is what a drop means. */
            const at = agent.spaces.spaces.findIndex(
              (space) => space.id === group.spaceId,
            );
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
                    setDropAt((current) => (current === at ? undefined : current));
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
                        setFolded((previous) => ({...previous, [group.key]: false}));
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
                        agent={agent}
                        session={session}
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
  /** The title being typed, or nothing while the row is not being renamed. */
  const [draft, setDraft] = useState<string>();
  const damaged = session.problem !== undefined;
  const chosen = session.id === agent.selectedId;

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
    session.waiting > 0 ? 'is-waiting' : '',
  ]
    .filter((part) => part.length > 0)
    .join(' ');

  /*
   * The second line: how big the conversation is and how long ago it moved.
   *
   * A row with only a title makes a rail of twelve rows indistinguishable from a rail of
   * twelve titles; the size says whether anything is in there and the time says which one
   * I was last in. A reply that failed says so here too, because a conversation that
   * died mid-answer otherwise looks exactly like one that finished.
   */
  const ending =
    session.lastTurn === 'failed'
      ? ' · failed'
      : session.lastTurn === 'aborted'
        ? ' · stopped'
        : '';
  const subtitle = damaged
    ? 'cannot be read'
    : `${String(session.messageCount)} ${session.messageCount === 1 ? 'message' : 'messages'} · ${when(session.updatedAt)}${ending}`;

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
          {session.running ? <span className="run-dot" aria-hidden="true" /> : null}
          <span className="session-text">
            {/* The name line carries the chip, so the second line keeps its width. */}
            <span className="session-line">
              <span className="session-title">{session.title}</span>
              {session.waiting > 0 ? (
                /*
                 * The signal the rail existed without: a card is a turn standing still,
                 * and one raised in a conversation you are not looking at is a question
                 * nobody hears.
                 */
                <span
                  className="chip-waiting"
                  title="A call is waiting for your answer"
                >
                  needs you
                </span>
              ) : null}
            </span>
            <span
              className="session-sub"
              title={new Date(session.updatedAt).toLocaleString()}
            >
              {subtitle}
            </span>
          </span>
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
      <RowMenu
        label={`Actions for ${session.title}`}
        items={[
          {
            text: 'Rename',
            onPick: () => {
              setDraft(session.title);
            },
          },
          {
            text: session.archived === true ? 'Put back in the rail' : 'Archive',
            onPick: () => {
              void agent.archiveSession(session.id, session.archived !== true);
            },
          },
          {
            text: 'Delete',
            danger: true,
            onPick: () => {
              void agent.removeSession(session.id);
            },
          },
        ]}
      />
    </li>
  );
}

/**
 * The ⋯ on a row, and the menu it opens.
 *
 * One component for both kinds of row: a conversation and a folder answer the same
 * question — what can I do with this — and two copies of the positioning arithmetic
 * would drift apart. The menu is fixed to the window rather than laid out inside the
 * row, because the rail is a scroller and a menu inside it is cut off at the bottom
 * exactly when it is opened on the last row of a long list.
 */
function RowMenu({
  label,
  items,
}: {
  label: string;
  items: Array<{text: string; onPick: () => void; danger?: boolean}>;
}) {
  const [at, setAt] = useState<{top: number; left: number}>();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  /*
   * Closed by Escape, a click, a resize or a scroll — and by nothing else.
   *
   * The listener used to close on *any* keydown, so the first Tab unmounted the menu it
   * had just been opened from, and every item behind `role="menuitem"` was reachable
   * only with a mouse. Escape closes and hands focus back to the `⋯`, which is where a
   * person looking at a closed menu expects to be.
   */
  useEffect(() => {
    if (at === undefined) {
      return;
    }
    const dismiss = (): void => {
      setAt(undefined);
      trigger.current?.focus();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        dismiss();
      }
    };
    window.addEventListener('click', dismiss);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('keydown', onKey);
    /* The first item takes focus, so the menu is usable the moment it opens. */
    menu.current?.querySelector('button')?.focus();
    return () => {
      window.removeEventListener('click', dismiss);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [at]);

  /* Arrows walk the items, Home and End go to the ends, Tab leaves. */
  const walk = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const entries = Array.from(
      event.currentTarget.querySelectorAll('button'),
    ) as HTMLButtonElement[];
    if (entries.length === 0) {
      return;
    }
    const index = entries.indexOf(document.activeElement as HTMLButtonElement);
    const step =
      event.key === 'ArrowDown'
        ? (index + 1) % entries.length
        : event.key === 'ArrowUp'
          ? (index <= 0 ? entries.length : index) - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? entries.length - 1
              : -1;
    if (step === -1) {
      return;
    }
    event.preventDefault();
    entries[step]?.focus();
  };

  return (
    <>
      <button
        type="button"
        className="row-more"
        ref={trigger}
        aria-haspopup="menu"
        aria-expanded={at !== undefined}
        aria-label={label}
        title="More"
        onClick={(event) => {
          event.stopPropagation();
          if (at !== undefined) {
            setAt(undefined);
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          const height = items.length * MENU_ROW + 8;
          const below = rect.bottom + 4;
          setAt({
            top:
              below + height > window.innerHeight
                ? Math.max(4, rect.top - height - 4)
                : below,
            left: Math.max(4, rect.right - MENU_WIDTH),
          });
        }}
        onKeyDown={(event) => {
          /* ArrowDown from the trigger opens onto the first item, as a menu should. */
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            event.currentTarget.click();
          }
        }}
      >
        ⋯
      </button>
      {at === undefined ? null : (
        <div
          className="row-menu"
          ref={menu}
          role="menu"
          aria-label={label}
          style={{top: at.top, left: at.left}}
          onKeyDown={walk}
        >
          {items.map((item) => (
            <button
              key={item.text}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={item.danger === true ? 'menu-danger' : undefined}
              onClick={() => {
                /*
                 * Focus goes back to the trigger before the action runs, so a menu
                 * item that does not open a field of its own leaves the person where
                 * they were rather than on a detached body. A rename input that mounts
                 * with `autoFocus` takes it back a moment later.
                 */
                trigger.current?.focus();
                setAt(undefined);
                item.onPick();
              }}
            >
              {item.text}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

/* The menu's own measurements, so flipping it above a row is arithmetic, not a guess. */
const MENU_ROW = 28;
const MENU_WIDTH = 168;

/**
 * When something happened, short enough for a rail row.
 *
 * Minutes and hours rather than a clock time, because the question a rail answers is
 * "which of these was I last in", and the difference between 14:02 and 14:07 is not the
 * answer. `Intl.RelativeTimeFormat` would say "2 hours ago" where the row has room for
 * "2h", and the full timestamp is in the sub-line's title for when it matters.
 */
function when(iso: string, now = Date.now()): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) {
    return '';
  }
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) {
    return 'just now';
  }
  if (minutes < 60) {
    return `${String(minutes)}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${String(hours)}h ago`;
  }
  const days = Math.floor(hours / 24);
  if (days < 30) {
    return `${String(days)}d ago`;
  }
  const months = Math.floor(days / 30);
  return months < 12
    ? `${String(months)}mo ago`
    : `${String(Math.floor(months / 12))}y ago`;
}
