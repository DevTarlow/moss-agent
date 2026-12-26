import {
  Fragment,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import type {
  BotProfile,
  ModelStatus,
  PendingGate,
  QuestionRequested,
  ReferenceServer,
  RestoreResult,
  SessionEvent,
} from '@moss/core';

import {CopyButton} from './CopyButton';
import {
  clipResult,
  clockTime,
  dayKey,
  dayLabel,
  moment,
  resultText,
  summarise,
  thoughtFor,
} from './format';
import {RefreshIcon} from './icons';
import {Prose} from './prose';
import type {Live} from './useAgent';

/**
 * The rows that carry a time.
 *
 * What the person said, what the model said, what it ran, and how the turn ended — the
 * four things somebody scrolls back through a conversation to find. Not the result row:
 * that is the second half of the call above it, milliseconds later, and two clocks under
 * one call is the same fact told twice.
 */
const STAMPED = new Set<SessionEvent['type']>([
  'user.message',
  'assistant.message',
  'tool.call',
  'turn.failed',
  'turn.aborted',
]);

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
  questions = [],
  bots = [],
  interrupted = false,
  live,
  scripted,
  model,
  start,
  running = false,
  onRetry,
  onOpenSettings,
  onAnswer,
  onAnswerQuestion,
  onOpenSession,
  onRunAgain,
  onUndo,
  onResumeInterrupted,
  onDismissInterrupted,
}: {
  events: SessionEvent[];
  gates: PendingGate[];
  questions?: QuestionRequested[];
  bots?: readonly BotProfile[];
  /** True when the newest turn was interrupted by an unclean exit. */
  interrupted?: boolean;
  live: Live;
  /** Whether the turn behind this conversation is the canned one. */
  scripted: boolean;
  /** What the server said about itself, when it has been asked. */
  model?: ModelStatus;
  /** The server this app is built around, to start when nothing answered. */
  start?: ReferenceServer;
  /** Whether a turn is in flight, which is when the newest message cannot be re-run. */
  running?: boolean;
  onRetry: () => void;
  onOpenSettings: () => void;
  onAnswer: (callId: string, confirmed: boolean) => void;
  onAnswerQuestion?: (callId: string, answer: string) => void;
  onOpenSession?: (sessionId: string) => void;
  /** Runs the newest message again, by sending it once more. */
  onRunAgain?: (text: string) => void;
  onUndo?: (checkpointId: string, force?: boolean) => Promise<RestoreResult>;
  onResumeInterrupted?: () => void;
  onDismissInterrupted?: () => void;
}) {
  const pane = useRef<HTMLDivElement>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [driftConfirm, setDriftConfirm] = useState<{
    checkpointId: string;
    message: string;
  }>();
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, string>>(
    {},
  );
  const botsById = useMemo(
    () => new Map(bots.map((bot) => [bot.id, bot])),
    [bots],
  );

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
  const frame = useRef<number | undefined>(undefined);
  const seen = useRef({
    events: events.length,
    gates: gates.length,
    questions: questions.length,
    interrupted,
  });

  /*
   * One layout read per frame while the answer streams; immediately when the log moves.
   *
   * Reading `scrollHeight` after a mutation forces the browser to lay the pane out again,
   * and this effect runs after every render — and a render used to arrive with every
   * streamed token, so an answer of a thousand tokens asked for a thousand layouts on top
   * of the thousand React had already done.
   *
   * A newly arrived message, approval card, question, or interrupted notice scrolls once
   * immediately so it is visible when it appears, without locking the scroll position:
   * once present, users can freely scroll up to read earlier context before approving.
   */
  useLayoutEffect(() => {
    const node = pane.current;
    if (node === null) {
      return;
    }
    // Another conversation is not the same scroll position: it opens at its end.
    const sessionId = events[0]?.sessionId;
    const sessionChanged = sessionId !== shownSession.current;
    if (sessionChanged) {
      shownSession.current = sessionId;
      stick.current = true;
      setShowScrollBottom(false);
    }
    const newGate = gates.length > seen.current.gates;
    const newQuestion = questions.length > seen.current.questions;
    const newInterrupted = interrupted && !seen.current.interrupted;
    const moved =
      seen.current.events !== events.length ||
      newGate ||
      newQuestion ||
      newInterrupted;
    seen.current = {
      events: events.length,
      gates: gates.length,
      questions: questions.length,
      interrupted,
    };

    const follow =
      sessionChanged ||
      newGate ||
      newQuestion ||
      newInterrupted ||
      stick.current;
    if (!follow) {
      return;
    }
    if (moved || sessionChanged) {
      /* Now, and whatever was queued for this frame is superseded by it. */
      if (frame.current !== undefined) {
        cancelAnimationFrame(frame.current);
        frame.current = undefined;
      }
      node.scrollTop = node.scrollHeight;
      stick.current = true;
      setShowScrollBottom(false);
      return;
    }
    if (frame.current !== undefined) {
      return;
    }
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      const paneNode = pane.current;
      if (paneNode !== null) {
        paneNode.scrollTop = paneNode.scrollHeight;
      }
    });
  });

  useEffect(() => {
    return () => {
      if (frame.current !== undefined) {
        cancelAnimationFrame(frame.current);
      }
    };
  }, []);

  /*
   * Two lookups, rebuilt when the log changes rather than when the stream does.
   *
   * These were rebuilt on every render, and every render used to arrive with a token:
   * a pass over the whole conversation, plus a `JSON.stringify` of every tool result on
   * the way through, hundreds of times per answer. They are made of `events` and
   * `gates`, so they are memoised on exactly those.
   */
  const results = useMemo(() => {
    const found = new Map<
      string,
      Extract<SessionEvent, {type: 'tool.result'}>
    >();
    for (const event of events) {
      if (event.type === 'tool.result') {
        found.set(event.callId, event);
      }
    }
    return found;
  }, [events]);
  const waiting = useMemo(
    () => new Map(gates.map((gate) => [gate.callId, gate])),
    [gates],
  );
  /*
   * Which results already have a call row to live in.
   *
   * A result is the second half of the call above it, and it used to be drawn as its own
   * row: eight fetches were sixteen lines of noise between the question and the answer.
   * The pair is one row now, and this set is what keeps a result with no call — the
   * synthetic "this call was never answered" result — from disappearing with it.
   */
  const calls = useMemo(() => {
    const found = new Set<string>();
    for (const event of events) {
      if (event.type === 'tool.call') {
        found.add(event.callId);
      }
    }
    return found;
  }, [events]);
  const checkpointsByCall = useMemo(() => {
    const map = new Map<
      string,
      Extract<SessionEvent, {type: 'checkpoint.created'}>
    >();
    for (const event of events) {
      if (event.type === 'checkpoint.created') {
        map.set(event.callId, event);
      }
    }
    return map;
  }, [events]);
  const revertedCheckpoints = useMemo(() => {
    const set = new Set<string>();
    for (const event of events) {
      if (event.type === 'checkpoint.reverted') {
        set.add(event.checkpointId);
      }
    }
    return set;
  }, [events]);
  /*
   * Which rows open a day.
   *
   * The day is named once, over the first message of it, rather than on every message: a
   * clock time repeated forty times with a date it never states is a conversation you
   * cannot date. Built from the log, so it is rebuilt when the log grows and not when the
   * answer streams — the heading's *wording*, "Today", is worked out at render instead,
   * because that is a fact about the clock on the wall rather than about the log.
   */
  const dayOpens = useMemo(() => {
    const opens = new Set<string>();
    let day: string | undefined;
    for (const event of events) {
      if (!STAMPED.has(event.type)) {
        continue;
      }
      const key = dayKey(event.at);
      if (key === '' || key === day) {
        continue;
      }
      opens.add(event.id);
      day = key;
    }
    return opens;
  }, [events]);

  /*
   * The message the run-again arrow belongs to: the newest thing the person said.
   *
   * Only the newest, because re-running an older one would send it *after* everything
   * that came since, which is not the same request at all — it is a new one wearing an
   * old message's words. Found in the log rather than passed down, so a message the
   * rail has and this pane does not cannot disagree with it.
   */
  const newestUserMessageId = useMemo(() => {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'user.message') {
        return event.id;
      }
    }
    return undefined;
  }, [events]);

  /*
   * Whether the newest message can be sent again: no turn in flight, nothing waiting on
   * the person, and no interrupted turn to recover first. A card is the important one —
   * a new message abandons unanswered cards by design, so a button offering to send one
   * would throw away a question somebody is still reading.
   */
  const canRunAgain =
    onRunAgain !== undefined &&
    !running &&
    gates.length === 0 &&
    questions.length === 0 &&
    !interrupted;

  const parentSessionId = useMemo(() => {
    const created = events.find((e) => e.type === 'session.created');
    return created?.type === 'session.created'
      ? created.parentSessionId
      : undefined;
  }, [events]);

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
              Moss Agent starts nothing and downloads no model: it sends each
              turn to a server you run, at <code>{model.url}</code>. Start one
              there — or point Settings at the one you already run — and press
              Test again.
            </p>
            {model.error === undefined ? null : (
              <p className="note-detail">
                <code>{model.error}</code>
              </p>
            )}
            {start === undefined ? null : (
              <>
                <p>
                  This is the setup the app is built around ({start.label}).
                  Paste it wherever your model files live:
                </p>
                <pre className="note-command">{start.command}</pre>
              </>
            )}
            <ul className="note-hints">
              <li>
                <strong>Ollama:</strong> set the server address to{' '}
                <code>http://127.0.0.1:11434/v1</code>
              </li>
              <li>
                <strong>LM Studio:</strong> start the local server and use{' '}
                <code>http://127.0.0.1:1234/v1</code>
              </li>
            </ul>
            <div className="note-actions">
              {start === undefined ? null : (
                <CopyButton text={start.command} label="Copy the command" />
              )}
              <button
                type="button"
                className="button-primary"
                onClick={onRetry}
              >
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
    <div className="transcript-wrap">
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
          const atBottom =
            node.scrollHeight - node.scrollTop - node.clientHeight < 80;
          stick.current = atBottom;
          setShowScrollBottom(!atBottom);
        }}
      >
        {parentSessionId !== undefined && onOpenSession !== undefined ? (
          <div className="delegation-back-bar">
            <span className="status-quiet">Viewing delegated task trace</span>
            <button
              type="button"
              className="button-quiet"
              onClick={() => {
                onOpenSession(parentSessionId);
              }}
            >
              Back to parent
            </button>
          </div>
        ) : null}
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
                <Fragment key={event.id}>
                  {dayOpens.has(event.id) ? <DayBreak at={event.at} /> : null}
                  <div className="row row-user">
                    <div className="bubble bubble-user">{event.text}</div>
                    {/*
                     * Copying your own words is the ordinary reason to want them back:
                     * the message that took three minutes to phrase is the one you paste
                     * into a bug report. Running it again is the other — a turn that
                     * failed, or answered badly, is one button from another attempt
                     * rather than a re-typed paragraph.
                     *
                     * The arrow is a glyph named in `aria-label`, and both buttons share the
                     * line the time is on. The word "Run again" was a pill twice the width
                     * of the copy beside it, and the clock had a line to itself under both —
                     * three lines of chrome under every message for what is one line of it.
                     */}
                    <div className="message-meta">
                      <div className="message-actions">
                        <CopyButton
                          icon
                          text={event.text}
                          label="Copy your message"
                        />
                        {canRunAgain && event.id === newestUserMessageId ? (
                          <button
                            type="button"
                            className="message-action"
                            aria-label="Run this message again"
                            title="Run again"
                            onClick={() => {
                              onRunAgain(event.text);
                            }}
                          >
                            <RefreshIcon />
                          </button>
                        ) : null}
                      </div>
                      <Stamp at={event.at} />
                    </div>
                  </div>
                </Fragment>
              );

            case 'user.steer':
              return (
                <div className="row row-user" key={event.id}>
                  <div className="bubble bubble-user bubble-steer">
                    <span className="steer-tag">Follow-up</span>
                    {event.text}
                  </div>
                  <Stamp at={event.at} />
                </div>
              );

            case 'assistant.message': {
              const hasText = event.text.trim().length > 0;
              const hasReasoning =
                event.reasoning !== undefined && event.reasoning.length > 0;
              if (!hasText && !hasReasoning) {
                return null;
              }
              const authorBot =
                event.botId === undefined
                  ? undefined
                  : botsById.get(event.botId);
              const showAuthor =
                authorBot !== undefined &&
                (authorBot.id !== 'moss' || event.author !== 'Moss');
              return (
                <Fragment key={event.id}>
                  {dayOpens.has(event.id) ? <DayBreak at={event.at} /> : null}
                  <div className="row row-agent">
                    {showAuthor ? (
                      <div className="message-author">
                        <span
                          className={`bot-dot bot-dot-xs bot-color-${authorBot.avatar.color}`}
                          aria-hidden="true"
                        >
                          {authorBot.avatar.glyph}
                        </span>
                        <span>{event.author}</span>
                      </div>
                    ) : null}
                    <div
                      className={
                        hasText
                          ? 'bubble bubble-agent'
                          : 'bubble bubble-agent bubble-thinking'
                      }
                    >
                      {!hasReasoning ? null : (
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
                      {hasText ? <Prose text={event.text} /> : null}
                    </div>
                    {/*
                     * The answer is Markdown, so what a person selects is the rendered text
                     * and what they want is often the source: copying the stored message is
                     * the one that pastes as a table, a list or a code block rather than as
                     * a column of broken lines.
                     */}
                    <div className="message-meta">
                      {hasText ? (
                        <div className="message-actions">
                          <CopyButton
                            icon
                            text={event.text}
                            label="Copy the answer"
                          />
                        </div>
                      ) : null}
                      <Stamp at={event.at} />
                    </div>
                  </div>
                </Fragment>
              );
            }
            case 'tool.call': {
              const result = results.get(event.callId);
              const gate = waiting.get(event.callId);
              const checkpoint = checkpointsByCall.get(event.callId);
              const reverted =
                checkpoint !== undefined &&
                revertedCheckpoints.has(checkpoint.checkpointId);
              /*
               * A call that finished fine is the ordinary case, and saying "ok" on every
               * one of them is a column of the same word with a clock beside it. It stays
               * quiet until the row is looked at. What the quietness buys is the
               * exception: a refused call, a call still running and a card waiting all
               * keep their word and their colour, so the eye finds them in one pass.
               */
              const quiet = gate === undefined && result?.ok === true;
              return (
                <Fragment key={event.id}>
                  {dayOpens.has(event.id) ? <DayBreak at={event.at} /> : null}
                  <div className="row row-tool">
                    <div className={quiet ? 'tool tool-quiet' : 'tool'}>
                      <span className="tool-name">{event.tool}</span>
                      <span className="tool-args">{summarise(event.args)}</span>
                      {checkpoint !== undefined && onUndo !== undefined ? (
                        reverted ? (
                          <span className="tool-undone">undone</span>
                        ) : (
                          <button
                            type="button"
                            className="tool-undo"
                            aria-label={`Undo ${event.tool} on ${checkpoint.paths.join(', ')}`}
                            onClick={() => {
                              void onUndo(checkpoint.checkpointId).then(
                                (res) => {
                                  if (!res.ok && res.drifted === true) {
                                    setDriftConfirm({
                                      checkpointId: checkpoint.checkpointId,
                                      message:
                                        res.message ??
                                        'This file changed since the edit. Undo anyway?',
                                    });
                                  }
                                },
                              );
                            }}
                          >
                            Undo
                          </button>
                        )
                      ) : null}
                      {gate !== undefined ? (
                        <span className="tool-state tool-state-waiting">
                          waiting
                        </span>
                      ) : result === undefined ? (
                        <span className="tool-state">running</span>
                      ) : (
                        <span
                          className={
                            result.ok
                              ? 'tool-state'
                              : 'tool-state tool-state-no'
                          }
                        >
                          {result.ok ? 'ok' : 'refused'}
                        </span>
                      )}
                      <Stamp at={event.at} />
                    </div>
                    {driftConfirm !== undefined &&
                    checkpoint !== undefined &&
                    driftConfirm.checkpointId === checkpoint.checkpointId &&
                    onUndo !== undefined ? (
                      <div className="card" role="alert">
                        <p className="card-question">{driftConfirm.message}</p>
                        <div className="card-actions">
                          <button
                            type="button"
                            className="button-primary"
                            onClick={() => {
                              const targetId = driftConfirm.checkpointId;
                              setDriftConfirm(undefined);
                              void onUndo(targetId, true);
                            }}
                          >
                            Undo anyway
                          </button>
                          <button
                            type="button"
                            className="button-quiet"
                            onClick={() => {
                              setDriftConfirm(undefined);
                            }}
                          >
                            Keep current file
                          </button>
                        </div>
                      </div>
                    ) : null}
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
                                <pre className="card-text">
                                  {gate.preview.after}
                                </pre>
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
                    {/*
                     * The output belongs to the call that produced it, and it is closed
                     * until somebody asks. A harness shows what it did in one line per
                     * call; the transcript was showing two rows and a 220-character slice
                     * for each one, which for a web turn is a screen of text between the
                     * question and the answer. A refusal stays open: that is the line that
                     * explains why the next call changed.
                     */}
                    {result === undefined ? null : result.ok === false ? (
                      <ResultRow event={result} />
                    ) : (
                      <details className="result-more">
                        <summary className="result-open">
                          {'output'}
                          <span className="result-size">
                            {` ${String(resultText(result.result).length)} characters`}
                          </span>
                        </summary>
                        <pre className="result-full">
                          {resultText(result.result) || '(empty)'}
                        </pre>
                      </details>
                    )}
                  </div>
                </Fragment>
              );
            }

            case 'tool.result':
              /*
               * Only when nothing above it owns it. A call that never reached the log — a
               * resumed turn whose confirmation arrived from a file this build did not
               * write — is still a fact, and half a pair is better than a fact dropped.
               */
              return calls.has(event.callId) ? null : (
                <ResultRow key={event.id} event={event} />
              );

            case 'turn.failed':
              return (
                <Fragment key={event.id}>
                  {dayOpens.has(event.id) ? <DayBreak at={event.at} /> : null}
                  <div className="row row-status">
                    <span className="status-bad" role="alert">
                      {event.message}
                    </span>
                    <Stamp at={event.at} />
                  </div>
                </Fragment>
              );

            case 'turn.aborted':
              return (
                <Fragment key={event.id}>
                  {dayOpens.has(event.id) ? <DayBreak at={event.at} /> : null}
                  <div className="row row-status">
                    <span className="status-quiet">Stopped.</span>
                    <Stamp at={event.at} />
                  </div>
                </Fragment>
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

            case 'bot.handoff': {
              const targetBot = botsById.get(event.toBotId);
              return (
                <div className="row row-tool" key={event.id}>
                  <details className="handoff-card">
                    <summary className="handoff-summary">
                      {targetBot === undefined ? null : (
                        <span
                          className={`bot-dot bot-dot-xs bot-color-${targetBot.avatar.color}`}
                          aria-hidden="true"
                        >
                          {targetBot.avatar.glyph}
                        </span>
                      )}
                      <strong>Delegated to {event.toBotName}</strong>
                      <span className="handoff-task">{event.task}</span>
                      <span
                        className={
                          event.status === 'failed'
                            ? 'tool-state tool-state-no'
                            : event.status === 'waiting'
                              ? 'tool-state tool-state-waiting'
                              : 'tool-state'
                        }
                      >
                        {event.status}
                      </span>
                    </summary>
                    <div className="handoff-body">
                      {event.summary === undefined ? null : (
                        <p className="handoff-text">{event.summary}</p>
                      )}
                      {onOpenSession === undefined ? null : (
                        <button
                          type="button"
                          className="button-quiet"
                          onClick={() => {
                            onOpenSession(event.childSessionId);
                          }}
                        >
                          {event.status === 'waiting'
                            ? 'Open delegated approval'
                            : 'View delegated trace'}
                        </button>
                      )}
                    </div>
                  </details>
                </div>
              );
            }

            default:
              // session.created, turn.started and turn.completed are bookkeeping
              // the header and the card already say.
              return null;
          }
        })}

        {questions.map((q) => {
          const draft = questionDrafts[q.callId] ?? '';
          return (
            <div className="row row-tool" key={q.id}>
              <div className="card">
                <p className="card-question">{q.question}</p>
                {q.options !== undefined && q.options.length > 0 ? (
                  <div className="card-actions question-options">
                    {q.options.map((option) => (
                      <button
                        key={option}
                        type="button"
                        className="button-quiet"
                        onClick={() => {
                          onAnswerQuestion?.(q.callId, option);
                        }}
                      >
                        {option}
                      </button>
                    ))}
                  </div>
                ) : null}
                {q.allowFreeform !== false ? (
                  <div className="question-freeform">
                    <input
                      className="field-input"
                      value={draft}
                      aria-label="Your reply"
                      placeholder="Or type your answer…"
                      onChange={(event) => {
                        const val = event.target.value;
                        setQuestionDrafts((prev) => ({
                          ...prev,
                          [q.callId]: val,
                        }));
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && draft.trim().length > 0) {
                          if (
                            event.nativeEvent.isComposing ||
                            event.nativeEvent.keyCode === 229
                          ) {
                            return;
                          }
                          event.preventDefault();
                          const val = draft.trim();
                          setQuestionDrafts((prev) => ({
                            ...prev,
                            [q.callId]: '',
                          }));
                          onAnswerQuestion?.(q.callId, val);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="button-primary"
                      disabled={draft.trim().length === 0}
                      onClick={() => {
                        const val = draft.trim();
                        setQuestionDrafts((prev) => ({
                          ...prev,
                          [q.callId]: '',
                        }));
                        onAnswerQuestion?.(q.callId, val);
                      }}
                    >
                      Reply
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}

        {interrupted ? (
          <div className="row row-status">
            <div className="card" role="status">
              <p className="card-question">
                The previous turn stopped unexpectedly when the app closed.
              </p>
              <div className="card-actions">
                {onResumeInterrupted === undefined ? null : (
                  <button
                    type="button"
                    className="button-primary"
                    onClick={onResumeInterrupted}
                  >
                    Resume
                  </button>
                )}
                {onDismissInterrupted === undefined ? null : (
                  <button
                    type="button"
                    className="button-quiet"
                    onClick={onDismissInterrupted}
                  >
                    Dismiss
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : null}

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
                  {live.text.length > 0
                    ? thoughtFor(live.thoughtMs)
                    : 'Thinking'}
                </summary>
                <p>{live.reasoning}</p>
              </details>
            </div>
          </div>
        ) : null}

        {live.text.length > 0 ? (
          <div className="row row-agent">
            <div className="bubble bubble-agent streaming">
              <Prose text={live.text} />
            </div>
          </div>
        ) : null}
      </div>
      {showScrollBottom ? (
        <button
          type="button"
          className="scroll-to-bottom"
          aria-label="Scroll to bottom"
          onClick={() => {
            const node = pane.current;
            if (node !== null) {
              node.scrollTop = node.scrollHeight;
            }
            stick.current = true;
            setShowScrollBottom(false);
          }}
        >
          Scroll to bottom
        </button>
      ) : null}
    </div>
  );
}

/**
 * When a row happened.
 *
 * The instant is already on every stored event — `at` is part of the base every fact
 * carries — so this adds a reading of the log rather than a field to it. The clock time is
 * what fits beside the glyphs a message offers; the whole instant, seconds and year
 * included, is the tooltip, because a message answered at 14:02:31 is a message that took
 * thirty-one seconds and nothing else on screen says so.
 *
 * A row whose `at` cannot be read draws no stamp at all. A wrong time under a message is
 * worse than a missing one: nobody can tell it is wrong.
 */
function Stamp({at}: {at: string}) {
  const clock = clockTime(at);
  if (clock === '') {
    return null;
  }
  return (
    <time className="stamp" dateTime={at} title={moment(at)}>
      {clock}
    </time>
  );
}

/**
 * The day a run of messages belongs to, said once above the first of them.
 *
 * A heading rather than a date on every row: a date repeated down the page is the same
 * fact forty times, and a clock time with no day beside it is a time from the wrong week.
 * Whether it says "Today" depends on the clock on the wall, so it is worked out here
 * rather than stored with the events.
 */
function DayBreak({at}: {at: string}) {
  const day = dayLabel(at);
  if (day === '') {
    return null;
  }
  return (
    <div className="day-break">
      <time dateTime={at}>{day}</time>
    </div>
  );
}

/**
 * One tool result, and the row that does the formatting.
 *
 * `memo` rather than an inline call, because `resultText` runs `JSON.stringify` over
 * whatever the tool returned — kilobytes, for a file read — and this row used to do it
 * again for every streamed token of the answer that came after it.
 *
 * A result too long for the row is a disclosure rather than a cut: the one line stays,
 * with what it costs beside it, and the whole thing is one click away. For an agent whose
 * work is reading files, the result is usually the part worth reading, and a permanent
 * 220-character ellipsis was the app deciding that for you.
 */
const ResultRow = memo(function ResultRow({
  event,
}: {
  event: Extract<SessionEvent, {type: 'tool.result'}>;
}) {
  const text = resultText(event.result);
  const clipped = clipResult(event.result);
  const prefix = event.synthetic === true ? 'unanswered: ' : '';

  return (
    <div className="row row-result">
      {clipped.length >= text.length ? (
        <span className="result-text">
          {prefix}
          {text}
        </span>
      ) : (
        <details className="result-more">
          <summary className="result-text">
            {prefix}
            {clipped}
            <span className="result-size">
              {` ${String(text.length)} characters`}
            </span>
          </summary>
          <pre className="result-full">{text}</pre>
        </details>
      )}
    </div>
  );
});
