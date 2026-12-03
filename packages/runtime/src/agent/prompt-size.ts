/**
 * How big the prompt for this turn is going to be, near enough to route on.
 *
 * The long-context rule only needs to know whether a conversation has grown
 * past a threshold, so this is characters divided by four rather than a
 * tokenizer. A real count would mean loading the model's tokenizer before the
 * model is even chosen, which is the wrong order, and the stored events are
 * already the text the driver replays.
 *
 * The estimate deliberately errs high: it counts the whole stored history even
 * where `capHistory` will drop the oldest events, and it adds a fixed allowance
 * for the system instruction. A rule that fires a turn early is a cheaper
 * mistake than one that fires after the provider has refused the request.
 */
import type {SessionEvent} from '@marimo/agent';

const CHARS_PER_TOKEN = 4;
const INSTRUCTION_TOKENS = 2_000;

export function estimatePromptTokens(
  events: readonly SessionEvent[],
  text: string,
): number {
  let chars = text.length;
  for (const event of events) {
    chars += eventChars(event);
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + INSTRUCTION_TOKENS;
}

function eventChars(event: SessionEvent): number {
  switch (event.type) {
    case 'user.message':
      return event.text.length;
    case 'assistant.message':
      return event.text.length + (event.reasoning?.length ?? 0);
    case 'tool.call':
      return jsonLength(event.args);
    case 'tool.result':
      return jsonLength(event.result);
    case 'task.result':
      return event.text.length;
    case 'summary':
      return event.text.length;
    case 'approval.requested':
      return jsonLength(event.args);
    default:
      return 0;
  }
}

function jsonLength(value: unknown): number {
  if (value === undefined) {
    return 0;
  }
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}
