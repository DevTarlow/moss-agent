import {memo, useState} from 'react';

import type {SessionSummary} from '@moss/core';

import {RowMenu} from './RowMenu';
import {copyText} from './copy';
import {when} from './format';
import type {Agent} from './useAgent';

/**
 * One conversation, with the three verbs it has besides being talked to.
 *
 * The row is a button and the actions are a menu, which is a shape forced by the
 * markup: a menu button nested inside the button that opens the conversation is
 * invalid, and would swallow the click that opens it. Renaming happens in the row
 * itself — an input in place of the title — because a dialog for one line of text is
 * heavier than the thing it edits.
 */
/** What a row can do, gathered once so a row can be memoised on something stable. */
interface RowActions {
  open: Agent['open'];
  renameSession: Agent['renameSession'];
  archiveSession: Agent['archiveSession'];
  removeSession: Agent['removeSession'];
}

/**
 * One conversation's row.
 *
 * `memo` and narrow props rather than the `agent` object, because `agent` is a new
 * object on every render of the window and every render of the window used to arrive
 * with a streamed token: a rail of forty rows re-rendered forty times per token, and
 * each of those renders re-formatted a date through `Intl`. A row now re-renders when
 * its own summary changes, when it becomes or stops being the row on screen, or never.
 */
const SessionRow = memo(function SessionRow({
  session,
  chosen,
  tabbable,
  actions,
}: {
  session: SessionSummary;
  chosen: boolean;
  /** Whether this is the rail's one tab stop. See the roving tabindex in Rail.tsx. */
  tabbable: boolean;
  actions: RowActions;
}) {
  /** The title being typed, or nothing while the row is not being renamed. */
  const [draft, setDraft] = useState<string>();
  const damaged = session.problem !== undefined;

  const commit = (): void => {
    const wanted = draft?.trim() ?? '';
    setDraft(undefined);
    if (wanted.length > 0 && wanted !== session.title) {
      void actions.renameSession(session.id, wanted);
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
          data-session={session.id}
          tabIndex={tabbable ? 0 : -1}
          aria-current={chosen ? 'page' : undefined}
          /* The row is where a complaint is, because opening it is what explains it. */
          title={session.problem ?? session.title}
          onClick={() => {
            void actions.open(session.id);
          }}
        >
          {session.running ? (
            <span className="run-dot" aria-hidden="true" />
          ) : null}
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
              if (
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229
              ) {
                return;
              }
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
        tabbable={false}
        items={[
          {
            text: 'Copy session ID',
            onPick: () => {
              copyText(session.id);
            },
          },
          {
            text: 'Rename',
            onPick: () => {
              setDraft(session.title);
            },
          },
          {
            text:
              session.archived === true ? 'Put back in the rail' : 'Archive',
            onPick: () => {
              void actions.archiveSession(
                session.id,
                session.archived !== true,
              );
            },
          },
          {
            text: 'Delete',
            danger: true,
            onPick: () => {
              void actions.removeSession(session.id);
            },
          },
        ]}
      />
    </li>
  );
});

export {SessionRow};
export type {RowActions};
