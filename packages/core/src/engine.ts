/**
 * The turn state machine.
 *
 * One conversation runs one turn at a time. The engine owns the log, the gates,
 * the budgets and the outcome; the driver owns one invocation. That split is why
 * the machine could be finished and tested before any model was connected, and it
 * is what lets the model client change without changing what a stored
 * conversation means.
 *
 * The conversation on disk is the state machine. A gate is derived from the log,
 * a new turn abandons the last one's unanswered cards, and a process that
 * restarts can answer a card it never raised. Nothing here holds a paused turn
 * only in memory.
 */
import {randomUUID} from 'node:crypto';

import type {
  DriverEvent,
  GateDecision,
  QuestionAnswer,
  TurnDriver,
} from './driver.js';
import {
  botOf,
  decisionsIn,
  interruptedTurnIn,
  newestTurnId,
  pendingGatesIn,
  pendingQuestionsIn,
  roundDecided,
  spaceOf,
  turnModeOf,
  unansweredCallsIn,
} from './events.js';
import type {SessionEvent, TurnMode, TurnOutcome} from './events.js';
import type {SessionTranscript} from './protocol.js';
import type {FileSessionStore} from './store.js';

/** The name a reply is attributed to until a bot is a thing this build has. */
export const AGENT_NAME = 'Moss';

/**
 * What one turn may spend.
 *
 * A small model loops, so the ceilings are close: twelve model requests and
 * sixteen tool calls is already more than a well-asked question needs, and a turn
 * that reaches either is a turn to stop rather than to encourage.
 */
export const DEFAULT_BUDGETS = {
  maxSteps: 12,
  maxToolCalls: 16,
  timeoutMs: 5 * 60_000,
} as const;

export interface Budgets {
  maxSteps: number;
  maxToolCalls: number;
  timeoutMs: number;
}

/**
 * How long a reply may be and still be read as an announcement rather than an answer.
 *
 * The one measured was 57 characters: "Let me check the song's context to give you an
 * accurate answer." A paragraph that opens "Let me" and then answers is a real answer,
 * so length is the discriminator that keeps this rule off replies it was not written
 * for. The cap is generous against the observed case and tight against a paragraph.
 */
const PROMISE_CAP_CHARS = 240;

/** The openings that announce an action rather than report one. */
const ANNOUNCEMENT =
  /^(?:let\s+me|let's|i'll|i\s+will|i'm\s+going\s+to|first,?\s+let\s+me|now,?\s+let\s+me)\b/iu;

/**
 * Whether a reply is a promise to do something rather than the answer to it.
 *
 * A capability of a small model, not a mistake in it: asked about a file it had just
 * written, this one answered "Let me check the song's context to give you an accurate
 * answer." and stopped, with the tool to check it offered and one step spent. The
 * prompt already forbids the shape — "Do not announce a call: make it" — and the reply
 * still arrived, which is why the rule is also here.
 *
 * Three sorts of words are excluded rather than rescued, because each is an answer the
 * person would not want asked again. A **sign-off** opens the same way and promises
 * nothing: "Let me know if you want more." A reply that **asks something back** is
 * still talking to the person, so the `?` decides it. And a **long** reply is an
 * answer whatever its first three words were.
 */
export function looksLikeAPromise(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > PROMISE_CAP_CHARS) {
    return false;
  }
  if (trimmed.includes('?')) {
    return false;
  }
  if (/^let\s+me\s+know\b/iu.test(trimmed)) {
    return false;
  }
  return ANNOUNCEMENT.test(trimmed);
}

/**
 * The sentence a promised turn is asked again with.
 *
 * It quotes the promise back, because a model that has forgotten what it said cannot
 * tell what is missing, and it offers both ways out — make the call, or answer with
 * what is already there — because the second is often the better answer and a rescue
 * that demands a call would spend the request it was given on a worse turn.
 */
export function continuationFor(promised: string): string {
  return (
    `Your last reply was: "${promised.slice(0, PROMISE_CAP_CHARS)}"\n\n` +
    'You announced that and then stopped without calling a tool, so the turn ended ' +
    'with a promise instead of an answer. Make the call now if it is still needed, ' +
    'or answer the question with what you already have.'
  );
}

export type EngineUpdate =
  | {type: 'delta'; channel: 'text' | 'reasoning'; text: string}
  | {type: 'event'; event: SessionEvent};

export interface TurnEngineOptions {
  store: FileSessionStore;
  driver: TurnDriver;
  /** Called for every streamed delta and every event that reached the log. */
  onUpdate?: (sessionId: string, update: EngineUpdate) => void;
  now?: () => Date;
  createId?: () => string;
  /**
   * What a turn may spend, or a function answering it.
   *
   * A function is what lets Settings change the numbers without rebuilding the
   * engine: a rebuilt engine would forget the aborts of whatever was running, and the
   * conversation on disk is only half of a live turn.
   */
  budgets?: Budgets | (() => Budgets);
}

