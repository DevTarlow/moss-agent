/**
 * The conversation on screen.
 *
 * Text is rendered as text, not as markup. The model's answer is untrusted input
 * — it can contain anything a web page can, because it may be quoting one — so
 * the renderer never turns it into HTML. Markdown arrives with its own pass in
 * the UI milestone, where it can be done with a renderer that escapes by
 * construction rather than by a regex somebody has to keep correct.
 */
import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';

import {readAttachedFiles} from '@marimo/protocol';
import type {
  CheckpointTurn,
  CheckpointUndo,
  PendingGate,
  TranscriptMessage,
} from '@marimo/protocol';

import {gateCopy} from '../gate-copy.js';
import {shouldFollow, shouldOfferJump} from '../scroll.js';
import {Copy, Markdown} from './Markdown.js';
import {ImageViewer, MessageFiles} from './MessageFiles.js';
import type {MessageSpace, PreviewTarget} from './MessageFiles.js';

import type {LiveToolCall, LiveTurn} from '../hooks/useAgent.js';

/** A call, collapsed to one line, with its result folded away behind it. */
function ToolCall({call}: {call: LiveToolCall}): React.JSX.Element {
  const summary =
    typeof call.args === 'object' && call.args !== null
      ? Object.values(call.args as Record<string, unknown>)
          .filter((value) => typeof value === 'string')
          .slice(0, 1)
          .join('')
      : '';

  return (
    <details
      className="call"
      data-state={call.ok === undefined ? 'running' : call.ok ? 'ok' : 'failed'}
    >
      <summary className="call-head">
        <span className="call-mark" aria-hidden="true">
          {call.ok === undefined ? '…' : call.ok ? '✓' : '✕'}
        </span>
        <code className="call-name">{call.tool}</code>
        {summary.length > 0 && <span className="call-args">{summary}</span>}
      </summary>
      {call.result !== undefined && (
        <pre className="call-result">{call.result}</pre>
      )}
      {call.screenshot !== undefined && (
        <img
          className="call-shot"
          src={call.screenshot}
          alt="What the bot saw on the screen"
          loading="lazy"
        />
      )}
    </details>
  );
}

/**
 * A gate, as a card.
 *
 * The card leads with what will happen — "Overwrite this existing file", "Run
 * this command in the workspace" — and then the exact thing it will happen to.
 * The tool's own hint is used only when it is a sentence a person can decide on;
 * ADK's boilerplate about FunctionResponse payloads is dropped, because the
 * person reading this is choosing an action, not an API call.
 */
function ApprovalCard({
  gate,
  onDecide,
}: {
  gate: PendingGate;
  onDecide: (callId: string, confirmed: boolean) => void;
}): React.JSX.Element {
  const waited = describeWait(gate.askedAt);
  const copy = gateCopy(gate);

  return (
    <div
      className="approval"
      role="group"
      aria-label={`Approve: ${copy.heading}`}
    >
      <div className="approval-head">
        <strong>{copy.heading}</strong>
      </div>
      <div className="approval-body">
        {copy.hint === undefined ? null : (
          <p className="approval-hint">{copy.hint}</p>
        )}
        {copy.primary === undefined ? null : (
          <pre className="approval-primary">{copy.primary}</pre>
        )}
        {copy.note === undefined ? null : (
          <p className="approval-note">{copy.note}</p>
        )}
        {copy.detail === undefined ? null : (
          <details className="approval-detail">
            <summary>{copy.detailLabel ?? 'Show the details'}</summary>
            <pre>{copy.detail}</pre>
          </details>
        )}
      </div>
      <div className="approval-foot">
        <span className="approval-waited">waiting {waited}</span>
        <button
          type="button"
          className="button button-quiet"
          onClick={() => {
            onDecide(gate.callId, false);
          }}
        >
          Deny
        </button>
        <button
          type="button"
          className="button button-primary"
          onClick={() => {
            onDecide(gate.callId, true);
          }}
        >
          Approve
        </button>
      </div>
    </div>
  );
}

