/**
 * The turn state machine.
 *
 * One conversation runs one turn at a time. The engine owns the log, the gates,
 * the budgets and the outcome; the driver owns one model invocation. That split
 * is what makes the state machine testable without a provider, and it is what
 * lets the ADK adapter change without changing what a stored conversation means.
 *
 * The conversation on disk is the state machine. A gate is derived from the log,
 * a new turn abandons the last one's unanswered cards, and a process that
 * restarts can answer a card it never raised. Nothing here holds a paused turn
 * only in memory.
 */
import {randomUUID} from 'node:crypto';

import {costMicroUsd} from '@marimo/protocol';
import type {
  AgentModel,
  Attachment,
  TokenPrice,
  TurnRoute,
} from '@marimo/protocol';

import {harnessHash} from '../harness/version.js';
import type {HarnessSpec} from '../harness/spec.js';
import type {DriverEvent, GateDecision, TurnDriver} from './driver.js';
import type {TurnHooks} from './hooks.js';
import type {EventStore} from './event-store.js';
import {
  decisionsIn,
  newestTurnId,
  pendingGatesIn,
  roundDecided,
  turnIdOf,
} from './events.js';
import {addUsage} from './events.js';
import type {SessionEvent, TokenUsage, TurnOutcome} from './events.js';

export type EngineUpdate =
  | {type: 'delta'; channel: 'text' | 'reasoning'; text: string}
  | {type: 'event'; event: SessionEvent};

export interface RunParams {
  sessionId: string;
  profileId: string;
  text: string;
  harness: HarnessSpec;
  /** Prompt text that belongs to this turn, not to the bot. */
  instruction?: string;
  /** Images this message carries, as paths relative to the Space. */
  attachments?: readonly Attachment[];
  /** How the model was chosen, when routing chose it. */
  route?: TurnRoute;
  /** The price the opening froze, so the turn's cost survives a resume. */
  pricing?: TokenPrice;
  /** A run nobody was watching: a scheduled job, today. */
  unattended?: boolean;
  /** Session metadata, when this turn is the first in a new conversation. */
  session?: {title: string; spaceId?: string; purpose?: 'bot-builder'};
}

export interface ApproveParams {
  sessionId: string;
  callId: string;
  confirmed: boolean;
  payload?: Record<string, unknown>;
  /**
   * The resolved harness for the turn being resumed.
   *
   * The log records the version and hash, not the whole spec; the runtime owns
   * the version store and resolves it again. Passing it in keeps that ownership
   * where it belongs and means a resume cannot silently run under a newer spec
   * than the turn it is finishing.
   */
  harness: HarnessSpec;
}

export class TurnBusyError extends Error {
  constructor() {
    super('A turn is already running in this conversation.');
    this.name = 'TurnBusyError';
  }
}

export class HarnessChangedError extends Error {
  constructor() {
    super(
      'The bot’s instructions changed while this call was waiting. Start a new turn; this approval cannot be resumed safely.',
    );
    this.name = 'HarnessChangedError';
  }
}

export class GateNotFoundError extends Error {
  constructor(callId: string) {
    super(`No approval is waiting for call ${callId}.`);
    this.name = 'GateNotFoundError';
  }
}

interface TurnState {
  turnId: string;
  sessionId: string;
  profileId: string;
  controller: AbortController;
  timedOut: boolean;
  /** When the invocation that owns this state began, for `durationMs`. */
  startedAtMs: number;
  steps: number;
  toolCalls: number;
  toolErrors: number;
  approvals: number;
  gates: Set<string>;
  /** Calls that have been offered and have no result yet. */
  calls: Map<string, string>;
  text: string;
  reasoning: string;
  /**
   * When the current thought stream began, and how long the thought has taken.
   *
   * The clock keeps running while the model thinks and stops when it starts
   * answering or reaches for a tool: "Thought for 8s" is the time spent on the
   * private channel, not the time the whole turn took. Both fields are reset
   * when a response is stored, because the next one starts its own thought.
   */
  thoughtStartedAtMs?: number;
  thoughtMs: number;
  /**
   * The reasoning of a response that carried no words.
   *
   * `text` and `reasoning` are cleared after every response, because the next
   * one starts new. This keeps the last silent response's thinking, which is the
   * only thing a recovery has to work from.
   */
  silentReasoning?: string;
  visibleText: boolean;
  /** What the turn has spent, including the requests before an approval gate. */
  usage?: TokenUsage;
  /** The price the opening froze, for the tokens this invocation uses. */
  pricing?: TokenPrice;
  failure?: {message: string; code?: string};
}