export class TurnBusyError extends Error {
  constructor() {
    super('A turn is already running in this conversation.');
    this.name = 'TurnBusyError';
  }
}

export class GateNotFoundError extends Error {
  constructor(callId: string) {
    super(`No approval is waiting for call ${callId}.`);
    this.name = 'GateNotFoundError';
  }
}

interface TurnState {
  /**
   * What this turn may spend, read once when it started.
   *
   * Resolved at the start rather than per step, so changing a budget in Settings
   * while a turn is running cannot move the deadline that turn is already living
   * under — the turn runs under the numbers it was given.
   */
  budgets: Budgets;
  turnId: string;
  controller: AbortController;
  timedOut: boolean;
  startedAtMs: number;
  steps: number;
  toolCalls: number;
  toolErrors: number;
  /** Calls already charged, so one call is one charge however it is announced. */
  charged: Set<string>;
  /** Calls offered in this invocation that have no result yet. */
  calls: Map<string, string>;
  gates: Set<string>;
  questions: Set<string>;
  agentName: string;
  botId?: string;
  text: string;
  visibleText: boolean;
  /**
   * The newest words this turn stored, and whether a call has been offered since.
   *
   * Together they answer the one question the end of an invocation has to ask: did
   * the turn finish on a sentence about work, with no work in it?
   */
  lastSaid?: string;
  calledSinceSaid: boolean;
  /**
   * When the current response's first reasoning token arrived, and how long it
   * took to reach its first word.
   *
   * Measured from the deltas rather than from the request, because the request
   * includes the prompt being read — seconds of it, on a long conversation — which
   * is the server working, not the model thinking. Reset at every step, since one
   * step is one response and a second response thinks for itself.
   */
  thoughtStartedMs?: number;
  thoughtMs?: number;
  /**
   * The reasoning of a response that carried no words.
   *
   * Kept because it is the only thing a silent turn has to work from: in the
   * observed failure the model's thinking ended by deciding what to say, and the
   * answer existed only in the private channel.
   */
  silentReasoning?: string;
  failure?: {message: string; code?: string};
  /** Follow-up redirects sent while this turn is running, drained between steps. */
  steerQueue: string[];
}

export class TurnEngine {
  private readonly store: FileSessionStore;
  private readonly driver: TurnDriver;
  private readonly onUpdate: (sessionId: string, update: EngineUpdate) => void;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly budgets: Budgets | (() => Budgets);

  /** The budgets for the turn about to start, whichever shape they were given in. */
  private budgetsNow(): Budgets {
    return typeof this.budgets === 'function' ? this.budgets() : this.budgets;
  }
  private readonly active = new Map<string, TurnState>();
  /**
   * Sessions with a turn that has started but has not reached `drive` yet.
   *
   * `start` and `approve` both await the log before they own the session, so two
   * callers could otherwise pass the busy check together and both append an
   * opening. Reserving the session before the first await is what makes "one turn
   * at a time" a fact rather than a race.
   */
  private readonly starting = new Set<string>();

  constructor(options: TurnEngineOptions) {
    this.store = options.store;
    this.driver = options.driver;
    this.onUpdate = options.onUpdate ?? (() => undefined);
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? (() => randomUUID());
    this.budgets = options.budgets ?? DEFAULT_BUDGETS;
  }

