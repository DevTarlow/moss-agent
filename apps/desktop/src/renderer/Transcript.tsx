import {useLayoutEffect, useRef} from 'react';

import type {
  ModelStatus,
  PendingGate,
  ReferenceServer,
  SessionEvent,
} from '@moss/core';

import {copyText} from './copy';
import type {Live} from './useAgent';

/**
 * The conversation, drawn from the log.
 *
 * Every row here is one stored event, plus one row for text that is still
 * streaming. Nothing is grouped or summarised: a tool call and its result are two
 * facts with the same id, and the card is the `approval.requested` fact. A message
 * that never reached the log cannot be on screen, which is the property that makes
 * a reload trustworthy.
 */
export function Transcript({
  events,
  gates,
  live,
  scripted,
  model,
  start,
  onRetry,
  onOpenSettings,
  onAnswer,
}: {
  events: SessionEvent[];
  gates: PendingGate[];
  live: Live;
  /** Whether the turn behind this conversation is the canned one. */
  scripted: boolean;
  /** What the server said about itself, when it has been asked. */
  model?: ModelStatus;
  /** The server this app is built around, to start when nothing answered. */
  start?: ReferenceServer;
  onRetry: () => void;
  onOpenSettings: () => void;
  onAnswer: (callId: string, confirmed: boolean) => void;
}) {
  const pane = useRef<HTMLDivElement>(null);

  /*
   * The conversation follows its newest row, unless the person has scrolled up to
   * read something.
   *
   * Whether to follow is remembered from the person's own scrolling, not measured
   * when something arrives — that was the bug. A streamed paragraph grows the pane by
   * more than any slack there is between two renders, so "was it at the bottom" was
   * asked after the growth and answered no, and the pane stopped following exactly
   * while there was a stream worth following. A card is the exception and always
   * wins: a turn is waiting on that answer, and a card pushed below the fold is a
   * card nobody clicks.
   */
  const stick = useRef(true);
  const shownSession = useRef<string | undefined>(undefined);

  useLayoutEffect(() => {
    const node = pane.current;
    if (node === null) {
      return;
    }
    // Another conversation is not the same scroll position: it opens at its end.
    const sessionId = events[0]?.sessionId;
    if (sessionId !== shownSession.current) {
      shownSession.current = sessionId;
      stick.current = true;
    }
    if (stick.current || gates.length > 0) {
      node.scrollTop = node.scrollHeight;
    }
  });

  const results = new Map<
    string,
    Extract<SessionEvent, {type: 'tool.result'}>
  >();
  for (const event of events) {
    if (event.type === 'tool.result') {
      results.set(event.callId, event);
    }
  }
  const waiting = new Map(gates.map((gate) => [gate.callId, gate]));

  if (events.length === 0) {
    /*
     * The first window, when nothing is listening.
     *
     * This is the one moment a person has nothing to go on: the app starts no server
     * and downloads no model, so the useful thing to say is what to run and the line to
     * paste — not "ask for something", which is advice that assumes the missing half is
     * already there. It replaces the empty note rather than sitting beside it.
     */
    if (model !== undefined && !model.ok) {
      return (
        <div className="transcript">
          <div className="note note-first">
            <h3>No model server is answering</h3>
            <p>
              Moss Agent starts nothing and downloads no model: it sends each turn to
              a server you run, at <code>{model.url}</code>. Start one there — or
              point Settings at the one you already run — and press Test again.
            </p>
            {model.error === undefined ? null : (
              <p className="note-detail">
                <code>{model.error}</code>
              </p>
            )}
            {start === undefined ? null : (
              <>
                <p>
                  This is the setup the app is built around ({start.label}). Paste it
                  wherever your model files live:
                </p>
                <pre className="note-command">{start.command}</pre>
              </>
            )}
            <div className="note-actions">
              {start === undefined ? null : (
                <button
                  type="button"
                  className="button-quiet"
                  onClick={() => {
                    copyText(start.command);
                  }}
                >
                  Copy the command
                </button>
              )}
              <button type="button" className="button-primary" onClick={onRetry}>
                Test again
              </button>
              <button
                type="button"
                className="button-quiet"
                onClick={onOpenSettings}
              >
                Settings
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="transcript">
        <div className="note">
          <h3>Nothing said yet</h3>
          <p>
            {scripted
              ? 'Ask for something. This build runs a scripted turn, so the shape of an answer, a tool call and an approval card is real but the words are canned. Say “delete” to see a card, or “fail” to see a turn fail.'
              : 'Ask for something. The answer comes from the model server on your machine, so the first token arrives when that model has finished thinking.'}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="transcript"
      ref={pane}
      /*
       * The one place that decides whether the pane follows: the person's own hand. A
       * programmatic scroll fires this too, and lands within the slack, so following
       * stays on until somebody deliberately scrolls away.
       */
      onScroll={(event) => {
        const node = event.currentTarget;
        stick.current =
          node.scrollHeight - node.scrollTop - node.clientHeight < 80;
      }}
    >
      {/*
       * The one thing in this pane worth interrupting for. It changes when a card
       * appears and when it is answered, and never with the stream — the answer itself
       * is not a live region, because per-token updates would read it out a word at a
       * time.
       */}
      <p className="sr-only" role="status">
        {gates.length === 0
          ? ''
          : `${String(gates.length)} ${gates.length === 1 ? 'approval is' : 'approvals are'} waiting`}
      </p>
      {events.map((event) => {
        switch (event.type) {
          case 'user.message':
            return (
              <div className="row row-user" key={event.id}>
                <div className="bubble bubble-user">{event.text}</div>
              </div>
            );

          case 'assistant.message':
            return (
              <div className="row row-agent" key={event.id}>
                <div className="bubble bubble-agent">
                  {event.reasoning === undefined ? null : (
                    /*
                     * Folded, and left to the person's own click: this model thinks on
                     * every ordinary turn, so an open bubble would be a wall of working
                     * in front of the answer it produced. The line says what it cost
                     * instead of what it is doing, because by the time it is stored the
                     * thinking is over.
                     */
                    <details className="thinking">
                      <summary>{thoughtFor(event.reasoningMs)}</summary>
                      <p>{event.reasoning}</p>
                    </details>
                  )}
                  {event.text}
                </div>
              </div>
            );

          case 'tool.call': {
            const result = results.get(event.callId);
            const gate = waiting.get(event.callId);
            return (
              <div className="row row-tool" key={event.id}>
                <div className="tool">
                  <span className="tool-name">{event.tool}</span>
                  <span className="tool-args">{summarise(event.args)}</span>
                  {gate !== undefined ? (
                    <span className="tool-state tool-state-waiting">
                      waiting
                    </span>
                  ) : result === undefined ? (
                    <span className="tool-state">running</span>
                  ) : (
                    <span
                      className={
                        result.ok ? 'tool-state' : 'tool-state tool-state-no'
                      }
                    >
                      {result.ok ? 'ok' : 'refused'}
                    </span>
                  )}
                </div>
                {gate !== undefined ? (
                  <div className="card">
                    <p className="card-question">
                      {gate.hint ??
                        `${gate.tool} would change something in the Space.`}
                    </p>
                    {/*
                     * The change itself. A card that names a file and a verb asks
                     * somebody to approve something they cannot see, and this is the
                     * only undo there is. Both sides and the cost come from the call,
                     * labelled by whoever built it: the window only draws them.
                     */}
                    {gate.preview !== undefined ? (
                      <div className="card-preview">
                        {gate.preview.before === undefined ? null : (
                          <div className="card-side">
                            <span className="card-label">
                              {gate.preview.beforeLabel ?? 'now'}
                            </span>
                            <pre className="card-text">
                              {gate.preview.before}
                            </pre>
                          </div>
                        )}
                        {gate.preview.after === undefined ? null : (
                          <div className="card-side">
                            <span className="card-label">
                              {gate.preview.afterLabel ?? 'after'}
                            </span>
                            <pre className="card-text">{gate.preview.after}</pre>
                          </div>
                        )}
                        {gate.preview.note === undefined ? null : (
                          <p className="card-note">{gate.preview.note}</p>
                        )}
                      </div>
                    ) : null}
                    <div className="card-actions">
                      <button
                        type="button"
                        className="button-primary"
                        onClick={() => onAnswer(gate.callId, true)}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        className="button-quiet"
                        onClick={() => onAnswer(gate.callId, false)}
                      >
                        Decline
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          }

          case 'tool.result':
            return resultRow(event, event.result);

          case 'turn.failed':
            return (
              <div className="row row-status" key={event.id}>
                <span className="status-bad" role="alert">
                  {event.message}
                </span>
              </div>
            );

          case 'turn.aborted':
            return (
              <div className="row row-status" key={event.id}>
                <span className="status-quiet">Stopped.</span>
              </div>
            );

          case 'summary':
            return (
              <div className="row row-status" key={event.id}>
                <details className="summary">
                  <summary>
                    {event.replaced === undefined
                      ? 'Earlier messages were summarised to fit the window'
                      : `${String(event.replaced)} earlier messages were summarised to fit the window`}
                  </summary>
                  <p>{event.text}</p>
                </details>
              </div>
            );

          case 'approval.decided':
            return (
              <div className="row row-status" key={event.id}>
                <span className="status-quiet">
                  {event.confirmed ? 'Approved.' : 'Declined.'}
                </span>
              </div>
            );

          default:
            // session.created, turn.started and turn.completed are bookkeeping
            // the header and the card already say.
            return null;
        }
      })}

      {live.reasoning.length > 0 ? (
        <div className="row row-agent">
          <div className="bubble bubble-agent bubble-thinking">
            {/*
             * Folded while it happens too — the label is the whole thing on screen
             * until the answer starts. "Thinking" is present tense and only true until
             * the first word of the reply, when the bubble becomes the record of a
             * thought that is over.
             */}
            <details className="thinking">
              <summary>
                {live.text.length > 0 ? thoughtFor(live.thoughtMs) : 'Thinking'}
              </summary>
              <p>{live.reasoning}</p>
            </details>
          </div>
        </div>
      ) : null}

      {live.text.length > 0 ? (
        <div className="row row-agent">
          <div className="bubble bubble-agent streaming">{live.text}</div>
        </div>
      ) : null}
    </div>
  );
}

function resultRow(
  event: Extract<SessionEvent, {type: 'tool.result'}>,
  result: unknown,
) {
  const text =
    typeof result === 'string' ? result : JSON.stringify(result ?? '');
  const short = text.length > 220 ? `${text.slice(0, 217)}…` : text;
  return (
    <div className="row row-result" key={event.id}>
      <span className="result-text">
        {event.synthetic === true ? 'unanswered: ' : ''}
        {short}
      </span>
    </div>
  );
}

/** A one-line rendering of a call's arguments, for the tool row. */
function summarise(args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    const rendered =
      typeof value === 'string' ? value : JSON.stringify(value ?? '');
    parts.push(
      `${key}: ${rendered.length > 40 ? `${rendered.slice(0, 37)}…` : rendered}`,
    );
  }
  return parts.join('  ');
}

/**
 * What a folded thought says about itself.
 *
 * Past tense with the number it cost — "Thought for 12s" — because the person is
 * looking at an answer that is already there, and "thinking" in front of a finished
 * reply claims something that is not happening. A thought whose length was never
 * measured, which is every message written before the number was stored, says what it
 * can and no more.
 */
function thoughtFor(ms: number | undefined): string {
  if (ms === undefined) {
    return 'Thought';
  }
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) {
    return 'Thought for a moment';
  }
  if (seconds < 60) {
    return `Thought for ${String(seconds)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0
    ? `Thought for ${String(minutes)}m`
    : `Thought for ${String(minutes)}m ${String(rest)}s`;
}
