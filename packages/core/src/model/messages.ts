/**
 * Turning a stored conversation into the messages a request carries.
 *
 * The log is the only source: what was said is replayed, and what was never stored
 * was never said. Three rules are load-bearing.
 *
 * Nothing is invented. A message the person did not see cannot appear here as
 * though they had, because the only thing that writes an assistant message is the
 * engine, and only for text that arrived.
 *
 * Reasoning is replayed beside its message. A reasoning model asked to continue a
 * conversation whose private half was deleted produces a worse turn, and some
 * templates refuse the request rather than degrade.
 *
 * Every tool call gets an answer. An assistant message carrying `tool_calls` must be
 * followed by one `tool` message per call, and a server that finds a gap refuses the
 * whole request — not once, but on that turn and every later turn of the
 * conversation, because the gap is in the file. The engine closes calls it knows
 * about; this layer closes the ones it does not, which is what stops a crash halfway
 * through a turn from making a conversation permanently unsendable.
 */
import {activeEvents, estimateTokens} from '../context/compact.js';
import type {SessionEvent} from '../events.js';
import type {OpenAiToolCall} from './client.js';

export type ChatMessage =
  | {role: 'system' | 'user'; content: string}
  | {
      role: 'assistant';
      content: string;
      reasoning_content?: string;
      tool_calls?: OpenAiToolCall[];
    }
  | {role: 'tool'; tool_call_id: string; content: string};

/** What a call gets when the transcript has no answer for it. */
const UNANSWERED =
  'This call did not run: it was never answered, so it has no result.';

/**
 * The conversation as messages.
 *
 * The newest summary, when there is one, is not a message: it reaches the model
 * through the instruction, so a request still carries exactly one system message.
 * What this function does with it is start from where it ended, which is what makes a
 * compacted conversation cheaper than the file it is stored in.
 */
export function messagesFrom(
  history: readonly SessionEvent[],
  system: string,
  options: {viewerBotId?: string} = {},
): ChatMessage[] {
  const messages: ChatMessage[] = [{role: 'system', content: system}];

  for (const event of activeEvents(history)) {
    if (event.type === 'user.message') {
      messages.push({role: 'user', content: event.text});
      continue;
    }
    if (event.type === 'user.steer') {
      messages.push({
        role: 'user',
        content: `[Follow-up while working]: ${event.text}`,
      });
      continue;
    }
    if (event.type === 'assistant.message') {
      /*
       * In a multi-bot Team Room, messages from *other* teammates are presented as
       * clearly attributed user-role context so a small local model never confuses
       * a teammate's reply with its own prior output.
       */
      const isTeammate =
        options.viewerBotId !== undefined &&
        event.botId !== undefined &&
        event.botId !== options.viewerBotId;
      if (isTeammate) {
        messages.push({
          role: 'user',
          content: `[${event.author}]: ${event.text}`,
        });
        continue;
      }
      messages.push({
        role: 'assistant',
        content: event.text,
        ...(event.reasoning === undefined
          ? {}
          : {reasoning_content: event.reasoning}),
      });
      continue;
    }
    if (event.type === 'tool.call') {
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: event.callId,
            type: 'function',
            function: {name: event.tool, arguments: JSON.stringify(event.args)},
          },
        ],
      });
      continue;
    }
    if (event.type === 'tool.result') {
      messages.push({
        role: 'tool',
        tool_call_id: event.callId,
        content: textOf(event.result),
      });
    }
    /*
     * An approval is not a message. The person's decision is expressed by the call
     * running or not, and both of those are results the model reads.
     */
  }

  return withoutGaps(messages);
}

/** The text of a tool result, as the model reads it. */
function textOf(result: unknown): string {
  if (typeof result === 'string') {
    return result;
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

/**
 * Fills in a `tool` message for any call left unanswered.
 *
 * The message says the call did not run rather than being empty, because an empty
 * result reads as a tool that ran and returned nothing — a different, and wrong,
 * thing to tell the model.
 */
function withoutGaps(messages: ChatMessage[]): ChatMessage[] {
  const guarded: ChatMessage[] = [];
  let open: {ids: string[]; answered: Set<string>} | undefined;

  const close = (): void => {
    if (open === undefined) {
      return;
    }
    for (const id of open.ids) {
      if (!open.answered.has(id)) {
        guarded.push({role: 'tool', tool_call_id: id, content: UNANSWERED});
      }
    }
    open = undefined;
  };

  for (const message of messages) {
    if (message.role === 'tool') {
      if (open !== undefined && open.ids.includes(message.tool_call_id)) {
        open.answered.add(message.tool_call_id);
      }
      guarded.push(message);
      continue;
    }
    close();
    guarded.push(message);
    if (message.role === 'assistant' && message.tool_calls !== undefined) {
      open = {
        ids: message.tool_calls.map((call) => call.id),
        answered: new Set<string>(),
      };
    }
  }

  close();
  return guarded;
}

const TRIM_HEAD_CHARS = 320;
const KEEP_RECENT_TOOL_RESULTS = 2;

/**
 * Protects a multi-step turn from overflowing `n_ctx` mid-flight.
 *
 * Compaction runs between turns, so a single turn that reads several large files can
 * still outgrow the window before it finishes. When estimated tokens exceed `maxTokens`,
 * this trims the *oldest* large tool-result payloads in the wire request while keeping
 * the newest tool results verbatim — never mutating the canonical JSONL log on disk.
 */
export function trimToolOutputsForBudget(
  messages: readonly ChatMessage[],
  maxTokens: number,
): ChatMessage[] {
  if (maxTokens <= 0) {
    return [...messages];
  }
  const messageTokens = (msg: ChatMessage): number => {
    let chars = msg.content.length;
    if (msg.role === 'assistant') {
      if (msg.reasoning_content !== undefined) {
        chars += msg.reasoning_content.length;
      }
      if (msg.tool_calls !== undefined) {
        for (const call of msg.tool_calls) {
          chars += call.function.name.length + call.function.arguments.length;
        }
      }
    }
    return estimateTokens('x'.repeat(chars)) + 8;
  };

  let total = 0;
  for (const msg of messages) {
    total += messageTokens(msg);
  }
  if (total <= maxTokens) {
    return [...messages];
  }

  const toolIndices: number[] = [];
  for (let idx = 0; idx < messages.length; idx += 1) {
    if (messages[idx]?.role === 'tool') {
      toolIndices.push(idx);
    }
  }
  const trimmable = toolIndices.slice(
    0,
    Math.max(0, toolIndices.length - KEEP_RECENT_TOOL_RESULTS),
  );
  if (trimmable.length === 0) {
    return [...messages];
  }

  const out = [...messages];
  for (const idx of trimmable) {
    if (total <= maxTokens) {
      break;
    }
    const msg = out[idx];
    if (msg?.role !== 'tool' || msg.content.length <= TRIM_HEAD_CHARS + 120) {
      continue;
    }
    const before = messageTokens(msg);
    const trimmed =
      `${msg.content.slice(0, TRIM_HEAD_CHARS).trimEnd()}\n` +
      `[earlier tool output trimmed (${String(msg.content.length)} chars) to fit the context window; re-read if needed]`;
    const nextMsg: ChatMessage = {...msg, content: trimmed};
    out[idx] = nextMsg;
    total -= before - messageTokens(nextMsg);
  }

  return out;
}