  isRunning(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  private isBusy(sessionId: string): boolean {
    return this.active.has(sessionId) || this.starting.has(sessionId);
  }

  /** Stops the turn in flight, if there is one. */
  abort(sessionId: string): boolean {
    const state = this.active.get(sessionId);
    if (state === undefined) {
      return false;
    }
    state.controller.abort();
    return true;
  }

  /** Queues a mid-turn follow-up redirect for the running turn. */
  steer(sessionId: string, text: string): boolean {
    const state = this.active.get(sessionId);
    const trimmed = text.trim();
    if (state === undefined || trimmed.length === 0) {
      return false;
    }
    state.steerQueue.push(trimmed);
    return true;
  }

  /**
   * Cleanly closes an interrupted turn (e.g. after an unclean process exit) so
   * the conversation log is balanced and ready for the next message.
   */
  async dismissInterrupted(sessionId: string): Promise<SessionTranscript> {
    if (this.isBusy(sessionId)) {
      throw new TurnBusyError();
    }
    const events = await this.store.read(sessionId);
    const interrupted = interruptedTurnIn(events);
    if (interrupted !== undefined) {
      await this.closeAbandoned(sessionId, events, true);
    }
    return this.transcript(sessionId);
  }

  /** What the window draws, and what a card click has to know. */
  async transcript(sessionId: string): Promise<SessionTranscript> {
    const events = await this.store.read(sessionId);
    const running = this.isRunning(sessionId);
    return {
      sessionId,
      events,
      /*
       * The event is the card: `ApprovalRequested` carries exactly what `PendingGate`
       * needs and more, so the window keeps the fields it draws and ignores the
       * metadata it already has in `events`. Re-listing them here is what let the
       * preview exist on the reloaded path and not on the live one.
       */
      pendingGates: pendingGatesIn(events),
      pendingQuestions: pendingQuestionsIn(events),
      running,
      ...(!running && interruptedTurnIn(events) !== undefined
        ? {interrupted: true}
        : {}),
    };
  }

  /**
   * Starts a turn, in an existing conversation or a new one.
   *
   * Answers with the conversation's id so a first message can navigate the window
   * to the conversation it just created.
   */
  async start(input: {
    sessionId?: string;
    text: string;
    /**
     * The space a *new* conversation works in.
     *
     * Ignored for one that already exists: `session.created` is written once, and a
     * conversation that changed folder halfway would be a log whose tool calls
     * happened somewhere its own record does not say.
     */
    spaceId?: string;
    /** Specialist Bot for a new conversation (or override for a room turn). */
    botId?: string;
    /** Display name of the answering Bot (defaults to AGENT_NAME). */
    agentName?: string;
    /** Optional metadata for new sessions (e.g. rooms or delegations). */
    sessionMeta?: {
      title?: string;
      kind?: 'direct' | 'room' | 'delegation';
      memberBotIds?: string[];
      leadBotId?: string;
      parentSessionId?: string;
      parentCallId?: string;
    };
    /** Skip appending `user.message` (used when routing follow-up bot turns in a room). */
    skipUserMessage?: boolean;
    mode?: TurnMode;
  }): Promise<{sessionId: string}> {
    const sessionId = input.sessionId ?? this.createId();
    if (this.isBusy(sessionId)) {
      throw new TurnBusyError();
    }
    this.starting.add(sessionId);
    try {
      /*
       * Starting a turn is what abandons the previous one's unanswered cards or any
       * turn left open by a crash. The synthetic closes are written before the
       * person's new message, so the next request replays a balanced conversation.
       */
      await this.closeAbandoned(sessionId, await this.store.read(sessionId));

      const turnId = this.createId();
      const opening: SessionEvent[] = [];
      const existing = await this.store.read(sessionId);
      const effectiveBotId = input.botId ?? botOf(existing);
      const effectiveAgentName = input.agentName ?? AGENT_NAME;
      if (!existing.some((event) => event.type === 'session.created')) {
        opening.push({
          ...this.base(sessionId),
          type: 'session.created',
          title: input.sessionMeta?.title ?? titleFor(input.text),
          ...(input.spaceId === undefined ? {} : {spaceId: input.spaceId}),
          ...(effectiveBotId === undefined ? {} : {botId: effectiveBotId}),
          ...(input.sessionMeta?.kind === undefined
            ? {}
            : {kind: input.sessionMeta.kind}),
          ...(input.sessionMeta?.memberBotIds === undefined
            ? {}
            : {memberBotIds: input.sessionMeta.memberBotIds}),
          ...(input.sessionMeta?.leadBotId === undefined
            ? {}
            : {leadBotId: input.sessionMeta.leadBotId}),
          ...(input.sessionMeta?.parentSessionId === undefined
            ? {}
            : {parentSessionId: input.sessionMeta.parentSessionId}),
          ...(input.sessionMeta?.parentCallId === undefined
            ? {}
            : {parentCallId: input.sessionMeta.parentCallId}),
        });
      }
      if (input.skipUserMessage !== true) {
        opening.push({
          ...this.base(sessionId),
          turnId,
          type: 'user.message',
          text: input.text,
        });
      }
      opening.push({
        ...this.base(sessionId),
        turnId,
        type: 'turn.started',
        agentName: effectiveAgentName,
        ...(effectiveBotId === undefined ? {} : {botId: effectiveBotId}),
        ...(input.mode === undefined || input.mode === 'normal'
          ? {}
          : {mode: input.mode}),
      });
      await this.append(sessionId, opening);

      await this.drive({
        sessionId,
        turnId,
        mode: 'run',
        agentName: effectiveAgentName,
        ...(effectiveBotId === undefined ? {} : {botId: effectiveBotId}),
        ...(input.mode === undefined ? {} : {turnMode: input.mode}),
        text: input.text,
        history: [...existing, ...opening],
      });
      return {sessionId};
    } finally {
      this.starting.delete(sessionId);
    }
  }

  /** Answers one card. The turn resumes when the last card of the round is in. */
  async approve(input: {
    sessionId: string;
    callId: string;
    confirmed: boolean;
  }): Promise<void> {
    const {sessionId} = input;
    if (this.isBusy(sessionId)) {
      throw new TurnBusyError();
    }
    this.starting.add(sessionId);
    try {
      const before = await this.store.read(sessionId);
      const turnId = newestTurnId(before);
      if (turnId === undefined) {
        throw new GateNotFoundError(input.callId);
      }
      const gate = pendingGatesIn(before).find(
        (candidate) => candidate.callId === input.callId,
      );
      if (gate === undefined) {
        throw new GateNotFoundError(input.callId);
      }

      await this.append(sessionId, [
        {
          ...this.base(sessionId),
          turnId,
          type: 'approval.decided',
          callId: input.callId,
          confirmed: input.confirmed,
        },
      ]);

      const after = await this.store.read(sessionId);
      if (!roundDecided(after)) {
        // Other cards in this round are still unanswered. The click is recorded;
        // the turn resumes when the last one is.
        return;
      }

      const decisions: GateDecision[] = [...decisionsIn(after)].map(
        ([callId, decision]) => ({callId, confirmed: decision.confirmed}),
      );
      const started = newestStarted(after);
      await this.drive({
        sessionId,
        turnId,
        mode: 'resume',
        agentName: started?.agentName ?? AGENT_NAME,
        ...(started?.botId === undefined ? {} : {botId: started.botId}),
        history: after,
        decisions,
      });
    } finally {
      this.starting.delete(sessionId);
    }
  }

  /** Answers a pending `ask_user` question card and resumes the turn. */
  async answerQuestion(input: {
    sessionId: string;
    callId: string;
    answer: string;
  }): Promise<void> {
    const {sessionId} = input;
    if (this.isBusy(sessionId)) {
      throw new TurnBusyError();
    }
    this.starting.add(sessionId);
    try {
      const before = await this.store.read(sessionId);
      const turnId = newestTurnId(before);
      if (turnId === undefined) {
        throw new GateNotFoundError(input.callId);
      }
      const pending = pendingQuestionsIn(before).find(
        (candidate) => candidate.callId === input.callId,
      );
      if (pending === undefined) {
        throw new GateNotFoundError(input.callId);
      }
      const answer = input.answer.trim();
      await this.append(sessionId, [
        {
          ...this.base(sessionId),
          turnId,
          type: 'question.answered',
          callId: input.callId,
          answer,
        },
      ]);
      const after = await this.store.read(sessionId);
      const started = newestStarted(after);
      await this.drive({
        sessionId,
        turnId,
        mode: 'resume',
        agentName: started?.agentName ?? AGENT_NAME,
        ...(started?.botId === undefined ? {} : {botId: started.botId}),
        history: after,
        decisions: [],
        questionAnswers: [{callId: input.callId, answer}],
      });
    } finally {
      this.starting.delete(sessionId);
    }
  }

  private async drive(params: {
    sessionId: string;
    turnId: string;
    mode: 'run' | 'resume';
    agentName: string;
    botId?: string;
    turnMode?: TurnMode;
    history: readonly SessionEvent[];
    text?: string;
    decisions?: readonly GateDecision[];
    questionAnswers?: readonly QuestionAnswer[];
  }): Promise<void> {
    const budgets = this.budgetsNow();
    const state: TurnState = {
      budgets,
      turnId: params.turnId,
      controller: new AbortController(),
      timedOut: false,
      startedAtMs: this.now().getTime(),
      steps: 0,
      toolCalls: 0,
      toolErrors: 0,
      charged: new Set(),
      calls: new Map(),
      gates: new Set(),
      questions: new Set(),
      agentName: params.agentName,
      ...(params.botId === undefined ? {} : {botId: params.botId}),
      text: '',
      visibleText: false,
      calledSinceSaid: false,
      steerQueue: [],
    };
    this.active.set(params.sessionId, state);

    const timer = setTimeout(() => {
      state.timedOut = true;
      state.controller.abort();
    }, budgets.timeoutMs);

    try {
      await this.invoke(params, state);
    } finally {
      clearTimeout(timer);
      this.active.delete(params.sessionId);
    }
  }

  /**
   * One invocation: the driver's events, then what the turn ends as.
   *
   * The clock and the one-turn lock belong to `drive`, which is why this is a
   * separate step — every path out of here parks, stops, fails or finishes, and
   * none of them may leave the conversation locked.
   */
  private async invoke(
    params: {
      sessionId: string;
      turnId: string;
      mode: 'run' | 'resume';
      agentName: string;
      botId?: string;
      turnMode?: TurnMode;
      history: readonly SessionEvent[];
      text?: string;
      decisions?: readonly GateDecision[];
      questionAnswers?: readonly QuestionAnswer[];
    },
    state: TurnState,
  ): Promise<void> {
    /*
     * The space comes out of the log rather than out of the call, so a turn that was
     * parked on a card resumes in the folder it started in even if the person has
     * selected another one since — the card was raised for a file in this one.
     */
    const spaceId = spaceOf(params.history);
    const botId = params.botId ?? botOf(params.history);
    const turnMode = params.turnMode ?? turnModeOf(params.history);
    const drainSteer = (): string[] => {
      if (state.steerQueue.length === 0) {
        return [];
      }
      return state.steerQueue.splice(0, state.steerQueue.length);
    };
    /*
     * One invocation, and one continuation if the first ended on a promise.
     *
     * A promise is asked for again with its tools rather than answered for it: the
     * page it said it would fetch is a page only it can fetch. `nudge` is both the
     * reason for the next pass and the guard against a third — a model that promises
     * twice is reported, not asked a third time, because the second silence is a real
     * signal and so is the second promise.
     */
    let nudge: string | undefined;
    for (;;) {
      let source: AsyncGenerator<DriverEvent>;
      try {
        if (nudge !== undefined) {
          /*
           * The continuation is an ordinary run over the conversation as the log now
           * holds it: the promise is in it, any card that paused the turn already has
           * its result in it, and no decision is left to apply. So the folder, the bot
           * and the clock are the ones this turn started with, and only the sentence
           * at the end is new.
           */
          source = this.driver.run({
            sessionId: params.sessionId,
            turnId: params.turnId,
            ...(spaceId === undefined ? {} : {spaceId}),
            ...(botId === undefined ? {} : {botId}),
            agentName: params.agentName,
            mode: turnMode,
            drainSteer,
            text: '',
            history: await this.store.read(params.sessionId),
            nudge,
            signal: state.controller.signal,
          });
        } else if (params.mode === 'run') {
          source = this.driver.run({
            sessionId: params.sessionId,
            turnId: params.turnId,
            ...(spaceId === undefined ? {} : {spaceId}),
            ...(botId === undefined ? {} : {botId}),
            agentName: params.agentName,
            mode: turnMode,
            drainSteer,
            text: params.text ?? '',
            history: params.history,
            signal: state.controller.signal,
          });
        } else {
          source = this.driver.resume({
            sessionId: params.sessionId,
            turnId: params.turnId,
            ...(spaceId === undefined ? {} : {spaceId}),
            ...(botId === undefined ? {} : {botId}),
            agentName: params.agentName,
            mode: turnMode,
            drainSteer,
            history: params.history,
            decisions: params.decisions ?? [],
            ...(params.questionAnswers === undefined
              ? {}
              : {questionAnswers: params.questionAnswers}),
            signal: state.controller.signal,
          });
        }

        for await (const event of source) {
          if (event.type === 'done') {
            break;
          }
          await this.consume(event, params, state);
          if (state.failure !== undefined) {
            state.controller.abort();
            break;
          }
          if (state.controller.signal.aborted) {
            break;
          }
        }
      } catch (error) {
        if (!state.controller.signal.aborted) {
          state.failure = {message: describeError(error)};
        }
      }

      if (state.timedOut) {
        await this.end(params, state, 'timeout');
        return;
      }
      if (state.failure !== undefined) {
        await this.end(
          params,
          state,
          'failed',
          state.failure.message,
          state.failure.code,
        );
        return;
      }
      if (state.controller.signal.aborted) {
        await this.end(params, state, 'aborted');
        return;
      }
      if (state.gates.size > 0 || state.questions.size > 0) {
        /*
         * Waiting is a real outcome, not a completion. The cards are in the log, and
         * leaving the turn without a terminal event is what makes a reload show the
         * same cards and a new message abandon them.
         */
        return;
      }
      if (!state.visibleText) {
        /*
         * A turn that offered no words and no card is a failure, but before it is
         * reported the model is asked once more with its own reasoning handed back:
         * in the observed failure the answer existed and had only been put in the
         * private channel. The rescue runs here, inside the invocation, because
         * `active` is the one-turn lock — releasing it first would let another turn
         * write to this conversation while the rescue was still running.
         */
        const rescued = await this.rescue(params, state);
        if (rescued) {
          await this.end(params, state, 'completed');
          return;
        }
        await this.end(
          params,
          state,
          'failed',
          'The model returned no reply. Try again, or rephrase the request.',
          'silent',
        );
        return;
      }

      /*
       * Words that announce a call, with no call after them, are a promise rather
       * than an answer: "Let me check the song's context" was stored as a completed
       * turn, 1 step and 0 tool calls, while the page it had decided to read was
       * never read. So the turn is asked again, with the tools it promised to use.
       */
      const promised = this.promiseSaid(state);
      if (promised !== undefined) {
        if (nudge !== undefined) {
          await this.end(
            params,
            state,
            'failed',
            'It said what it was going to do and then stopped without doing it, ' +
              'twice. Nothing above it was done. Name the file or the page you ' +
              'mean, or ask again.',
            'promise',
          );
          return;
        }
        if (state.steps >= state.budgets.maxSteps) {
          /*
           * The continuation is another request, and this turn has no room for one.
           * Its words stay as said: the budget message is about what the model spent,
           * and inventing a promise failure on top of it would name the wrong cause.
           */
          await this.end(params, state, 'completed');
          return;
        }
        nudge = continuationFor(promised);
        continue;
      }

      await this.end(params, state, 'completed');
      return;
    }
  }

  /**
   * The sentence this turn ended on, when it announced work it never did.
   *
   * Both halves are facts the engine keeps: what was last stored as this turn's words,
   * and whether a call was offered after them. The reading of the words is
   * `looksLikeAPromise`'s, and it is deliberately narrow — a wrong rescue costs a
   * request, but a rule that fires on real answers would teach the model to distrust
   * every short reply.
   */
  private promiseSaid(state: TurnState): string | undefined {
    if (state.calledSinceSaid || state.lastSaid === undefined) {
      return undefined;
    }
    return looksLikeAPromise(state.lastSaid) ? state.lastSaid : undefined;
  }

  /**
   * Asks the model once more for the answer it thought instead of said.
   *
   * The reply is stored as an ordinary message, because the window re-reads the
   * transcript the moment the turn ends and a streamed-only reply would vanish on
   * the reload that follows it. A reply that lands after a Stop, or after the turn's
   * deadline, is discarded rather than stored: a stopped turn keeps no answer.
   */
  private async rescue(
    params: {
      sessionId: string;
      turnId: string;
      history: readonly SessionEvent[];
    },
    state: TurnState,
  ): Promise<boolean> {
    const driver = this.driver;
    if (driver.recover === undefined || state.controller.signal.aborted) {
      return false;
    }

    let answer: string;
    try {
      answer = (
        await driver.recover({
          history: params.history,
          ...(spaceOf(params.history) === undefined
            ? {}
            : {spaceId: spaceOf(params.history)}),
          ...(state.botId === undefined ? {} : {botId: state.botId}),
          text: '',
          reasoning: state.silentReasoning ?? '',
          signal: state.controller.signal,
        })
      ).trim();
    } catch {
      // A failed rescue is not a failed turn of its own: the turn is already over
      // and the only thing left to decide is what the person is told.
      return false;
    }

    if (state.controller.signal.aborted || answer.length === 0) {
      return false;
    }

    await this.append(params.sessionId, [
      {
        ...this.base(params.sessionId),
        turnId: params.turnId,
        type: 'assistant.message',
        author: state.agentName,
        ...(state.botId === undefined ? {} : {botId: state.botId}),
        text: answer,
      },
    ]);
    state.visibleText = true;
    return true;
  }

  private async consume(
    event: DriverEvent,
    params: {sessionId: string; turnId: string},
    state: TurnState,
  ): Promise<void> {
    const {sessionId, turnId} = params;

    switch (event.type) {
      case 'step': {
        state.steps += 1;
        state.thoughtStartedMs = undefined;
        state.thoughtMs = undefined;
        if (state.steps > state.budgets.maxSteps) {
          state.failure = {
            code: 'steps',
            message:
              `It ran out of model steps: this turn went back to the model ` +
              `${String(state.budgets.maxSteps)} times and was still working. What ` +
              'it said above is how far it got — ask for a smaller piece, or raise ' +
              'Model steps in Settings.',
          };
        }
        return;
      }
      case 'text': {
        if (event.partial) {
          /*
           * The first word ends the thinking, and is the only moment the number
           * can be taken: from here the response is writing, and everything after
           * it is answer rather than thought.
           */
          if (
            state.thoughtMs === undefined &&
            state.thoughtStartedMs !== undefined
          ) {
            state.thoughtMs = this.now().getTime() - state.thoughtStartedMs;
          }
          state.text += event.text;
          this.onUpdate(sessionId, {
            type: 'delta',
            channel: 'text',
            text: event.text,
          });
        } else {
          state.text = event.text;
        }
        return;
      }
      case 'reasoning': {
        if (event.partial) {
          state.thoughtStartedMs ??= this.now().getTime();
          this.onUpdate(sessionId, {
            type: 'delta',
            channel: 'reasoning',
            text: event.text,
          });
        }
        return;
      }
      case 'message': {
        const text = event.text.trim();
        const reasoning = event.reasoning?.trim();
        if (text.length === 0) {
          /*
           * Nothing was said. A response that only thought is not a message:
           * storing one would put words in the transcript the model never spoke,
           * and replay them as though it had. The silent-turn rescue is what
           * handles this, and it is the only thing that may.
           */
          state.silentReasoning = reasoning;
          return;
        }
        const thought =
          reasoning === undefined || reasoning.length === 0
            ? undefined
            : reasoning;
        await this.append(sessionId, [
          {
            ...this.base(sessionId),
            turnId,
            type: 'assistant.message',
            author: state.agentName,
            ...(state.botId === undefined ? {} : {botId: state.botId}),
            text,
            ...(thought === undefined ? {} : {reasoning: thought}),
            /*
             * Stored beside the thought it measures, so a conversation reopened
             * tomorrow says how long it thought rather than losing the number with
             * the stream that produced it.
             */
            ...(thought === undefined || state.thoughtMs === undefined
              ? {}
              : {reasoningMs: state.thoughtMs}),
          },
        ]);
        state.visibleText = true;
        state.text = '';
        state.lastSaid = text;
        state.calledSinceSaid = false;
        return;
      }
      case 'tool.call': {
        this.chargeOnce(state, event.callId);
        state.calls.set(event.callId, event.tool);
        state.calledSinceSaid = true;
        await this.append(sessionId, [
          {
            ...this.base(sessionId),
            turnId,
            type: 'tool.call',
            callId: event.callId,
            tool: event.tool,
            args: event.args,
          },
        ]);
        return;
      }
      case 'tool.result': {
        state.calls.delete(event.callId);
        if (!event.ok) {
          state.toolErrors += 1;
        }
        await this.append(sessionId, [
          {
            ...this.base(sessionId),
            turnId,
            type: 'tool.result',
            callId: event.callId,
            tool: event.tool,
            ok: event.ok,
            result: event.result,
          },
        ]);
        return;
      }
      case 'approval.request': {
        this.chargeOnce(state, event.callId);
        state.gates.add(event.callId);
        state.calledSinceSaid = true;
        await this.append(sessionId, [
          {
            ...this.base(sessionId),
            turnId,
            type: 'approval.requested',
            callId: event.callId,
            tool: event.tool,
            args: event.args,
            ...(event.hint === undefined ? {} : {hint: event.hint}),
            ...(event.preview === undefined ? {} : {preview: event.preview}),
          },
        ]);
        return;
      }
      case 'question.request': {
        this.chargeOnce(state, event.callId);
        state.questions.add(event.callId);
        state.calledSinceSaid = true;
        await this.append(sessionId, [
          {
            ...this.base(sessionId),
            turnId,
            type: 'question.requested',
            callId: event.callId,
            question: event.question,
            ...(event.options === undefined ? {} : {options: event.options}),
            ...(event.allowFreeform === undefined
              ? {}
              : {allowFreeform: event.allowFreeform}),
          },
        ]);
        return;
      }
      case 'checkpoint.created': {
        await this.append(sessionId, [
          {
            ...this.base(sessionId),
            turnId,
            type: 'checkpoint.created',
            checkpointId: event.checkpointId,
            callId: event.callId,
            tool: event.tool,
            paths: event.paths,
          },
        ]);
        return;
      }
      case 'user.steer': {
        await this.append(sessionId, [
          {
            ...this.base(sessionId),
            turnId,
            type: 'user.steer',
            text: event.text,
          },
        ]);
        return;
      }
      case 'error': {
        state.failure = {
          message: event.message,
          ...(event.code === undefined ? {} : {code: event.code}),
        };
        return;
      }
      default:
        return;
    }
  }

  /**
   * Ends a turn: closes every call it left unanswered, then writes the terminal
   * event.
   *
   * The closes come first because a call with no result poisons the conversation
   * for every later turn, not just this one.
   */
  private async end(
    params: {sessionId: string; turnId: string},
    state: TurnState,
    kind: 'completed' | 'aborted' | 'failed' | 'timeout',
    message?: string,
    code?: string,
  ): Promise<void> {
    const {sessionId, turnId} = params;
    const closing: SessionEvent[] = [];

    for (const [callId, tool] of state.calls) {
      closing.push({
        ...this.base(sessionId),
        turnId,
        type: 'tool.result',
        callId,
        tool,
        ok: false,
        result:
          kind === 'aborted'
            ? 'The turn was stopped before this call returned.'
            : 'The turn ended before this call returned.',
        synthetic: true,
      });
    }
    state.calls.clear();

    const outcome: TurnOutcome = {
      steps: state.steps,
      toolCalls: state.toolCalls,
      toolErrors: state.toolErrors,
      durationMs: Math.max(0, this.now().getTime() - state.startedAtMs),
    };

    if (kind === 'completed') {
      closing.push({
        ...this.base(sessionId),
        turnId,
        type: 'turn.completed',
        outcome,
      });
    } else if (kind === 'aborted') {
      closing.push({
        ...this.base(sessionId),
        turnId,
        type: 'turn.aborted',
        outcome,
      });
    } else {
      closing.push({
        ...this.base(sessionId),
        turnId,
        type: 'turn.failed',
        message:
          kind === 'timeout'
            ? 'It ran out of time before it finished. Ask for something smaller, ' +
              'or raise Turn timeout in Settings.'
            : (message ?? 'The turn failed.'),
        ...(kind === 'timeout'
          ? {code: 'timeout'}
          : code === undefined
            ? {}
            : {code}),
        outcome,
      });
    }

    await this.append(sessionId, closing);
  }

  /** Charges a call once, whichever event announces it. */
  private chargeOnce(state: TurnState, callId: string): void {
    if (state.charged.has(callId)) {
      return;
    }
    state.charged.add(callId);
    state.toolCalls += 1;
    if (state.toolCalls > state.budgets.maxToolCalls) {
      state.failure = {
        code: 'tools',
        message:
          `It ran out of tool calls: this turn made ` +
          `${String(state.budgets.maxToolCalls)} and was still working. What it ` +
          'said above is how far it got — ask for a smaller piece, or raise Tool ' +
          'calls in Settings.',
      };
    }
  }

  /**
   * Closes whatever the previous turn left open, so this one starts from a log
   * in which every call has an answer.
   */
  private async closeAbandoned(
    sessionId: string,
    events: readonly SessionEvent[],
    closeInterrupted = false,
  ): Promise<void> {
    const gates = pendingGatesIn(events);
    const questions = pendingQuestionsIn(events);
    const calls = unansweredCallsIn(events);
    const interrupted = interruptedTurnIn(events);
    if (
      gates.length === 0 &&
      questions.length === 0 &&
      calls.length === 0 &&
      (!closeInterrupted || interrupted === undefined)
    ) {
      return;
    }
    const turnId = newestTurnId(events);
    if (turnId === undefined) {
      return;
    }

    const closing: SessionEvent[] = gates.map((gate) => ({
      ...this.base(sessionId),
      turnId,
      type: 'approval.decided' as const,
      callId: gate.callId,
      confirmed: false,
      synthetic: true,
    }));
    for (const q of questions) {
      closing.push({
        ...this.base(sessionId),
        turnId,
        type: 'question.answered',
        callId: q.callId,
        answer: '',
        synthetic: true,
      });
    }
    for (const call of calls) {
      closing.push({
        ...this.base(sessionId),
        turnId,
        type: 'tool.result',
        callId: call.callId,
        tool: call.tool,
        ok: false,
        result: 'The turn ended before this call ran.',
        synthetic: true,
      });
    }
    closing.push({
      ...this.base(sessionId),
      turnId,
      type: 'turn.aborted',
      outcome: {steps: 0, toolCalls: 0, toolErrors: 0, durationMs: 0},
    });
    await this.append(sessionId, closing);
  }

  private base(sessionId: string): {
    id: string;
    sessionId: string;
    at: string;
  } {
    return {id: this.createId(), sessionId, at: this.now().toISOString()};
  }

  /** Appends, then tells the window — one order, in one place. */
  private async append(
    sessionId: string,
    events: readonly SessionEvent[],
  ): Promise<void> {
    await this.store.append(sessionId, events);
    for (const event of events) {
      this.onUpdate(sessionId, {type: 'event', event});
    }
  }
}

/**
 * A conversation's title, taken from the message that began it.
 *
 * One line, because a rail row is one line, and cut at sixty characters rather
 * than a word boundary: a title that stops mid-word is still recognisably the
 * message, and cutting at a space would sometimes leave four words.
 */
function titleFor(text: string): string {
  const line = text.split('\n')[0]?.trim() ?? '';
  if (line.length === 0) {
    return 'New conversation';
  }
  return line.length > 60 ? `${line.slice(0, 57)}…` : line;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function newestStarted(
  events: readonly SessionEvent[],
): Extract<SessionEvent, {type: 'turn.started'}> | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'turn.started') {
      return event;
    }
  }
  return undefined;
}
