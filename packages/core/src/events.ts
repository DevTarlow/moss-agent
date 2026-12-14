/**
 * The canonical event log.
 *
 * A conversation is an append-only list of facts. The window projects them, the
 * engine derives what a paused turn is waiting on from them, and a restarted
 * process rebuilds the turn's state from them. Streaming deltas are not facts
 * and are never stored: the finished message is.
 *
 * This is the state machine. Nothing here holds a paused turn in memory, which
 * is what lets a reloaded window answer a card that a dead process raised.
 */
import {z} from 'zod';

const base = {
  id: z.string().min(1),
  sessionId: z.string().min(1),
  /** ISO 8601, from the engine's clock, so a log can be read in order. */
  at: z.string().min(1),
};

const turnBase = {
  ...base,
  turnId: z.string().min(1),
};

export const sessionCreatedSchema = z.object({
  ...base,
  type: z.literal('session.created'),
  title: z.string().min(1),
  /**
   * The folder this conversation works in, recorded once and never changed.
   *
   * Optional because a conversation written before spaces existed has none, and that
   * absence is a fact about the log rather than something to backfill: the file is
   * append-only, so the alternative would be rewriting somebody's history to say
   * something it never said.
   */
  spaceId: z.string().min(1).optional(),
  /** The Bot this conversation belongs to (absent for pre-bot sessions -> defaults to 'moss'). */
  botId: z.string().min(1).optional(),
  /** Conversation kind: 1-on-1 bot chat, multi-bot Team Room, or delegated subtask. */
  kind: z.enum(['direct', 'room', 'delegation']).optional(),
  /** Member Bot ids for a Team Room. */
  memberBotIds: z.array(z.string().min(1)).optional(),
  /** Default responding Bot id for a Team Room. */
  leadBotId: z.string().min(1).optional(),
  /** Parent session + call id when this session is a delegated subtask. */
  parentSessionId: z.string().min(1).optional(),
  parentCallId: z.string().min(1).optional(),
});

/**
 * A compaction: text standing in for the events before `coversThrough`.
 *
 * It is an event rather than a rewrite of the file so the log stays append-only,
 * which is the only reason a card raised before a compaction can still be answered
 * after one. The request builder starts from the newest summary and asks for
 * everything after it; the file keeps what was said.
 */
export const summarySchema = z.object({
  ...base,
  type: z.literal('summary'),
  text: z.string().min(1),
  /** The id of the last event this summary stands in for. */
  coversThrough: z.string().min(1),
  /** How many events it replaced, so the window can say what it is showing. */
  replaced: z.number().int().positive().optional(),
});

/**
 * A conversation's name, changed by the person.
 *
 * An event rather than a rewrite, because a conversation file is appended to and never
 * rewritten — that is what keeps a card raised before a compaction answerable after it.
 * The newest rename wins, and a conversation with none is titled by the message that
 * started it. Renaming is a fact about the conversation, so it lives where the
 * conversation lives; a list of names beside the files would be the second copy of the
 * rail that invariant 12 exists to forbid.
 */
export const sessionRenamedSchema = z.object({
  ...base,
  type: z.literal('session.renamed'),
  title: z.string().min(1),
});

/**
 * A conversation taken out of the rail, or put back.
 *
 * The file stays. Archive is the reversible half of "I am done with this", which is why
 * it exists beside delete rather than instead of it: one hides a conversation and the
 * other destroys it, and a person should not have to choose the second to get the first.
 */
export const sessionArchivedSchema = z.object({
  ...base,
  type: z.literal('session.archived'),
  archived: z.boolean(),
});

export const userMessageSchema = z.object({
  ...turnBase,
  type: z.literal('user.message'),
  text: z.string().min(1),
});

export const turnStartedSchema = z.object({
  ...turnBase,
  type: z.literal('turn.started'),
  /** Who answered, so a log read months later names the agent. */
  agentName: z.string().min(1),
  /** Bot profile id for this turn, when running as a specialist Bot. */
  botId: z.string().min(1).optional(),
  /** Optional turn mode: `plan` restricts tools to read-only exploration. */
  mode: z.enum(['normal', 'plan']).optional(),
});

