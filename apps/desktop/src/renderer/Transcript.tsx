import {useEffect, useRef} from 'react';

import type {
  ModelStatus,
  PendingGate,
  ReferenceServer,
  SessionEvent,
} from '@moss/core';

import {copyText} from './copy';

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
  live: {text: string; reasoning: string};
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
   * read something. A card is the exception: a turn is waiting on that answer, and a
   * card pushed below the fold is a card nobody clicks — which is what a taller card
   * did, since the pane had never scrolled itself at all.
   */
  useEffect(() => {
    const node = pane.current;
    if (node === null) {
      return;
    }
    const atBottom =
      node.scrollHeight - node.scrollTop - node.clientHeight < 80;
    if (atBottom || gates.length > 0) {
      node.scrollTop = node.scrollHeight;
    }
  }, [events.length, gates.length]);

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
    <div className="transcript" ref={pane}>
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
                  {event.reasoning !== undefined ? (
                    <details className="thinking">
                      <summary>thinking</summary>
                      <p>{event.reasoning}</p>
                    </details>
                  ) : null}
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
                <span className="status-bad">{event.message}</span>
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
            <details className="thinking" open>
              <summary>thinking</summary>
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
