/**
 * The real driver: a conversation, a model server, and the events in between.
 *
 * It owns one invocation and writes nothing. Everything durable — the question,
 * the answer, the tool results, the outcome — is the engine's, which is why this
 * file has no notion of a turn id beyond passing it along.
 *
 * The endpoint is resolved per invocation rather than remembered. A stored address
 * is history: a server that moved, or stopped, has to be a refusal before the turn
 * starts rather than a failure halfway through an answer.
 */
import type {
  DriverEvent,
  DriverResume,
  DriverRun,
  TurnDriver,
} from '../driver.js';
import {chatStream} from './client.js';
import {messagesFrom} from './messages.js';

export interface ModelConfig {
  url: string;
  /** Blank means the server's first loaded model. */
  model?: string;
}

export interface OpenAiDriverOptions {
  /** Resolved for each invocation; a problem is reported as a failed turn. */
  config: () => Promise<ModelConfig | {problem: string}>;
  /**
   * The instruction this turn runs under.
   *
   * Phase 4 composes this from the contract, the tool list and memory. Until
   * then it is short on purpose: a long prompt here would be a second one to
   * delete later.
   */
  system?: () => string;
  fetchImpl?: typeof fetch;
}

const FALLBACK_SYSTEM =
  'You are Moss, a desktop assistant. Answer in the language the person wrote ' +
  'to you in, and keep to it. Be brief and concrete.';

export function createOpenAiDriver(options: OpenAiDriverOptions): TurnDriver {
  async function* stream(
    history: DriverRun['history'],
    signal: AbortSignal,
  ): AsyncGenerator<DriverEvent> {
    yield {type: 'step'};

    const resolved = await options.config();
    if ('problem' in resolved) {
      yield {type: 'error', message: resolved.problem, code: 'model'};
      return;
    }

    const system = options.system?.() ?? FALLBACK_SYSTEM;
    const messages = messagesFrom(history, system);

    let text = '';
    let reasoning = '';

    for await (const chunk of chatStream({
      url: resolved.url,
      ...(resolved.model === undefined ? {} : {model: resolved.model}),
      messages,
      signal,
      ...(options.fetchImpl === undefined
        ? {}
        : {fetchImpl: options.fetchImpl}),
    })) {
      if (chunk.type === 'reasoning') {
        reasoning += chunk.text;
        yield {type: 'reasoning', text: chunk.text, partial: true};
        continue;
      }
      if (chunk.type === 'text') {
        text += chunk.text;
        yield {type: 'text', text: chunk.text, partial: true};
        continue;
      }
      if (chunk.type === 'tool_calls') {
        /*
         * Not yet. This turn offered the model no tools, so a call here would be
         * an invention; the engine reports the turn as silent rather than running
         * a function nobody declared.
         */
        continue;
      }
    }

    if (text.trim().length > 0 || reasoning.trim().length > 0) {
      yield {
        type: 'message',
        text,
        ...(reasoning.trim().length === 0 ? {} : {reasoning}),
      };
    }
    yield {type: 'done'};
  }

  return {
    run(input: DriverRun): AsyncGenerator<DriverEvent> {
      return stream(input.history, input.signal);
    },
    resume(input: DriverResume): AsyncGenerator<DriverEvent> {
      // With no tools there is nothing a decision can resume; the history already
      // holds it, so continuing the conversation is the whole job.
      return stream(input.history, input.signal);
    },
  };
}