export const assistantMessageSchema = z.object({
  ...turnBase,
  type: z.literal('assistant.message'),
  author: z.string().min(1),
  botId: z.string().min(1).optional(),
  text: z.string().min(1),
  /**
   * The model's private working, when it had any.
   *
   * Stored because the next request has to replay it: a template that expects
   * its own reasoning block back and does not get it produces a worse turn, and
   * some refuse the request outright.
   */
  reasoning: z.string().min(1).optional(),
  /** How long the response thought before it spoke. */
  reasoningMs: z.number().int().nonnegative().optional(),
});

export const toolCallSchema = z.object({
  ...turnBase,
  type: z.literal('tool.call'),
  callId: z.string().min(1),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
});

export const toolResultSchema = z.object({
  ...turnBase,
  type: z.literal('tool.result'),
  callId: z.string().min(1),
  tool: z.string().min(1),
  ok: z.boolean(),
  result: z.unknown(),
  /**
   * True when the engine wrote this to close a call nobody answered — an
   * aborted turn, a card the person walked away from. The model has to see an
   * answer; the person must be able to tell it was not the tool's.
   */
  synthetic: z.boolean().optional(),
});

/** The two sides of a change, as the card shows them. */
export const gatePreviewSchema = z.object({
  beforeLabel: z.string().optional(),
  before: z.string().optional(),
  afterLabel: z.string().optional(),
  after: z.string().optional(),
  note: z.string().optional(),
});

export const approvalRequestedSchema = z.object({
  ...turnBase,
  type: z.literal('approval.requested'),
  callId: z.string().min(1),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  hint: z.string().min(1).optional(),
  preview: gatePreviewSchema.optional(),
});

export const approvalDecidedSchema = z.object({
  ...turnBase,
  type: z.literal('approval.decided'),
  callId: z.string().min(1),
  confirmed: z.boolean(),
  /** True when the engine closed a gate the person never answered. */
  synthetic: z.boolean().optional(),
});

/** Pre-mutation file snapshot recorded right after a mutating tool succeeds. */
export const checkpointCreatedSchema = z.object({
  ...turnBase,
  type: z.literal('checkpoint.created'),
  checkpointId: z.string().min(1),
  callId: z.string().min(1),
  tool: z.string().min(1),
  paths: z.array(z.string().min(1)),
});

/** Recorded when the person clicks Undo on a checkpoint. */
export const checkpointRevertedSchema = z.object({
  ...base,
  type: z.literal('checkpoint.reverted'),
  checkpointId: z.string().min(1),
  paths: z.array(z.string().min(1)),
});

/** A mid-turn redirect sent by the person while a turn is running. */
export const userSteerSchema = z.object({
  ...turnBase,
  type: z.literal('user.steer'),
  text: z.string().min(1),
});

/** A structured question posed by an agent (`ask_user`) waiting on the person. */
export const questionRequestedSchema = z.object({
  ...turnBase,
  type: z.literal('question.requested'),
  callId: z.string().min(1),
  question: z.string().min(1),
  options: z.array(z.string().min(1)).optional(),
  allowFreeform: z.boolean().optional(),
});

export const questionAnsweredSchema = z.object({
  ...turnBase,
  type: z.literal('question.answered'),
  callId: z.string().min(1),
  answer: z.string(),
  synthetic: z.boolean().optional(),
});

/** Recorded when one specialist Bot delegates a scoped task to another Bot. */
export const botHandoffSchema = z.object({
  ...turnBase,
  type: z.literal('bot.handoff'),
  callId: z.string().min(1),
  fromBotId: z.string().min(1),
  toBotId: z.string().min(1),
  toBotName: z.string().min(1),
  childSessionId: z.string().min(1),
  task: z.string().min(1),
  status: z.enum(['completed', 'waiting', 'failed']),
  summary: z.string().optional(),
});

