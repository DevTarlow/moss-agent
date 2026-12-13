/**
 * How much of the window a conversation is using, and what to do about it.
 *
 * The number has to be counted, not guessed. `chars / 4` is the estimate every
 * framework falls back on, and for this model it is wrong in both directions: code
 * and JSON cost more than four characters a token, prose costs fewer, and a turn
 * that read a large file looks small to any estimate that caps a result before
 * measuring it. llama.cpp will count for us — `/tokenize` takes the text and answers
 * the tokens — so the number is real when the server is up and an estimate only when
 * it is not.
 *
 * Compaction appends an event; it never rewrites the file. A summary event carries
 * the span it stands in for, and the request builder starts from the newest one. That
 * is what keeps three things true at once: the file stays append-only, the rail's
 * message count keeps describing the file, and an approval card that was raised before
 * the summary is still derivable from the stored events.
 */
import {endpointOrigin} from '../endpoint.js';
import type {SessionEvent, SummaryEvent} from '../events.js';

/** Roughly a token per four characters, which is the usual English estimate. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * What the server says the text costs, or undefined when it cannot say.
 *
 * `/tokenize` is an engine endpoint at the server's root, beside `/props`, so the
 * origin is tried first and the address second — a build that answered only under
 * `/v1` is possible and costs one 404 to find out.
 */
export async function countTokens(options: {
  url: string;
  text: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<number | undefined> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(options.timeoutMs ?? 4000);
  const candidates = [
    `${endpointOrigin(options.url)}/tokenize`,
    `${options.url}/tokenize`,
  ];

  for (const candidate of candidates) {
    try {
      const response = await fetchImpl(candidate, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({content: options.text}),
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        continue;
      }
      const body = (await response.json()) as {tokens?: unknown[]};
      if (Array.isArray(body.tokens)) {
        return body.tokens.length;
      }
    } catch {
      // A server that does not answer this is not a failure; the estimate covers it.
    }
  }
  return undefined;
}

/** The summary event, which stands in for everything it names. */
export type {SummaryEvent};

/**
 * The events a request is actually built from.
 *
 * The newest summary, plus everything written after the event it covers. A
 * conversation whose older half is a summary is therefore measured by the summary
 * and what came after it — exactly what the model is sent — rather than by the
 * length of its file.
 */
export function activeEvents(events: readonly SessionEvent[]): SessionEvent[] {
  let latest: SummaryEvent | undefined;
  let cutoff = -1;
  for (const [index, event] of events.entries()) {
    if (event.type === 'summary') {
      latest = event;
      cutoff = index;
    }
  }
  if (latest === undefined) {
    return [...events];
  }
  const covered = events.findIndex(
    (event) => event.id === latest.coversThrough,
  );
  const from = covered < 0 ? cutoff : covered;
  return [latest, ...events.slice(from + 1)];
}

/** The newest summary's text, when the log has one. */
export function summaryOf(events: readonly SessionEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'summary') {
      return event.text;
    }
  }
  return undefined;
}

export interface CompactionPlan {
  /** The events the summary stands in for, oldest first. */
  summarise: SessionEvent[];
  /** The id of the last event being replaced. */
  coversThrough: string;
  /** The summary already in the log, when this is the second compaction. */
  previous?: string;
}

/** How many of the newest events stay verbatim: roughly the last turn or two. */
export const COMPACT_KEEP_EVENTS = 12;

/**
 * Where to cut, so that no tool call is separated from its answer.
 *
 * Cutting between a call and its result is the classic compaction bug: the provider
 * refuses a result whose call is missing, on that turn and on every later turn of
 * the conversation. The boundary walks backwards while the first kept event is a
 * result whose call would be dropped.
 */
function cutIndex(events: readonly SessionEvent[], keep: number): number {
  let index = Math.max(0, events.length - keep);
  while (index > 0) {
    const retained = events[index];
    const previous = events[index - 1];
    const orphanResult =
      retained?.type === 'tool.result' && previous?.type === 'tool.call';
    const orphanDecision =
      retained?.type === 'approval.decided' &&
      previous?.type === 'approval.requested';
    if (orphanResult || orphanDecision) {
      index -= 1;
      continue;
    }
    break;
  }
  return index;
}

/** Where the newest turn begins, or 0 when the log has no turn in it yet. */
function newestTurnStartIn(events: readonly SessionEvent[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn.started') {
      return index;
    }
  }
  return 0;
}

