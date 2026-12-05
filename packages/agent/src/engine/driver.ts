/**
 * The seam between the turn state machine and whatever produces the model's
 * work.
 *
 * The engine owns the log, the gates, the budgets and the outcome. A driver owns
 * one invocation: ask the model, run the tools it asks for, stream what comes
 * back. Today the only real driver is ADK; a scripted driver is what the tests
 * use and what a future transport would implement.
 *
 * The driver never writes the log. It yields facts; the engine decides which of
 * them are durable, in what order, and what to do when the driver stops at a
 * gate or fails.
 */
import type {AgentModel, Attachment} from '@marimo/protocol';

import type {SessionEvent, TokenUsage} from './events.js';
import type {HarnessSpec} from '../harness/spec.js';

export interface DriverRun {
  sessionId: string;
  turnId: string;
  profileId: string;
  text: string;
  harness: HarnessSpec;
  /** The conversation as it stood before this turn. */
  history: readonly SessionEvent[];
  /** Prompt text for this turn only, when the surface that asked has any. */
  instruction?: string;
  /** Images this message carries, as paths relative to the working folder. */
  attachments?: readonly Attachment[];
  signal: AbortSignal;
}

export interface GateDecision {
  callId: string;
  confirmed: boolean;
  payload?: Record<string, unknown>;
}

export interface DriverResume {
  sessionId: string;
  turnId: string;
  profileId: string;
  harness: HarnessSpec;
  /** The conversation including the approval decisions just recorded. */
  history: readonly SessionEvent[];
  decisions: readonly GateDecision[];
  /** The instruction stored when the turn began, replayed on resume. */
  instruction?: string;
  signal: AbortSignal;
}

export interface DriverRecover {
  sessionId: string;
  turnId: string;
  profileId: string;
  harness: HarnessSpec;
  /** The person's message for this turn; empty for a turn that has none. */
  text: string;
  /**
   * What the model worked out and never said.
   *
   * This is the whole point of the request: in the observed failure the
   * reasoning ended by deciding to ask the person something, so the answer
   * existed and was only ever put in the private channel.
   */
  reasoning: string;
  signal: AbortSignal;
}

export type DriverEvent =
  /** One model request. The engine counts these against `maxSteps`. */
  | {type: 'step'}
  | {type: 'text'; text: string; partial: boolean}
  | {type: 'reasoning'; text: string; partial: boolean}
  /**
   * The end of one model response.
   *
   * A response may be followed by tool calls and another response, so the engine
   * cannot persist on the first text it sees. The driver assembles the response
   * and emits this once; partial text before it is for the window only.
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
  | {
      type: 'approval.request';
      /**
       * The tool call the gate is about. This is what the window shows and what
       * the engine keys the gate on.
       */
      callId: string;
      /**
       * The provider's confirmation call id, when it has one.
       *
       * ADK wraps a gated call in an `adk_request_confirmation` call with an id
       * of its own; the decision has to answer *that* id, while the tool result
       * later answers `callId`. Keeping both is what lets a stored conversation
       * be replayed without losing the link.
       */
      confirmationId?: string;
      tool: string;
      args: Record<string, unknown>;
      hint?: string;
    }
  | {type: 'usage'; usage: TokenUsage}
  | {type: 'error'; message: string; code?: string}
  | {type: 'done'};

export interface TurnDriver {
  run(input: DriverRun): AsyncIterable<DriverEvent>;
  resume(input: DriverResume): AsyncIterable<DriverEvent>;
  /**
   * One plain request for the answer a silent turn thought but did not say.
   *
   * Optional because it is a rescue rather than part of a turn: a driver with
   * no model behind it cannot recover, and a synthetic one in a test says so by
   * leaving this out. Resolves to the words to store, or an empty string when
   * the model had nothing to add — the engine then reports the turn as failed.
   */
  recover?(input: DriverRecover): Promise<string>;
}

/** The model a turn is actually using, for the log and the trace. */
export type DriverModel = AgentModel;