/**
 * What a turn cost, on the event that ends it.
 *
 * `durationMs` is the wall time of the invocation that finished the turn. A turn
 * that waited on a card and was resumed measures the resume, not the minutes the
 * card sat on screen: the person's thinking time says nothing about the work.
 */
export const turnOutcomeSchema = z.object({
  steps: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  toolErrors: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});

export type TurnOutcome = z.infer<typeof turnOutcomeSchema>;

export const turnCompletedSchema = z.object({
  ...turnBase,
  type: z.literal('turn.completed'),
  outcome: turnOutcomeSchema.optional(),
});

export const turnFailedSchema = z.object({
  ...turnBase,
  type: z.literal('turn.failed'),
  code: z.string().min(1).optional(),
  message: z.string().min(1),
  outcome: turnOutcomeSchema.optional(),
});

export const turnAbortedSchema = z.object({
  ...turnBase,
  type: z.literal('turn.aborted'),
  outcome: turnOutcomeSchema.optional(),
});

export const sessionEventSchema = z.discriminatedUnion('type', [
  sessionCreatedSchema,
  summarySchema,
  sessionRenamedSchema,
  sessionArchivedSchema,
  userMessageSchema,
  userSteerSchema,
  turnStartedSchema,
  assistantMessageSchema,
  toolCallSchema,
  toolResultSchema,
  approvalRequestedSchema,
  approvalDecidedSchema,
  checkpointCreatedSchema,
  checkpointRevertedSchema,
  questionRequestedSchema,
  questionAnsweredSchema,
  botHandoffSchema,
  turnCompletedSchema,
  turnFailedSchema,
  turnAbortedSchema,
]);

export type SessionEvent = z.infer<typeof sessionEventSchema>;
export type SessionEventType = SessionEvent['type'];

export type ApprovalRequested = Extract<
  SessionEvent,
  {type: 'approval.requested'}
>;
export type QuestionRequested = Extract<
  SessionEvent,
  {type: 'question.requested'}
>;
export type SummaryEvent = Extract<SessionEvent, {type: 'summary'}>;
export type TurnMode = 'normal' | 'plan';

/** A parsed event, or a sentence naming why it cannot be trusted. */
export function parseSessionEvent(
  value: unknown,
): {ok: true; event: SessionEvent} | {ok: false; problem: string} {
  const parsed = sessionEventSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      problem:
        issue === undefined
          ? 'not an event'
          : `${issue.path.join('.') || 'event'}: ${issue.message}`,
    };
  }
  return {ok: true, event: parsed.data};
}

/** The turn a turn-scoped event belongs to. */
export function turnIdOf(event: SessionEvent): string | undefined {
  return 'turnId' in event ? event.turnId : undefined;
}

/**
 * The space a conversation works in, from its own log.
 *
 * Read rather than remembered, for the same reason a paused turn's cards are: a
 * restarted process has no memory of which folder a conversation was in, and the
 * log is what still knows. A conversation that records none answers `undefined`,
 * and the caller decides what that means — here it means "wherever the person has
 * selected", where it is the seam's business.
 */
export function spaceOf(events: readonly SessionEvent[]): string | undefined {
  for (const event of events) {
    if (event.type === 'session.created') {
      return event.spaceId;
    }
  }
  return undefined;
}

/** The Bot recorded on `session.created`, or undefined for pre-bot sessions. */
export function botOf(events: readonly SessionEvent[]): string | undefined {
  for (const event of events) {
    if (event.type === 'session.created') {
      return event.botId;
    }
  }
  return undefined;
}

/** Every event of the newest turn, in order. */
export function newestTurnEvents(
  events: readonly SessionEvent[],
): SessionEvent[] {
  const turnId = newestTurnId(events);
  if (turnId === undefined) {
    return [];
  }
  return events.filter((event) => turnIdOf(event) === turnId);
}

/** The id of the newest turn, when the log has one. */
export function newestTurnId(
  events: readonly SessionEvent[],
): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'turn.started') {
      return event.turnId;
    }
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const turnId = turnIdOf(events[index]);
    if (turnId !== undefined) {
      return turnId;
    }
  }
  return undefined;
}