/**
 * What to summarise, or undefined when there is nothing worth doing.
 *
 * `undefined` rather than an empty plan, because "nothing to compact" is an ordinary
 * answer for a short conversation and the caller has to be able to tell the
 * difference.
 *
 * The newest turn is never summarised, however long the conversation is. Its events
 * are what a pending card and a reloaded window are derived from, and a summary that
 * stood in for `turn.started` would leave `pendingGatesIn` reading the turn before it.
 */
export function planCompaction(
  events: readonly SessionEvent[],
  options: {keep?: number; keepEvents?: number} = {},
): CompactionPlan | undefined {
  const keep = options.keep ?? options.keepEvents ?? COMPACT_KEEP_EVENTS;
  const active = activeEvents(events);
  const raw = active.filter((event) => event.type !== 'summary');
  if (raw.length <= keep) {
    return undefined;
  }
  /*
   * The cut can only move earlier than `keep` asks for, never later: a newest turn
   * longer than the kept window keeps its whole turn, and summarising part of it
   * would leave `pendingGatesIn` reading an older turn than the one on screen.
   */
  const index = Math.min(cutIndex(raw, keep), newestTurnStartIn(raw));
  if (index === 0) {
    return undefined;
  }

  const summarise = raw.slice(0, index);
  const last = summarise[summarise.length - 1];
  if (last === undefined) {
    return undefined;
  }
  const previous = active.find((event) => event.type === 'summary');
  return {
    summarise,
    coversThrough: last.id,
    ...(previous?.type === 'summary' ? {previous: previous.text} : {}),
  };
}

/** How much of one event's text is worth putting in the summary prompt. */
const MAX_RESULT_CHARS = 500;
const MAX_INPUT_CHARS = 120_000;

/**
 * The conversation as text, for the summariser.
 *
 * Tool calls and their results are included, because what the agent *did* — which
 * files it read and wrote, what came back — is most of what a summary has to keep.
 * Reasoning is left out: it is the model's working, not anything that was said.
 */
export function renderForSummary(events: readonly SessionEvent[]): string {
  const blocks: string[] = [];
  for (const event of events) {
    const block = renderEvent(event);
    if (block.length > 0) {
      blocks.push(block);
    }
  }
  const joined = blocks.join('\n\n');
  if (joined.length <= MAX_INPUT_CHARS) {
    return joined;
  }
  // The head goes: the tail is where the conversation arrived, and a previous
  // summary already stands for the part being dropped.
  return `[the earliest part was left out because of its length]\n\n${joined.slice(-MAX_INPUT_CHARS)}`;
}

function renderEvent(event: SessionEvent): string {
  switch (event.type) {
    case 'user.message':
      return `user: ${event.text}`;
    case 'assistant.message':
      return `assistant: ${event.text}`;
    case 'tool.call':
      return `→ ${event.tool} ${cap(JSON.stringify(event.args))}`;
    case 'tool.result':
      return `← ${cap(typeof event.result === 'string' ? event.result : JSON.stringify(event.result ?? ''))}`;
    case 'approval.decided':
      return event.confirmed
        ? '→ the person approved that call'
        : '→ the person declined that call';
    case 'turn.failed':
      return `(the turn failed: ${event.message})`;
    default:
      return '';
  }
}

function cap(value: string): string {
  return value.length > MAX_RESULT_CHARS
    ? `${value.slice(0, MAX_RESULT_CHARS)}…`
    : value;
}

/**
 * What the model is asked for.
 *
 * The frame is the important part: this text replaces messages, so it has to carry
 * what the agent would need to carry on, and an assistant's instinct to open with
 * "Here is a summary" is wasted lines inside a prompt that is already long.
 */
export function summaryPrompt(rendered: string, previous?: string): string {
  const parts = [
    'Below is part of a conversation between a user and a desktop assistant that you are going to continue. Write the summary that will replace those messages.',
    '',
    'Keep: what the user asked for and what was decided; the files, paths and commands that matter; what was changed and how; and anything still open. Drop: detail that is finished, and any account of the assistant’s reasoning.',
    '',
    'Write plain prose, in the third person, addressed to nobody. Do not greet, do not explain what you are doing, and do not open with a line about summarising — the first sentence is the summary.',
  ];
  if (previous !== undefined) {
    parts.push(
      '',
      `Summary of the conversation so far, from an earlier compaction:`,
      previous,
    );
  }
  parts.push('', rendered);
  return parts.join('\n');
}
