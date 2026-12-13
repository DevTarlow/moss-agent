import {useState} from 'react';

/**
 * Where the person types.
 *
 * Enter sends and Shift+Enter breaks the line, which is what every chat window
 * does and the only keyboard behaviour worth teaching. While a turn is running the
 * send button becomes a stop button, because a model that loops needs a way out
 * that is not quitting the app.
 */
export function Composer({
  disabled,
  running,
  onSend,
  onStop,
}: {
  disabled: boolean;
  running: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
}) {
  const [text, setText] = useState('');

  const submit = (): void => {
    const value = text.trim();
    if (value.length === 0 || disabled) {
      return;
    }
    setText('');
    onSend(value);
  };

  return (
    <div className="composer">
      <textarea
        rows={2}
        value={text}
        disabled={disabled}
        placeholder={
          disabled
            ? 'Wait for the turn to finish, or stop it.'
            : 'Ask anything. Enter sends, Shift+Enter starts a line.'
        }
        aria-label="Message"
        onChange={(event) => {
          setText(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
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