/** The gates the newest turn is waiting on. */
export function pendingGatesIn(
  events: readonly SessionEvent[],
): ApprovalRequested[] {
  const turn = newestTurnEvents(events);
  const decided = new Set(
    turn
      .filter((event) => event.type === 'approval.decided')
      .map((event) => event.callId),
  );
  const answered = new Set(
    turn
      .filter((event) => event.type === 'tool.result')
      .map((event) => event.callId),
  );
  return turn.filter(
    (event): event is ApprovalRequested =>
      event.type === 'approval.requested' &&
      !decided.has(event.callId) &&
      !answered.has(event.callId),
  );
}

/** The decisions already given for the newest turn, by call id. */
export function decisionsIn(
  events: readonly SessionEvent[],
): Map<string, {confirmed: boolean}> {
  const decisions = new Map<string, {confirmed: boolean}>();
  for (const event of newestTurnEvents(events)) {
    if (event.type === 'approval.decided') {
      decisions.set(event.callId, {confirmed: event.confirmed});
    }
  }
  return decisions;
}

/**
 * Whether every gate of the newest turn has a decision, and the turn is not over.
 *
 * Several cards can be raised by one round; the click that answers the last one
 * is what resumes the turn. Answering the first must not.
 */
export function roundDecided(events: readonly SessionEvent[]): boolean {
  const turn = newestTurnEvents(events);
  const requested = turn.filter((event) => event.type === 'approval.requested');
  if (requested.length === 0) {
    return false;
  }
  if (
    turn.some(
      (event) =>
        event.type === 'turn.completed' ||
        event.type === 'turn.failed' ||
        event.type === 'turn.aborted',
    )
  ) {
    return false;
  }
  const decisions = decisionsIn(events);
  return requested.every((event) => decisions.has(event.callId));
}

/** The calls this turn made and has not answered yet. */
export function unansweredCallsIn(
  events: readonly SessionEvent[],
): Array<{callId: string; tool: string}> {
  const turn = newestTurnEvents(events);
  const answered = new Set(
    turn
      .filter((event) => event.type === 'tool.result')
      .map((event) => event.callId),
  );
  const out: Array<{callId: string; tool: string}> = [];
  for (const event of turn) {
    if (event.type === 'tool.call' && !answered.has(event.callId)) {
      out.push({callId: event.callId, tool: event.tool});
    }
  }
  return out;
}

/** The mode of the newest turn, defaulting to `normal`. */
export function turnModeOf(events: readonly SessionEvent[]): TurnMode {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'turn.started') {
      return event.mode ?? 'normal';
    }
  }
  return 'normal';
}

/** Pending `ask_user` questions in the newest turn. */
export function pendingQuestionsIn(
  events: readonly SessionEvent[],
): QuestionRequested[] {
  const turn = newestTurnEvents(events);
  const answered = new Set(
    turn
      .filter(
        (event) =>
          event.type === 'question.answered' || event.type === 'tool.result',
      )
      .map((event) => event.callId),
  );
  return turn.filter(
    (event): event is QuestionRequested =>
      event.type === 'question.requested' && !answered.has(event.callId),
  );
}

/**
 * Returns details if the newest turn started and never finished, with no pending
 * approval or question card waiting — the exact fingerprint of a process crash or
 * force-quit mid-turn.
 */
export function interruptedTurnIn(
  events: readonly SessionEvent[],
): {turnId: string; startedAt: string; unansweredCalls: number} | undefined {
  const turn = newestTurnEvents(events);
  const started = turn.find((event) => event.type === 'turn.started');
  if (started === undefined) {
    return undefined;
  }
  const finished = turn.some(
    (event) =>
      event.type === 'turn.completed' ||
      event.type === 'turn.failed' ||
      event.type === 'turn.aborted',
  );
  if (finished) {
    return undefined;
  }
  if (pendingGatesIn(events).length > 0 || pendingQuestionsIn(events).length > 0) {
    return undefined;
  }
  return {
    turnId: started.turnId,
    startedAt: started.at,
    unansweredCalls: unansweredCallsIn(events).length,
  };
}
