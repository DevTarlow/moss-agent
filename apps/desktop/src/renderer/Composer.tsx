import {useEffect, useMemo, useRef, useState} from 'react';

import type {BotProfile} from '@moss/core';

/**
 * Where the person types.
 *
 * Enter sends and Shift+Enter breaks the line. Typing `@` opens a lightweight
 * teammate mention menu (navigable by Arrow keys + Enter/Tab) for Team Rooms
 * and multi-bot mentions. While a turn is running, Enter/Steer sends a mid-turn
 * redirect without aborting the work in progress.
 */
export function Composer({
  running,
  planMode = false,
  mentionBots = [],
  pendingInsert,
  onTogglePlan,
  onSend,
  onSteer,
  onStop,
}: {
  running: boolean;
  planMode?: boolean;
  mentionBots?: readonly BotProfile[];
  pendingInsert?: {text: string; seq: number};
  onTogglePlan?: () => void;
  onSend: (text: string) => void;
  onSteer?: (text: string) => void;
  onStop: () => void;
}) {
  const [text, setText] = useState('');
  const [mentionIdx, setMentionIdx] = useState(0);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (pendingInsert === undefined || pendingInsert.text.length === 0) {
      return;
    }
    setText((prev) => {
      const sep = prev.length > 0 && !/\s$/u.test(prev) ? ' ' : '';
      return `${prev}${sep}${pendingInsert.text} `;
    });
    box.current?.focus();
  }, [pendingInsert]);

  useEffect(() => {
    const active = document.activeElement;
    if (active === null || active === document.body) {
      box.current?.focus();
    }
  }, [running]);

  const mentionMatch = useMemo(() => {
    if (mentionBots.length === 0) {
      return undefined;
    }
    const match = /(?:^|\s)@([a-z0-9_-]*)$/iu.exec(text);
    if (match === null) {
      return undefined;
    }
    const query = (match[1] ?? '').toLowerCase();
    const candidates = mentionBots.filter(
      (b) =>
        query.length === 0 ||
        b.name.toLowerCase().startsWith(query) ||
        b.id.toLowerCase().startsWith(query),
    );
    if (candidates.length === 0) {
      return undefined;
    }
    return {query, candidates};
  }, [mentionBots, text]);

  const insertMention = (bot: BotProfile): void => {
    setText((prev) => prev.replace(/@([a-z0-9_-]*)$/iu, `@${bot.name} `));
    setMentionIdx(0);
    box.current?.focus();
  };

  const submit = (): void => {
    const value = text.trim();
    if (value.length === 0) {
      return;
    }
    setText('');
    if (running) {
      onSteer?.(value);
      return;
    }
    onSend(value);
  };

  const activeMentionIdx =
    mentionMatch !== undefined
      ? mentionIdx % mentionMatch.candidates.length
      : 0;

  return (
    <div className="composer">
      <div className="composer-field">
        {mentionMatch !== undefined ? (
          <div
            className="mention-popup"
            id="mention-listbox"
            role="listbox"
            aria-label="Mention a bot"
          >
            {mentionMatch.candidates.map((bot, idx) => (
              <button
                key={bot.id}
                id={`mention-opt-${String(idx)}`}
                type="button"
                role="option"
                aria-selected={idx === activeMentionIdx}
                className={
                  idx === activeMentionIdx
                    ? 'mention-option is-active'
                    : 'mention-option'
                }
                onMouseDown={(event) => {
                  event.preventDefault();
                  insertMention(bot);
                }}
              >
                <span
                  className={`bot-dot bot-dot-xs bot-color-${bot.avatar.color}`}
                  aria-hidden="true"
                >
                  {bot.avatar.glyph}
                </span>
                <strong>{bot.name}</strong>
                {bot.role.length > 0 ? (
                  <span className="status-quiet">{bot.role}</span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}
        <div
          className="composer-box"
          /*
           * The box is padded and the textarea inside it is not, so the blank strip
           * around the draft is part of the control a person will click in. Only the
           * box's own padding takes the cursor; a press that landed on a button is
           * that button's.
           */
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              event.preventDefault();
              box.current?.focus();
            }
          }}
        >
          <textarea
            ref={box}
            rows={2}
            value={text}
            role={mentionBots.length > 0 ? 'combobox' : undefined}
            aria-expanded={
              mentionBots.length > 0 ? mentionMatch !== undefined : undefined
            }
            aria-controls={
              mentionMatch !== undefined ? 'mention-listbox' : undefined
            }
            aria-activedescendant={
              mentionMatch !== undefined
                ? `mention-opt-${String(activeMentionIdx)}`
                : undefined
            }
            aria-autocomplete={mentionBots.length > 0 ? 'list' : undefined}
            placeholder={
              running
                ? 'Send a follow-up to steer this turn, or press Stop.'
                : planMode
                  ? 'Plan mode (read-only). Enter sends, Shift+Enter starts a line.'
                  : mentionBots.length > 1
                    ? 'Ask anything, or @mention a teammate. Enter sends, Shift+Enter starts a line.'
                    : 'Ask anything. Enter sends, Shift+Enter starts a line.'
            }
            aria-label="Message"
            onChange={(event) => {
              setText(event.target.value);
              setMentionIdx(0);
            }}
            onKeyDown={(event) => {
              const composing =
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229;
              if (mentionMatch !== undefined) {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setMentionIdx(
                    (i) => (i + 1) % mentionMatch.candidates.length,
                  );
                  return;
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setMentionIdx(
                    (i) =>
                      (i - 1 + mentionMatch.candidates.length) %
                      mentionMatch.candidates.length,
                  );
                  return;
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                  if (composing) {
                    return;
                  }
                  const chosen =
                    mentionMatch.candidates[
                      mentionIdx % mentionMatch.candidates.length
                    ];
                  if (chosen !== undefined) {
                    event.preventDefault();
                    insertMention(chosen);
                    return;
                  }
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setText((prev) => prev.replace(/@([a-z0-9_-]*)$/iu, ''));
                  return;
                }
              }
              if (event.key === 'Enter' && !event.shiftKey) {
                if (composing) {
                  return;
                }
                if (
                  !running ||
                  (onSteer !== undefined && text.trim().length > 0)
                ) {
                  event.preventDefault();
                  submit();
                }
              }
            }}
          />
          <div className="composer-bar">
            {onTogglePlan === undefined ? null : (
              <button
                type="button"
                className={
                  planMode ? 'composer-toggle is-on' : 'composer-toggle'
                }
                aria-pressed={planMode}
                onClick={onTogglePlan}
                title="Read-only exploration: draft a plan before editing files"
              >
                Plan mode
              </button>
            )}
            <div className="composer-actions">
              {running ? (
                <>
                  {onSteer !== undefined && text.trim().length > 0 ? (
                    <button
                      type="button"
                      className="button-primary"
                      onClick={submit}
                    >
                      Steer
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="button-quiet"
                    onClick={onStop}
                  >
                    Stop
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="button-primary"
                  disabled={text.trim().length === 0}
                  onClick={submit}
                >
                  Send
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
