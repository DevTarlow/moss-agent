import {useEffect, useRef, useState} from 'react';

/**
 * Where the person types.
 *
 * Enter sends and Shift+Enter breaks the line. While a turn is running, typing a
 * follow-up and pressing Enter (or Steer) redirects the active turn between steps
 * without throwing away the work it has already done, while Stop aborts it outright.
 * Plan mode toggles read-only exploration for the next turn.
 *
 * The box keeps the cursor: it stays typable while the turn runs and takes focus
 * back whenever the turn ends and focus was dropped to the body.
 */
export function Composer({
  running,
  planMode = false,
  onTogglePlan,
  onSend,
  onSteer,
  onStop,
}: {
  running: boolean;
  planMode?: boolean;
  onTogglePlan?: () => void;
  onSend: (text: string) => void;
  onSteer?: (text: string) => void;
  onStop: () => void;
}) {
  const [text, setText] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const active = document.activeElement;
    if (active === null || active === document.body) {
      box.current?.focus();
    }
  }, [running]);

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

  return (
    <div className="composer">
      <div className="composer-field">
        <textarea
          ref={box}
          rows={2}
          value={text}
          placeholder={
            running
              ? 'Send a follow-up to steer this turn, or press Stop.'
              : planMode
                ? 'Plan mode (read-only). Enter sends, Shift+Enter starts a line.'
                : 'Ask anything. Enter sends, Shift+Enter starts a line.'
          }
          aria-label="Message"
          onChange={(event) => {
            setText(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              if (!running || (onSteer !== undefined && text.trim().length > 0)) {
                event.preventDefault();
                submit();
              }
            }
          }}
        />
        {onTogglePlan === undefined ? null : (
          <div className="composer-bar">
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
          </div>
        )}
      </div>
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
            <button type="button" className="button-quiet" onClick={onStop}>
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
  );
}