/**
 * The model's private working, folded away behind one quiet line.
 *
 * A reasoning model streams its thinking on its own channel before it says
 * anything, and until now the window threw that channel away: the answer arrived
 * with a reasoning block stored beside it in the log but no way to read it. What
 * the model worked out is worth reading — most of the "why did it do that" in a
 * long turn is answered there — but it is not the answer, so it is collapsed by
 * default and never styled like one.
 *
 * The line is the control rather than a label beside one, and it says which
 * tense it is in. A live turn pulses three dots and says "Thinking", because
 * that is what is happening. A finished answer says "Thought for 8s" and keeps
 * no dots at all: the old static row of them sat above finished replies looking
 * exactly like the working indicator, so the window appeared to still be busy
 * over an answer that had arrived. Clicking either opens the same text, which is
 * the whole point of keeping it.
 *
 * The visible words are the button's name and are not swapped for a second
 * "Show…/Hide…" label: a control whose accessible name contains what it draws
 * is the one voice commands and screen readers agree on, and `aria-expanded`
 * already says whether the thought is open.
 */
function Thought({
  text,
  ms,
  running = false,
}: {
  text: string;
  /** How long the thought took, when the turn recorded it. */
  ms?: number;
  running?: boolean;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const took = ms === undefined ? null : describeThought(ms);
  return (
    <div className="thought">
      <button
        type="button"
        className="thought-toggle"
        aria-expanded={open}
        onClick={() => {
          setOpen((value) => !value);
        }}
      >
        {running ? (
          <span className="thinking" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
        ) : (
          <span className="thought-chevron" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
        )}
        {running
          ? 'Thinking'
          : took === null
            ? 'Thought'
            : `Thought for ${took}`}
      </button>
      {open && (
        <div className="bubble bubble-thought">
          <Markdown text={text} />
        </div>
      )}
    </div>
  );
}

function Message({
  message,
  space,
  onPreview,
  onFeedback,
  onSpeak,
  onStopSpeaking,
  speakingId,
  checkpoint,
  onUndo,
}: {
  message: TranscriptMessage;
  /** The Space a user's attached pictures are read from. */
  space: MessageSpace | null;
  onPreview: (target: PreviewTarget) => void;
  onFeedback?: (
    message: TranscriptMessage,
    correction?: string,
  ) => Promise<boolean>;
  /** Speak this answer on demand; absent when the surface cannot play audio. */
  onSpeak?: (message: TranscriptMessage) => void;
  onStopSpeaking?: () => void;
  /** The id of the message currently being spoken, for its Stop label. */
  speakingId?: string | null;
  /** The checkpoint of the turn this message ends, when it has one. */
  checkpoint?: CheckpointTurn;
  onUndo?: (turnId: string) => Promise<CheckpointUndo | null>;
}): React.JSX.Element {
  /**
   * Whether the correction box is open, and what has been typed into it.
   *
   * Local to the message rather than lifted: two answers on screen can be judged
   * at once in principle, and a single piece of state in the transcript would
   * make opening the second close the first.
   */
  const [correcting, setCorrecting] = useState(false);
  const [correction, setCorrection] = useState('');
  /*
   * Stored, not just remembered. The old state started at false on every mount,
   * so reopening a conversation offered to note an answer that had already been
   * noted — and the second note was a second entry about one turn. The message is
   * keyed by its id, so a refresh reuses this component: the local flag covers
   * the click, and `markedWrong` covers a mark that arrived from another surface
   * — the pet shares the conversation, and its note is the same note.
   */
  const [notedHere, setNotedHere] = useState(false);
  const noted = notedHere || message.markedWrong === true;

  /*
   * What a compaction wrote, in place of the messages it replaced. Drawn as its
   * own thing rather than as a user's bubble — the words are the model's, and the
   * role is the user's only because that is how the provider is sent it — and it
   * says where the messages went, because "fewer messages than I wrote" is the
   * one thing about compaction that reads as loss.
   */
  if (message.compacted !== undefined) {
    return (
      <article className="message message-compacted">
        <div className="compacted-head">
          <span className="compacted-label">Compacted history</span>
          <Copy text={message.text} what="summary" />
        </div>
        <p className="compacted-note">
          {message.compacted === 1
            ? 'One earlier message was replaced by this summary.'
            : `${String(message.compacted)} earlier messages were replaced by this summary.`}{' '}
          They are still in this conversation&rsquo;s file — the bot is simply
          not sent them any more.
        </p>
        <div className="bubble bubble-answer">
          <Markdown text={message.text} />
        </div>
      </article>
    );
  }

  return (
    <article className={`message message-${message.role}`}>
      {message.toolCalls !== undefined && message.toolCalls.length > 0 && (
        <div className="calls">
          {message.toolCalls.map((call) => (
            <ToolCall key={call.callId} call={call} />
          ))}
        </div>
      )}
      {/*
        Above the answer, because that is the order it was produced in: the
        model thought, then said something. Only an answer has thinking; the
        user's own message is not a model's reasoning.
      */}
      {message.role === 'assistant' &&
        message.reasoning !== undefined &&
        message.reasoning.length > 0 && (
          <Thought text={message.reasoning} ms={message.reasoningMs} />
        )}
      {message.text.length > 0 &&
        (message.role === 'assistant' ? (
          <div className="bubble bubble-answer">
            <Markdown text={message.text} />
            <div className="bubble-actions">
              <Copy text={message.text} what="answer" />
              {onSpeak !== undefined && (
                <button
                  type="button"
                  className="button button-quiet bubble-speak"
                  onClick={() => {
                    const key = message.invocationId ?? message.id;
                    if (speakingId === key) {
                      onStopSpeaking?.();
                    } else {
                      onSpeak(message);
                    }
                  }}
                >
                  {speakingId === (message.invocationId ?? message.id)
                    ? 'Stop'
                    : 'Speak'}
                </button>
              )}
              {/*
               * The one place the user can say an answer was wrong. Offered only
               * on a stored message and never on the live one: a turn still
               * arriving is not one to judge, and the live bubble is not yet the
               * message this note would be filed under.
               */}
              {onFeedback !== undefined && !noted && (
                <button
                  type="button"
                  className="button button-quiet bubble-note"
                  onClick={() => {
                    setCorrecting((open) => !open);
                  }}
                >
                  Not quite
                </button>
              )}
              {noted && (
                <span className="bubble-noted" role="status">
                  Noted
                </span>
              )}
            </div>
            {checkpoint !== undefined && (
              <CheckpointRow
                checkpoint={checkpoint}
                {...(onUndo === undefined ? {} : {onUndo})}
              />
            )}
            {correcting && onFeedback !== undefined && (
              <form
                className="bubble-correction"
                onSubmit={(event) => {
                  event.preventDefault();
                  void onFeedback(message, correction).then((ok) => {
                    if (ok) {
                      setNotedHere(true);
                      setCorrecting(false);
                      setCorrection('');
                    }
                  });
                }}
              >
                <label htmlFor={`correction-${message.id}`}>
                  What was wrong, or what is right instead?
                </label>
                <div className="bubble-correction-row">
                  <input
                    id={`correction-${message.id}`}
                    type="text"
                    value={correction}
                    maxLength={400}
                    placeholder="Optional — the bot will read this next time"
                    onChange={(event) => {
                      setCorrection(event.target.value);
                    }}
                  />
                  <button
                    type="submit"
                    className="button button-primary button-small"
                  >
                    Send
                  </button>
                  <button
                    type="button"
                    className="button button-quiet button-small"
                    onClick={() => {
                      setCorrecting(false);
                    }}
                  >
                    Never mind
                  </button>
                </div>
              </form>
            )}
          </div>
        ) : (
          <UserWords text={message.text} space={space} onPreview={onPreview} />
        ))}
      {message.error !== undefined && message.error.length > 0 && (
        <p className="message-error">{message.error}</p>
      )}
    </article>
  );
}

/**
 * The user's own message: their words, then the files they attached.
 *
 * The files are drawn outside the bubble rather than inside it, because the
 * bubble's fill is the accent and a picture framed in accent reads as a
 * decoration of the words rather than as the thing the message is about. A
 * message that is only files has no bubble at all, which is what it should look
 * like: the picture is the message.
 */
function CheckpointRow({
  checkpoint,
  onUndo,
}: {
  checkpoint: CheckpointTurn;
  onUndo?: (turnId: string) => Promise<CheckpointUndo | null>;
}): React.JSX.Element {
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const files = checkpoint.files.length;
  const filesLabel = files === 1 ? '1 file' : `${String(files)} files`;
  const changed =
    files > 0
      ? `Changed ${filesLabel}${checkpoint.ranCommand ? ', and a command ran' : ''}.`
      : checkpoint.ranCommand
        ? 'A command ran.'
        : '';

  if (note !== null) {
    return (
      <div className="bubble-checkpoint" role="status">
        {note}
      </div>
    );
  }

  if (!checkpoint.canUndo || onUndo === undefined || files === 0) {
    return (
      <div className="bubble-checkpoint">
        {changed}
        {files > 0 && !checkpoint.canUndo
          ? checkpoint.skipped === 'too-large'
            ? ' A file was too large to copy, so this turn cannot be put back.'
            : ' The copies are gone, so it cannot be put back.'
          : ''}
      </div>
    );
  }

  const undo = async (): Promise<void> => {
    setWorking(true);
    try {
      const result = await onUndo(checkpoint.turnId);
      if (result === null) {
        return;
      }
      const restored =
        result.restored.length === 0
          ? 'Nothing was put back'
          : result.restored.length === 1
            ? 'Put back 1 file'
            : `Put back ${String(result.restored.length)} files`;
      const skipped =
        result.skipped.length === 0
          ? ''
          : `; ${String(result.skipped.length)} had changed since and ${
              result.skipped.length === 1 ? 'was' : 'were'
            } left alone`;
      setNote(
        `${restored}${skipped}.${
          result.ranCommand
            ? ' A command ran in that turn, so anything it wrote is still there.'
            : ''
        }`,
      );
    } finally {
      setWorking(false);
      setConfirming(false);
    }
  };

  return (
    <div className="bubble-checkpoint">
      {changed}
      {confirming ? (
        <span className="bubble-checkpoint-ask">
          Put {filesLabel} back?
          <button
            type="button"
            className="button button-quiet"
            disabled={working}
            onClick={() => {
              void undo();
            }}
          >
            {working ? 'Restoring…' : 'Restore'}
          </button>
          <button
            type="button"
            className="button button-quiet"
            disabled={working}
            onClick={() => {
              setConfirming(false);
            }}
          >
            Cancel
          </button>
        </span>
      ) : (
        <button
          type="button"
          className="button button-quiet"
          onClick={() => {
            setConfirming(true);
          }}
        >
          Undo
        </button>
      )}
    </div>
  );
}

function UserWords({
  text,
  space,
  onPreview,
}: {
  text: string;
  space: MessageSpace | null;
  onPreview: (target: PreviewTarget) => void;
}): React.JSX.Element {
  /*
   * The block the composer appended is not shown as text: it is the same list
   * the files below are drawn from, and printing both would show every attached
   * picture twice — once as its name and once as itself.
   */
  const {body, files} = readAttachedFiles(text);
  return (
    <>
      {body.length > 0 && <div className="bubble">{body}</div>}
      <MessageFiles files={files} space={space} onPreview={onPreview} />
    </>
  );
}

export function Transcript({
  messages,
  outbox,
  live,
  pending,
  space,
  onDecide,
  onFeedback,
  onSpeak,
  onStopSpeaking,
  speakingId,
  busy,
  checkpoints,
  onUndoCheckpoints,
}: {
  messages: TranscriptMessage[];
  /**
   * The user's words while they are sent but not yet read back from the
   * conversation. Drawn in the position the stored copy will take, so the turn
   * ending does not move it.
   */
  outbox: string | null;
  live: LiveTurn | null;
  pending: PendingGate[];
  /**
   * The conversation a user's attached pictures are read from.
   *
   * Null before a conversation is open, which draws an attachment's name rather
   * than a picture: there is no Space to resolve a path against yet.
   */
  space: MessageSpace | null;
  onDecide: (callId: string, confirmed: boolean) => void;
  /**
   * Records that an answer was wrong. Absent in a caller with nowhere to put it.
   *
   * Optional rather than required because the transcript is also drawn in tests
   * and in states where the agent is not answering — and a prop the component
   * cannot do without would make every one of those carry a stub.
   */
  onFeedback?: (
    message: TranscriptMessage,
    correction?: string,
  ) => Promise<boolean>;
  /** Speak one assistant answer on demand, and stop the one playing. */
  onSpeak?: (message: TranscriptMessage) => void;
  onStopSpeaking?: () => void;
  speakingId?: string | null;
  busy: boolean;
  /**
   * The turns of this conversation whose file changes can be put back.
   *
   * Absent in a caller with no checkpoint store (a preview, a test): the
   * transcript then draws no Undo row rather than one that cannot work.
   */
  checkpoints?: readonly CheckpointTurn[];
  onUndoCheckpoints?: (turnId: string) => Promise<CheckpointUndo | null>;
}): React.JSX.Element {
  const empty =
    messages.length === 0 &&
    outbox === null &&
    live === null &&
    pending.length === 0;

  const view = useRef<HTMLDivElement>(null);
  const [jumpable, setJumpable] = useState(false);
  /*
   * The picture open in the larger view, if any.
   *
   * One piece of state for the whole transcript rather than one per picture:
   * only one can be open, and the viewer's focus handling belongs to a single
   * dialog rather than to a copy inside every thumbnail.
   */
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  /*
   * Stable, so the viewer's own effect — which restores focus when it closes —
   * does not re-run on every transcript render while a picture is open.
   */
  const closePreview = useCallback(() => {
    setPreview(null);
  }, []);
  /*
   * Whether to follow is decided from the geometry *before* the new content
   * arrived, which is why it is a ref rather than a comparison made after the
   * render: by then the element is already taller and the view looks further from
   * the bottom than the user left it.
   */
  const follow = useRef(true);

  const onScroll = (): void => {
    const element = view.current;
    if (element === null) {
      return;
    }
    const geometry = {
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    };
    follow.current = shouldFollow(geometry);
    setJumpable(shouldOfferJump(geometry));
  };

  /*
   * Runs before the browser paints, so streamed text never appears a frame late
   * and then jumps. A `useEffect` here would show the new text at the old scroll
   * position first, which reads as a stutter on every token.
   */
  useLayoutEffect(() => {
    const element = view.current;
    if (element === null || !follow.current) {
      return;
    }
    element.scrollTop = element.scrollHeight;
    setJumpable(false);
  });

  /*
   * A new conversation starts at the bottom, whatever the last one was doing.
   * Keyed on emptiness rather than on the messages themselves, so arriving text
   * does not re-run it and fight the follow rule above.
   */
  const blank = messages.length === 0 && outbox === null && live === null;
  useEffect(() => {
    follow.current = true;
    setJumpable(false);
    const element = view.current;
    if (element !== null) {
      element.scrollTop = element.scrollHeight;
    }
  }, [blank]);

  /*
   * The Undo row belongs under the last message of a turn, not under every
   * message it wrote: a turn that called three tools has several assistant
   * messages, and three rows offering one undo would read as three actions.
   */
  const checkpointsByTurn = new Map(
    (checkpoints ?? []).map((turn) => [turn.turnId, turn]),
  );
  const lastMessageOfTurn = new Map<string, string>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message?.invocationId === undefined ||
      lastMessageOfTurn.has(message.invocationId)
    ) {
      continue;
    }
    lastMessageOfTurn.set(message.invocationId, message.id);
  }

  return (
    <div className="transcript-wrap">
      <div
        className="transcript"
        role="log"
        aria-live="polite"
        aria-label="Conversation"
        ref={view}
        onScroll={onScroll}
      >
        {empty && (
          <div className="empty">
            <img className="empty-mark" src="./marimo-logo.png" alt="" />
            <h2>Say something to Marimo Bot</h2>
            <p>
              It can read and write files in the space you chose, and use
              whatever else you have switched on — it asks before running a
              command or replacing a file that is already there.
            </p>
          </div>
        )}

        {messages.map((message) => {
          const turnId = message.invocationId;
          const checkpoint =
            turnId !== undefined && lastMessageOfTurn.get(turnId) === message.id
              ? checkpointsByTurn.get(turnId)
              : undefined;
          return (
            <Message
              key={message.id}
              message={message}
              space={space}
              onPreview={setPreview}
              {...(onFeedback === undefined ? {} : {onFeedback})}
              {...(onSpeak === undefined ? {} : {onSpeak})}
              {...(onStopSpeaking === undefined ? {} : {onStopSpeaking})}
              {...(speakingId === undefined ? {} : {speakingId})}
              {...(checkpoint === undefined ? {} : {checkpoint})}
              {...(onUndoCheckpoints === undefined
                ? {}
                : {onUndo: onUndoCheckpoints})}
            />
          );
        })}

        {outbox !== null && (
          <article className="message message-user">
            <UserWords text={outbox} space={space} onPreview={setPreview} />
          </article>
        )}

        {live !== null && (
          <article className="message message-assistant">
            {live.toolCalls.length > 0 && (
              <div className="calls">
                {live.toolCalls.map((call) => (
                  <ToolCall key={call.callId} call={call} />
                ))}
              </div>
            )}
            {/*
              The reasoning as it arrives, behind the same control the stored
              answer will carry. While the model is still working and has not
              said anything yet, the dots inside it are the working indicator,
              so the separate bubble after it is only needed when there is no
              thinking to hang them on.
            */}
            {live.reasoning.length > 0 && (
              <Thought
                key={live.messageId}
                text={live.reasoning}
                running={live.running}
              />
            )}
            {live.text.length > 0 && (
              <div className="bubble bubble-answer">
                <Markdown text={live.text} />
              </div>
            )}
            {live.running &&
              live.text.length === 0 &&
              live.reasoning.length === 0 && (
                <div className="bubble thinking" aria-label="Working">
                  <span />
                  <span />
                  <span />
                </div>
              )}
          </article>
        )}

        {pending.map((gate) => (
          <ApprovalCard key={gate.callId} gate={gate} onDecide={onDecide} />
        ))}

        {/*
        The turn is on its way but has not streamed its first event, so there is
        no live copy to hang the dots on yet. The same dots in the same shape as
        the live article's, because waiting is one thing and should look like
        one — the paragraph that used to be here could not draw at all, since
        `busy` was defined as a live turn running and this branch requires none.
      */}
        {busy && pending.length === 0 && live === null && (
          <article className="message message-assistant">
            <div className="bubble thinking" aria-label="Working">
              <span />
              <span />
              <span />
            </div>
          </article>
        )}
      </div>

      {/*
        Offered only once somebody has clearly stopped following. A button that
        appeared the moment they scrolled a line would flicker in and out while
        they read, which is worse than not offering one.
      */}
      {jumpable && (
        <button
          type="button"
          className="jump"
          onClick={() => {
            const element = view.current;
            if (element !== null) {
              element.scrollTop = element.scrollHeight;
            }
            follow.current = true;
            setJumpable(false);
          }}
        >
          Jump to latest
        </button>
      )}

      {/*
        The larger view of an attached picture, outside the scroll container so
        the transcript behind it stays exactly where it was and comes back
        unchanged when the dialog closes.
      */}
      <ImageViewer target={preview} onClose={closePreview} />
    </div>
  );
}

/**
 * How long the model thought, in the roughest useful unit.
 *
 * The question is "was that eight seconds or three minutes", not "how many
 * milliseconds": a thought below a second reads as "a moment" because a figure
 * there would be noise, and past a minute the seconds are kept beside it only
 * when they are not zero.
 */
function describeThought(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 1) {
    return 'a moment';
  }
  if (seconds < 60) {
    return `${String(seconds)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0
    ? `${String(minutes)}m`
    : `${String(minutes)}m ${String(rest)}s`;
}

/**
 * How long a card has waited, in the roughest useful unit.
 *
 * Rough on purpose: the question a person is asking is "did I leave this
 * overnight", not "how many seconds".
 */
function describeWait(askedAt: string): string {
  const then = Date.parse(askedAt);
  if (!Number.isFinite(then)) {
    return 'a moment';
  }
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) {
    return 'a moment';
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'}`;
}
