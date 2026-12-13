import type {PendingGate, SessionEvent} from '@moss/core';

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
  onAnswer,
}: {
  events: SessionEvent[];
  gates: PendingGate[];
  live: {text: string; reasoning: string};
  /** Whether the turn behind this conversation is the canned one. */
  scripted: boolean;
  onAnswer: (callId: string, confirmed: boolean) => void;
}) {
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
    <div className="transcript">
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
