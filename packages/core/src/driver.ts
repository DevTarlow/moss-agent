/**
 * The seam between the turn state machine and whatever produces the model's work.
 *
 * The engine owns the log, the gates, the budgets and the outcome. A driver owns
 * one invocation: ask the model, run the tools it asks for, stream what comes
 * back. Today only the scripted driver exists, which is the point — the machine
 * is finished and tested before a model is connected to it.
 *
 * The driver never writes the log. It yields facts; the engine decides which of
 * them are durable, in what order, and what to do when the driver stops at a gate
 * or fails.
 */
import type {SessionEvent, TurnMode} from './events.js';
import type {GatePreview} from './protocol.js';

export interface GateDecision {
  callId: string;
  confirmed: boolean;
}

export interface QuestionAnswer {
  callId: string;
  answer: string;
}

export interface DriverRun {
  sessionId: string;
  turnId: string;
  /**
   * The space this conversation works in, read from its own log.
   *
   * An opaque id rather than a path: the driver resolves it through the seam that
   * already knows where folders are, so the core never learns what a Space is beyond
   * the fact that a conversation names one.
   */
  spaceId?: string;
  /** Specialist Bot running this turn (defaults to 'moss'). */
  botId?: string;
  /** Display name of the Bot answering this turn. */
  agentName?: string;
  /** The person's message for this turn. */
  text: string;
  /** The conversation as it stood before this turn, oldest first. */
  history: readonly SessionEvent[];
  /**
   * A sentence from the harness, sent as the last thing the model reads.
   *
   * Only the continuation of a turn that ended on a promise carries one: the model
   * announced a call and made none, so it is told that in words and given the tools
   * again. It is not a stored event — the person never said it, and a log that
   * recorded it as theirs would be a conversation claiming words nobody spoke.
   */
  nudge?: string;
  /** Optional turn mode (`plan` restricts offered tools to read-only). */
  mode?: TurnMode;
  /** Drains any mid-turn follow-up messages the person sent while running. */
  drainSteer?: () => string[];
  signal: AbortSignal;
}

export interface DriverResume {
  sessionId: string;
  turnId: string;
  /** Carried through the pause, because a resumed call runs in the same folder. */
  spaceId?: string;
  botId?: string;
  agentName?: string;
  history: readonly SessionEvent[];
  decisions: readonly GateDecision[];
  questionAnswers?: readonly QuestionAnswer[];
  mode?: TurnMode;
  drainSteer?: () => string[];
  signal: AbortSignal;
}

export type DriverEvent =
  /** One model request. The engine counts these against the step budget. */
  | {type: 'step'}
  | {type: 'text'; text: string; partial: boolean}
  | {type: 'reasoning'; text: string; partial: boolean}
  /**
   * The end of one model response.
   *
   * A response may be followed by tool calls and another response, so the engine
   * cannot persist on the first text it sees. The driver assembles a response and
   * emits this once; partial text before it is for the window only.
   */
  | {type: 'message'; text: string; reasoning?: string}
  | {
      type: 'tool.call';
      callId: string;
      tool: string;
      args: Record<string, unknown>;
    }
  | {
      type: 'tool.result';
      callId: string;
      tool: string;
      ok: boolean;
      result: unknown;
    }
  /**
   * A call that must be answered before it runs.
   *
   * The driver establishes this before yielding; the engine records the card and
   * the turn ends without a terminal event, which is what makes a reload show the
   * same card and a new message abandon it.
   */
  | {
      type: 'approval.request';
      callId: string;
      tool: string;
      args: Record<string, unknown>;
      hint?: string;
      /** What the card shows beside the sentence: the change itself. */
      preview?: GatePreview;
    }
  | {
      type: 'question.request';
      callId: string;
      question: string;
      options?: string[];
      allowFreeform?: boolean;
    }
  | {
      type: 'checkpoint.created';
      checkpointId: string;
      callId: string;
      tool: string;
      paths: string[];
    }
  | {type: 'user.steer'; text: string}
  | {type: 'error'; message: string; code?: string}
  | {type: 'done'};

export interface DriverRecover {
  history: readonly SessionEvent[];
  /** The conversation's space, so the rescued answer names the folder it is in. */
  spaceId?: string;
  botId?: string;
  /** The person's message for this turn; empty when the turn has none. */
  text: string;
  /**
   * What the model worked out and never said.
   *
   * This is the whole point of the request: in the observed failure the reasoning
   * ended by deciding what to answer, so the answer existed and was only ever put
   * in the private channel.
   */
  reasoning: string;
  signal: AbortSignal;
}

export interface TurnDriver {
  run(input: DriverRun): AsyncGenerator<DriverEvent>;
  resume(input: DriverResume): AsyncGenerator<DriverEvent>;
  /**
   * One plain request for the answer a silent turn thought but did not say.
   *
   * Optional because it is a rescue rather than part of a turn: a driver with no
   * model behind it cannot recover, and a scripted one says so by leaving this out.
   * Resolves to the words to store, or an empty string when there were none.
   */
  recover?(input: DriverRecover): Promise<string>;
}