export interface TurnEngineOptions {
  store: EventStore;
  driver: TurnDriver;
  /**
   * A plugin's prompt check, for the turns that begin here.
   *
   * Only the prompt half: a tool hook belongs in the driver, where the call and
   * its approval are. A error in this hook is logged by the implementation and
   * allowed; a plugin that cannot answer must not brick every turn.
   */
  hooks?: Pick<TurnHooks, 'userPrompt'>;
  now?: () => Date;
  createId?: () => string;
}

export class TurnEngine {
  private readonly store: EventStore;
  private readonly driver: TurnDriver;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly hooks: Pick<TurnHooks, 'userPrompt'> | undefined;
  private readonly active = new Map<string, TurnState>();
  /**
   * Sessions with a run or approve that has started but has not yet reached
   * `drive`.
   *
   * `run` and `approve` both await the log before they own the session, so two
   * callers could otherwise pass the busy check together and both append an
   * opening. Reserving the session before the first await is what makes "one
   * turn at a time" a fact rather than a race.
   */
  private readonly starting = new Set<string>();

  constructor(options: TurnEngineOptions) {
    this.store = options.store;
    this.driver = options.driver;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? (() => randomUUID());
    this.hooks = options.hooks;
  }

  isRunning(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  private isBusy(sessionId: string): boolean {
    return this.active.has(sessionId) || this.starting.has(sessionId);
  }

  async pendingGates(
    sessionId: string,
  ): Promise<ReturnType<typeof pendingGatesIn>> {
    return pendingGatesIn(await this.store.read(sessionId));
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

  async *run(params: RunParams): AsyncGenerator<EngineUpdate> {
    if (this.isBusy(params.sessionId)) {
      throw new TurnBusyError();
    }
    this.starting.add(params.sessionId);
    try {
      /*
       * Starting a turn is what abandons the previous one's unanswered cards. The
       * synthetic results are written before the user's new message so the next
       * provider request replays a conversation in which every call was answered.
       */
      await this.closeAbandoned(params.sessionId);
      const before = await this.store.read(params.sessionId);
      const turnId = this.createId();

      const opening: SessionEvent[] = [];
      if (!before.some((event) => event.type === 'session.created')) {
        opening.push({
          ...this.stamp(params.sessionId),
          type: 'session.created',
          profileId: params.profileId,
          title: params.session?.title ?? titleFor(params.text),
          ...(params.session?.spaceId === undefined
            ? {}
            : {spaceId: params.session.spaceId}),
          ...(params.session?.purpose === undefined
            ? {}
            : {purpose: params.session.purpose}),
        });
      }
      opening.push(
        {
          ...this.stamp(params.sessionId),
          turnId,
          type: 'user.message',
          text: params.text,
          ...(params.attachments === undefined ||
          params.attachments.length === 0
            ? {}
            : {attachments: [...params.attachments]}),
        },
        {
          ...this.stamp(params.sessionId),
          turnId,
          type: 'turn.started',
          profileId: params.profileId,
          harnessVersion: params.harness.version,
          harnessHash: harnessHash(params.harness),
          model: modelPair(params.harness.model),
          ...(params.route === undefined ? {} : {route: params.route}),
          ...(params.pricing === undefined ? {} : {pricing: params.pricing}),
          ...(params.unattended === true ? {unattended: true} : {}),
          ...(params.instruction === undefined
            ? {}
            : {instruction: params.instruction}),
        },
      );
      await this.append(params.sessionId, opening);
      for (const event of opening) {
        yield {type: 'event', event};
      }

      yield* this.drive({
        sessionId: params.sessionId,
        turnId,
        profileId: params.profileId,
        harness: params.harness,
        history: [...before, ...opening],
        mode: 'run',
        text: params.text,
        ...(params.pricing === undefined ? {} : {pricing: params.pricing}),
        ...(params.attachments === undefined || params.attachments.length === 0
          ? {}
          : {attachments: [...params.attachments]}),
        ...(params.instruction === undefined
          ? {}
          : {instruction: params.instruction}),
      });
    } finally {
      this.starting.delete(params.sessionId);
    }
  }

  async *approve(params: ApproveParams): AsyncGenerator<EngineUpdate> {
    if (this.isBusy(params.sessionId)) {
      throw new TurnBusyError();
    }
    this.starting.add(params.sessionId);
    try {
      const before = await this.store.read(params.sessionId);
      const turnId = newestTurnId(before);
      if (turnId === undefined) {
        throw new GateNotFoundError(params.callId);
      }
      const gate = pendingGatesIn(before).find(
        (candidate) => candidate.callId === params.callId,
      );
      if (gate === undefined) {
        throw new GateNotFoundError(params.callId);
      }
      const begun = before.find(
        (event) => event.type === 'turn.started' && event.turnId === turnId,
      );
      if (
        begun?.type === 'turn.started' &&
        begun.harnessHash !== harnessHash(params.harness)
      ) {
        throw new HarnessChangedError();
      }

      const decision: SessionEvent = {
        ...this.stamp(params.sessionId),
        turnId,
        type: 'approval.decided',
        callId: params.callId,
        ...(gate.confirmationId === undefined
          ? {}
          : {confirmationId: gate.confirmationId}),
        confirmed: params.confirmed,
        ...(params.payload === undefined ? {} : {payload: params.payload}),
      };
      await this.append(params.sessionId, [decision]);
      yield {type: 'event', event: decision};

      const after = await this.store.read(params.sessionId);
      if (!roundDecided(after)) {
        // Other cards in this round are still unanswered. The click is recorded;
        // the turn resumes when the last one is.
        return;
      }
      const decisions: GateDecision[] = [...decisionsIn(after)].map(
        ([callId, decision]) => ({
          callId,
          confirmed: decision.confirmed,
          ...(decision.payload === undefined
            ? {}
            : {payload: decision.payload}),
        }),
      );
      const profileId = params.harness.id;
      const harness = params.harness;
      const started = after.find(
        (event) => event.type === 'turn.started' && event.turnId === turnId,
      );
      yield* this.drive({
        sessionId: params.sessionId,
        turnId,
        profileId,
        harness,
        history: after,
        mode: 'resume',
        decisions,
        ...(started?.type !== 'turn.started' || started.pricing === undefined
          ? {}
          : {pricing: started.pricing}),
        ...(started?.type !== 'turn.started' ||
        started.instruction === undefined
          ? {}
          : {instruction: started.instruction}),
      });
    } finally {
      this.starting.delete(params.sessionId);
    }
  }

  private async *drive(params: {
    sessionId: string;
    turnId: string;
    profileId: string;
    harness: HarnessSpec;
    history: readonly SessionEvent[];
    mode: 'run' | 'resume';
    text?: string;
    instruction?: string;
    attachments?: readonly Attachment[];
    decisions?: readonly GateDecision[];
    pricing?: TokenPrice;
  }): AsyncGenerator<EngineUpdate> {
    const state: TurnState = {
      turnId: params.turnId,
      sessionId: params.sessionId,
      profileId: params.profileId,
      controller: new AbortController(),
      timedOut: false,
      startedAtMs: this.now().getTime(),
      steps: 0,
      toolCalls: 0,
      toolErrors: 0,
      approvals: 0,
      gates: new Set(),
      calls: new Map(),
      text: '',
      reasoning: '',
      thoughtMs: 0,
      visibleText: false,
      ...(params.pricing === undefined ? {} : {pricing: params.pricing}),
    };
    this.seedCalls(state, params.history);
    this.active.set(params.sessionId, state);

    const timer = setTimeout(() => {
      state.timedOut = true;
      state.controller.abort();
    }, params.harness.tools.budgets.timeoutMs);

    try {
      if (params.mode === 'run' && this.hooks !== undefined) {
        /*
         * A plugin may stop the turn before a model request. The user's message
         * and `turn.started` are already written, so the conversation has the
         * question and a failed turn that says who stopped it — not a message
         * that vanished.
         */
        try {
          const decision = await this.hooks.userPrompt({
            sessionId: params.sessionId,
            profileId: params.profileId,
            text: params.text ?? '',
            signal: state.controller.signal,
          });
          if (decision.decision === 'block') {
            yield* this.fail(
              state,
              'plugin-blocked',
              decision.reason ?? 'A plugin stopped this turn.',
            );
            return;
          }
        } catch {
          // Fail open: a broken prompt hook is a plugin's bug, not a reason
          // every conversation stops answering.
        }
      }

      const source =
        params.mode === 'run'
          ? this.driver.run({
              sessionId: params.sessionId,
              turnId: params.turnId,
              profileId: params.profileId,
              text: params.text ?? '',
              harness: params.harness,
              history: params.history,
              ...(params.instruction === undefined
                ? {}
                : {instruction: params.instruction}),
              ...(params.attachments === undefined
                ? {}
                : {attachments: params.attachments}),
              signal: state.controller.signal,
            })
          : this.driver.resume({
              sessionId: params.sessionId,
              turnId: params.turnId,
              profileId: params.profileId,
              harness: params.harness,
              history: params.history,
              decisions: params.decisions ?? [],
              ...(params.instruction === undefined
                ? {}
                : {instruction: params.instruction}),
              signal: state.controller.signal,
            });

      for await (const event of source) {
        if (event.type === 'done') {
          break;
        }
        yield* this.consume(event, state, params);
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

    try {
      if (state.timedOut) {
        yield* this.endTimedOut(params, state);
        return;
      }
      if (state.failure !== undefined) {
        for (const event of await this.closeDangling(
          params.sessionId,
          params.turnId,
          'The turn failed before this call returned.',
        )) {
          yield {type: 'event', event};
        }
        yield* this.fail(
          state,
          state.failure.code ?? 'turn',
          state.failure.message,
        );
        return;
      }
      if (state.controller.signal.aborted) {
        yield* this.stop(params, state);
        return;
      }
      if (state.gates.size > 0) {
        /*
         * Waiting is a real outcome, not a completion. The gate cards are in the
         * log; leaving the turn without a terminal event is what makes a reload
         * show the same cards and a new message abandon them.
         */
        return;
      }
      /*
       * A turn that offered no visible words and no card is the silence failure
       * from v1: ADK calls a reasoning-only turn complete, and the window would
       * draw an empty bubble. Before it is reported, the model is asked once
       * more — with its own reasoning handed back — because in the observed
       * failure the answer existed and was only ever put in the private channel.
       * The recovery runs here, inside the invocation, because `this.active` is
       * the one-turn-at-a-time lock: releasing it first would let a scheduled
       * job write to this conversation while the rescue was still running.
       */
      if (!state.visibleText) {
        const recovered = await this.recoverSilentTurn(params, state);
        if (recovered !== undefined) {
          yield {type: 'event', event: recovered};
        }
      }
      /*
       * The rescue is one more model request inside this invocation, so the
       * turn's clock covers it and a Stop during it is still a Stop. The reply
       * that landed after either one was discarded by the rescue itself, so
       * this only decides which terminal event the person gets: the timeout
       * they were already owed, or the aborted turn they asked for.
       */
      if (state.timedOut) {
        yield* this.endTimedOut(params, state);
        return;
      }
      if (!state.visibleText && state.controller.signal.aborted) {
        yield* this.stop(params, state);
        return;
      }
      if (!state.visibleText) {
        for (const event of await this.closeDangling(
          params.sessionId,
          params.turnId,
          'The turn produced no reply.',
        )) {
          yield {type: 'event', event};
        }
        yield* this.fail(
          state,
          'silent',
          'The model returned no reply. Try again, or rephrase the request.',
        );
        return;
      }
      for (const event of await this.closeDangling(
        params.sessionId,
        params.turnId,
        'The turn ended before this call returned.',
      )) {
        yield {type: 'event', event};
      }
      const completed: SessionEvent = {
        ...this.stamp(params.sessionId),
        turnId: params.turnId,
        type: 'turn.completed',
        ...(state.usage === undefined ? {} : {usage: state.usage}),
        ...(this.costOf(state) === undefined
          ? {}
          : {costMicroUsd: this.costOf(state)}),
        outcome: this.outcome(state),
      };
      await this.append(params.sessionId, [completed]);
      yield {type: 'event', event: completed};
    } finally {
      // The rescue runs before this, so the turn's budget covers it: clearing
      // the timer with the driver loop would let a rescue hold the one-turn lock
      // for as long as the endpoint stayed quiet.
      clearTimeout(timer);
      this.active.delete(params.sessionId);
    }
  }

  /** The cost of the invocation that is ending, for its terminal event. */
  private outcome(state: TurnState): TurnOutcome {
    return {
      steps: state.steps,
      toolCalls: state.toolCalls,
      toolErrors: state.toolErrors,
      approvals: state.approvals,
      durationMs: Math.max(0, this.now().getTime() - state.startedAtMs),
    };
  }

  /**
   * What the invocation's tokens cost at the price the opening froze.
   *
   * Absent when either half is missing: a provider that reports no usage and a
   * model nobody has priced are different unknowns, and a zero would claim the
   * turn was free.
   */
  private costOf(state: TurnState): number | undefined {
    return state.usage === undefined || state.pricing === undefined
      ? undefined
      : costMicroUsd(state.usage, state.pricing);
  }

  private async *fail(
    state: TurnState,
    code: string,
    message: string,
  ): AsyncGenerator<EngineUpdate> {
    const event: SessionEvent = {
      ...this.stamp(state.sessionId),
      turnId: state.turnId,
      type: 'turn.failed',
      code,
      message,
      ...(state.usage === undefined ? {} : {usage: state.usage}),
      ...(this.costOf(state) === undefined
        ? {}
        : {costMicroUsd: this.costOf(state)}),
      outcome: this.outcome(state),
    };
    await this.append(state.sessionId, [event]);
    yield {type: 'event', event};
  }

  /** The terminal event for a turn whose wall-clock budget ran out. */
  private async *endTimedOut(
    params: {sessionId: string; turnId: string},
    state: TurnState,
  ): AsyncGenerator<EngineUpdate> {
    for (const event of await this.closeDangling(
      params.sessionId,
      params.turnId,
      'The turn ran out of time before this call returned.',
    )) {
      yield {type: 'event', event};
    }
    yield* this.fail(
      state,
      'timeout',
      'The turn ran out of time. Try a smaller request, or raise the time ' +
        'budget for this bot.',
    );
  }

  /**
   * The turn the person stopped.
   *
   * One implementation for both places it can happen: before the driver yields
   * anything, and during a rescue after it has. A stopped turn still owes every
   * offered call an answer, and still ends with a terminal event.
   */
  private async *stop(
    params: {sessionId: string; turnId: string},
    state: TurnState,
  ): AsyncGenerator<EngineUpdate> {
    for (const event of await this.closeDangling(
      params.sessionId,
      params.turnId,
      'The turn was stopped before this call returned.',
    )) {
      yield {type: 'event', event};
    }
    const event: SessionEvent = {
      ...this.stamp(params.sessionId),
      turnId: params.turnId,
      type: 'turn.aborted',
      ...(state.usage === undefined ? {} : {usage: state.usage}),
      ...(this.costOf(state) === undefined
        ? {}
        : {costMicroUsd: this.costOf(state)}),
      outcome: this.outcome(state),
    };
    await this.append(params.sessionId, [event]);
    yield {type: 'event', event};
  }

  /**
   * Asks the model once more for the answer it thought instead of said.
   *
   * A local model can end a response with nothing but reasoning: no words and no
   * tool call. The window would then draw an empty bubble and the person would
   * be told the model "returned no reply", which is true but useless — the
   * answer usually exists and was only put in the private channel. The observed
   * failure is exactly that: two turns of work, a file written, then a
   * reasoning-only response whose 122 tokens ended by deciding what to change.
   *
   * The reasoning tail goes back to the model with the person's own message, so
   * the second request is the same conversation continued rather than a new
   * question. The words are stored as an ordinary model message, because the
   * window re-reads the transcript the moment the turn ends and a streamed-only
   * reply would vanish on the reload that follows it.
   *
   * Returns `undefined` when there is nothing to show, including when the driver
   * cannot recover at all, or when the person stopped (or the budget ran out)
   * while it was in flight. A model that says nothing twice is a real signal, and
   * the turn is then reported as failed rather than dressed up as an answer.
   */
  private async recoverSilentTurn(
    params: {
      sessionId: string;
      turnId: string;
      profileId: string;
      harness: HarnessSpec;
      history: readonly SessionEvent[];
      text?: string;
    },
    state: TurnState,
  ): Promise<SessionEvent | undefined> {
    if (this.driver.recover === undefined) {
      return undefined;
    }
    /*
     * A resumed turn has no `text` of its own: the approval was the message, and
     * what the model answers still belongs to the person's question from the
     * turn's opening. Reading it back from the log keeps the rescue attached to
     * the conversation the model was already having.
     */
    const text =
      params.text ??
      [...params.history]
        .reverse()
        .find(
          (event): event is Extract<SessionEvent, {type: 'user.message'}> =>
            event.type === 'user.message' && turnIdOf(event) === params.turnId,
        )?.text ??
      '';
    let answer: string;
    try {
      answer = (
        await this.driver.recover({
          sessionId: params.sessionId,
          turnId: params.turnId,
          profileId: params.profileId,
          harness: params.harness,
          text,
          reasoning: state.silentReasoning ?? '',
          signal: state.controller.signal,
        })
      ).trim();
    } catch {
      /*
       * A failed rescue is not a failed turn of its own: the turn is already
       * over, and the only thing left to decide is what the person is told.
       */
      return undefined;
    }
    /*
     * The words can also arrive just after a Stop or the turn's deadline: the
     * request is one more thing the signal cancels, but a driver whose transport
     * finished first would hand back a reply anyway. Storing it would leave an
     * answer in a turn the person ended and report it as completed. A stopped
     * turn keeps no answer, the same way a stopped stream keeps no partial text —
     * `drive` then writes the aborted or timed-out ending the signal asked for.
     */
    if (state.controller.signal.aborted) {
      return undefined;
    }
    if (answer.length === 0) {
      return undefined;
    }
    const assistant: SessionEvent = {
      ...this.stamp(params.sessionId),
      turnId: params.turnId,
      type: 'assistant.message',
      author: params.harness.identity.name,
      agentId: params.harness.id,
      text: answer,
    };
    await this.append(params.sessionId, [assistant]);
    state.visibleText = true;
    return assistant;
  }

  private async *consume(
    event: DriverEvent,
    state: TurnState,
    params: {
      sessionId: string;
      turnId: string;
      harness: HarnessSpec;
    },
  ): AsyncGenerator<EngineUpdate> {
    switch (event.type) {
      case 'step': {
        state.steps += 1;
        if (state.steps > params.harness.tools.budgets.maxSteps) {
          state.failure = {
            code: 'steps',
            message:
              `The turn used its ${params.harness.tools.budgets.maxSteps} ` +
              'model steps before it finished.',
          };
        }
        return;
      }
      case 'text': {
        if (event.partial) {
          // The first visible word is the end of the thought: whatever arrives
          // after it is the answer being written, not more thinking.
          this.closeThought(state);
          state.text += event.text;
          yield {type: 'delta', channel: 'text', text: event.text};
        } else {
          state.text = event.text;
        }
        return;
      }
      case 'reasoning': {
        if (event.partial) {
          state.thoughtStartedAtMs ??= this.now().getTime();
          state.reasoning += event.text;
          yield {type: 'delta', channel: 'reasoning', text: event.text};
        } else {
          state.reasoning = event.text;
        }
        return;
      }
      case 'message': {
        // A provider that streamed nothing still finishes its thought here.
        this.closeThought(state);
        const text = event.text.trim().length > 0 ? event.text : state.text;
        const reasoning = event.reasoning ?? state.reasoning;
        if (text.trim().length === 0) {
          // A model response with no words is not persisted as an empty bubble.
          // The turn outcome decides whether it is silence or a tool-only step.
          // The reasoning is kept aside first: if the turn ends here, it is the
          // only thing a recovery has to work from.
          state.text = '';
          state.silentReasoning = reasoning;
          state.reasoning = '';
          state.thoughtMs = 0;
          return;
        }
        state.visibleText = true;
        state.silentReasoning = undefined;
        const assistant: SessionEvent = {
          ...this.stamp(params.sessionId),
          turnId: params.turnId,
          type: 'assistant.message',
          author: params.harness.identity.name,
          agentId: params.harness.id,
          text,
          ...(reasoning.trim().length === 0
            ? {}
            : {
                reasoning,
                ...(state.thoughtMs === 0 ? {} : {reasoningMs: state.thoughtMs}),
              }),
        };
        await this.append(params.sessionId, [assistant]);
        state.text = '';
        state.reasoning = '';
        state.thoughtMs = 0;
        yield {type: 'event', event: assistant};
        return;
      }
      case 'tool.call': {
        // A tool call is the model acting rather than thinking; the thought
        // ends here and the time it took is kept for the reply it will follow.
        this.closeThought(state);
        state.toolCalls += 1;
        state.calls.set(event.callId, event.tool);
        if (state.toolCalls > params.harness.tools.budgets.maxToolCalls) {
          state.failure = {
            code: 'tools',
            message:
              `The turn used its ${params.harness.tools.budgets.maxToolCalls} ` +
              'tool calls before it finished.',
          };
        }
        const call: SessionEvent = {
          ...this.stamp(params.sessionId),
          turnId: params.turnId,
          type: 'tool.call',
          callId: event.callId,
          tool: event.tool,
          args: event.args,
          author: params.harness.identity.name,
          agentId: params.harness.id,
        };
        await this.append(params.sessionId, [call]);
        yield {type: 'event', event: call};
        return;
      }
      case 'tool.result': {
        state.calls.delete(event.callId);
        state.gates.delete(event.callId);
        /*
         * Only a driver result reaches here, so this is a tool answering. The
         * synthetic results `closeDangling` writes never pass through `consume`;
         * counting those would make every stopped turn look like a turn full of
         * broken tools, which is the opposite of the signal a proposal needs.
         */
        if (!event.ok) {
          state.toolErrors += 1;
        }
        const result: SessionEvent = {
          ...this.stamp(params.sessionId),
          turnId: params.turnId,
          type: 'tool.result',
          callId: event.callId,
          tool: event.tool,
          ok: event.ok,
          result: event.result,
          agentId: params.harness.id,
        };
        await this.append(params.sessionId, [result]);
        yield {type: 'event', event: result};
        return;
      }
      case 'approval.request': {
        state.toolCalls += 1;
        state.approvals += 1;
        state.gates.add(event.callId);
        state.calls.set(event.callId, event.tool);
        if (state.toolCalls > params.harness.tools.budgets.maxToolCalls) {
          state.failure = {
            code: 'tools',
            message:
              `The turn used its ${params.harness.tools.budgets.maxToolCalls} ` +
              'tool calls before it finished.',
          };
        }
        const gate: SessionEvent = {
          ...this.stamp(params.sessionId),
          turnId: params.turnId,
          type: 'approval.requested',
          callId: event.callId,
          ...(event.confirmationId === undefined
            ? {}
            : {confirmationId: event.confirmationId}),
          tool: event.tool,
          args: event.args,
          ...(event.hint === undefined ? {} : {hint: event.hint}),
          ...(state.usage === undefined ? {} : {usage: state.usage}),
          author: params.harness.identity.name,
          agentId: params.harness.id,
        };
        await this.append(params.sessionId, [gate]);
        yield {type: 'event', event: gate};
        return;
      }
      case 'usage': {
        /*
         * Summed, not replaced: one turn can make several model requests
         * (a tool round-trip is another one), and each is billed its own prompt.
         * Keeping only the last request's counts made a three-step turn report
         * a third of what it used.
         */
        state.usage = addUsage(state.usage, event.usage);
        return;
      }
      case 'error': {
        state.failure = {
          message: event.message,
          ...(event.code === undefined ? {} : {code: event.code}),
        };
        return;
      }
      case 'done': {
        return;
      }
    }
  }

  /**
   * Stops the thought clock, adding what it measured.
   *
   * Idempotent: the first stop after a thought is the only one that counts, so
   * a text chunk, a tool call and the response that follows cannot charge the
   * same seconds three times.
   */
  private closeThought(state: TurnState): void {
    if (state.thoughtStartedAtMs === undefined) {
      return;
    }
    state.thoughtMs += Math.max(
      0,
      this.now().getTime() - state.thoughtStartedAtMs,
    );
    state.thoughtStartedAtMs = undefined;
  }

  /**
   * Every call the turn offered and never answered becomes a synthetic result.
   *
   * The provider refuses a conversation whose assistant message carries a call
   * with no result, on this turn and every later one. A stopped turn, a failed
   * one and a gate the user walked away from are exactly the cases where the
   * result never arrived, so closing them is what keeps the next turn possible.
   * `synthetic` is how the user can tell the tool did not answer.
   */
  private async closeDangling(
    sessionId: string,
    turnId: string,
    message: string,
  ): Promise<SessionEvent[]> {
    const events = await this.store.read(sessionId);
    const turn = events.filter((event) => turnIdOf(event) === turnId);
    const answered = new Set(
      turn
        .filter((event) => event.type === 'tool.result')
        .map((event) => event.callId),
    );
    const decided = new Set(
      turn
        .filter((event) => event.type === 'approval.decided')
        .map((event) => event.callId),
    );

    /*
     * A card nobody answered is declined, not left open. The confirmation call
     * is a provider-level function call like any other; without a response the
     * next request is invalid. The tool call beside it then gets a result too,
     * because the provider also requires one per issued call.
     */
    const decisions: SessionEvent[] = turn
      .filter(
        (event): event is Extract<SessionEvent, {type: 'approval.requested'}> =>
          event.type === 'approval.requested' && !decided.has(event.callId),
      )
      .map((event) => ({
        ...this.stamp(sessionId),
        turnId,
        type: 'approval.decided',
        callId: event.callId,
        ...(event.confirmationId === undefined
          ? {}
          : {confirmationId: event.confirmationId}),
        confirmed: false,
        synthetic: true,
      }));

    const calls = new Map<string, string>();
    for (const event of turn) {
      if (
        (event.type === 'tool.call' || event.type === 'approval.requested') &&
        !answered.has(event.callId)
      ) {
        calls.set(event.callId, event.tool);
      }
    }
    const results: SessionEvent[] = [...calls].map(([callId, tool]) => ({
      ...this.stamp(sessionId),
      turnId,
      type: 'tool.result',
      callId,
      tool,
      ok: false,
      result: message,
      synthetic: true,
    }));
    if (decisions.length === 0 && results.length === 0) {
      return [];
    }
    const closing = [...decisions, ...results];
    await this.append(sessionId, closing);
    return closing;
  }

  /**
   * Closes the previous turn's unanswered calls before a new turn begins.
   *
   * This is the "a new message abandons the card" rule from the other side: the
   * card is not just hidden, its call is answered on the wire so the next
   * request is valid.
   */
  private async closeAbandoned(sessionId: string): Promise<void> {
    const events = await this.store.read(sessionId);
    const turnId = newestTurnId(events);
    if (turnId === undefined) {
      return;
    }
    const turn = events.filter((event) => turnIdOf(event) === turnId);
    if (
      turn.some(
        (event) =>
          event.type === 'turn.completed' ||
          event.type === 'turn.failed' ||
          event.type === 'turn.aborted',
      )
    ) {
      return;
    }
    await this.closeDangling(
      sessionId,
      turnId,
      'The user moved on before this call was answered.',
    );
  }

  private seedCalls(state: TurnState, history: readonly SessionEvent[]): void {
    const turn = history.filter((event) => turnIdOf(event) === state.turnId);
    const answered = new Set(
      turn
        .filter((event) => event.type === 'tool.result')
        .map((event) => event.callId),
    );
    for (const event of turn) {
      if (
        (event.type === 'tool.call' || event.type === 'approval.requested') &&
        !answered.has(event.callId)
      ) {
        state.calls.set(event.callId, event.tool);
      }
    }
    /*
     * A gate holds the usage spent before it, because a paused turn has no
     * terminal event to carry it. The newest card is the total through every
     * round so far: each invocation starts from the previous card's figure, and
     * several cards in one round hold the same cumulative number rather than
     * one slice each.
     */
    const gated = [...turn]
      .reverse()
      .find(
        (event): event is Extract<SessionEvent, {type: 'approval.requested'}> =>
          event.type === 'approval.requested' && event.usage !== undefined,
      );
    if (gated?.usage !== undefined) {
      state.usage = gated.usage;
    }
  }

  private stamp(sessionId: string): {
    id: string;
    sessionId: string;
    at: string;
  } {
    return {
      id: this.createId(),
      sessionId,
      at: this.now().toISOString(),
    };
  }

  private async append(
    sessionId: string,
    events: readonly SessionEvent[],
  ): Promise<void> {
    if (events.length > 0) {
      await this.store.append(sessionId, events);
    }
  }
}

function modelPair(model: AgentModel): AgentModel {
  return {provider: model.provider, model: model.model};
}

function titleFor(text: string): string {
  const title = text.replace(/\s+/g, ' ').trim().slice(0, 80);
  return title.length === 0 ? 'New chat' : title;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as {cause?: unknown}).cause;
    if (cause instanceof Error && cause.message.length > 0) {
      return `${error.message} (${cause.message})`;
    }
    return error.message;
  }
  return String(error);
}
