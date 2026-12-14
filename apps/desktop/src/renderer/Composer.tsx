import {useEffect, useRef, useState} from 'react';

/**
 * Where the person types.
 *
 * Enter sends and Shift+Enter breaks the line, which is what every chat window
 * does and the only keyboard behaviour worth teaching. While a turn is running the
 * send button becomes a stop button, because a model that loops needs a way out
 * that is not quitting the app.
 *
 * The box keeps the cursor. Sending used to disable it for the length of the turn,
 * which blurs it, and Stop is a button, so pressing that moved focus again — one
 * click back into the window per exchange, in a window built for going back and
 * forth. It stays typable while the turn runs (the next question can be written
 * during the answer) and takes the cursor back whenever the turn ends and nothing
 * else has been clicked.
 */
export function Composer({
  running,
  onSend,
  onStop,
}: {
  running: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
}) {
  const [text, setText] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);

  /*
   * Focus is given back only where it has been dropped: an element that was clicked
   * keeps it, because a rebuke of the person's clicking is worse than a cursor in the
   * wrong place. The body is where focus lands when the control that had it unmounts,
   * which is what happens to Send and to Stop.
   */
  useEffect(() => {
    const active = document.activeElement;
    if (active === null || active === document.body) {
      box.current?.focus();
    }
  }, [running]);

  const submit = (): void => {
    const value = text.trim();
    if (value.length === 0 || running) {
      return;
    }
    setText('');
    onSend(value);
  };

  return (
    <div className="composer">
      <textarea
        ref={box}
        rows={2}
        value={text}
        placeholder={
          running
            ? 'It is still answering. Enter sends when it finishes.'
            : 'Ask anything. Enter sends, Shift+Enter starts a line.'
        }
        aria-label="Message"
        onChange={(event) => {
          setText(event.target.value);
        }}
        onKeyDown={(event) => {
          /*
           * Enter sends, and while a turn is running it starts a line instead.
           *
           * `preventDefault` used to run before the start of `submit`, so during a turn
           * the key did nothing at all: no send, and no newline either. A text box that
           * silently eats Enter reads as a frozen window, which is a worse thing to
           * believe than a turn in progress.
           */
          if (event.key === 'Enter' && !event.shiftKey && !running) {
            event.preventDefault();
            submit();
          }
        }}
      />
      {running ? (
        <button type="button" className="button-quiet" onClick={onStop}>
          Stop
        </button>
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
  );
}
