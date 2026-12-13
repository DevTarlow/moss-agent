/**
 * Turning a stored conversation into the messages a request carries.
 *
 * The log is the only source: what was said is replayed, and what was never
 * stored was never said. Two rules are load-bearing and both are about the model
 * being small.
 *
 * Nothing is invented. A message the person did not see cannot appear here as
 * though they had, because the only thing that writes an assistant message is the
 * engine, and only for text that arrived.
 *
 * Reasoning is replayed beside its message. A reasoning model asked to continue a
 * conversation whose private half has been deleted produces a worse turn, and some
 * templates refuse the request outright rather than degrade.
 */
import type {SessionEvent} from '../events.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  /** The model's own working for this message, when it had any. */
  reasoning_content?: string;
}

export function messagesFrom(
  history: readonly SessionEvent[],
  system: string,
): ChatMessage[] {
  const messages: ChatMessage[] = [{role: 'system', content: system}];

  for (const event of history) {
    if (event.type === 'user.message') {
      messages.push({role: 'user', content: event.text});
      continue;
    }
    if (event.type === 'assistant.message') {
      messages.push({
        role: 'assistant',
        content: event.text,
        ...(event.reasoning === undefined
          ? {}
          : {reasoning_content: event.reasoning}),
      });
    }
    /*
     * A tool call and its result are left out until there are tools. Sending a
     * `tool` message whose call was never sent is refused by the server, and
     * sending the call without its answer poisons the conversation; a stored turn
     * that used tools is only replayable once both halves have a representation
     * here. That is phase 3's work, and the alternative — dropping them silently
     * — would be a conversation the model cannot see the middle of.
     */
  }

  return messages;
}
