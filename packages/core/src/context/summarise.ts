/**
 * Turning a plan into a stored summary.
 *
 * The decision to compact is `planCompaction`'s; this is the part that talks to the
 * model and appends. It is deliberately one function with no state: the caller asks
 * before a turn starts, and nothing here runs while a turn is live, which is why a
 * summary can never land in the middle of a conversation the model is reading.
 *
 * The call is not streamed. The person is not waiting on prose they asked for; they
 * are waiting for their next question to fit in the window, and a summary that scrolled
 * past their eyes would be noise. It costs the same tokens either way.
 */
import type {SessionEvent} from '../events.js';
import {chatStream} from '../model/client.js';
import type {Sampling} from '../model/client.js';
import {planCompaction, renderForSummary, summaryPrompt} from './compact.js';

/** What compaction needs from the outside world. */
export interface CompactorOptions {
  url: string;
  model?: string;
  /**
   * The sampling the model's profile asks for.
   *
   * A summary is a model call like any other, and a summariser asked to sample with a
   * `min_p` that loops this model produces a summary that loops.
   */
  sampling?: Sampling;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * A summary of the older part of the conversation, or undefined when the model
 * produced nothing usable.
 *
 * Empty is a real outcome: a small model asked to summarise sometimes answers with a
 * blank turn, and a blank summary event would silently drop the conversation's older
 * half while standing in for nothing. Writing no event leaves the conversation
 * exactly as it was — too long, but true.
 */
export async function summarise(
  history: readonly SessionEvent[],
  options: CompactorOptions,
): Promise<
  {text: string; coversThrough: string; replaced: number} | undefined
> {
  const plan = planCompaction(history);
  if (plan === undefined) {
    return undefined;
  }

  const rendered = renderForSummary(plan.summarise);
  const prompt = summaryPrompt(rendered, plan.previous);

  let text = '';
  for await (const chunk of chatStream({
    url: options.url,
    ...(options.model === undefined ? {} : {model: options.model}),
    messages: [{role: 'user', content: prompt}],
    ...(options.sampling === undefined ? {} : {sampling: options.sampling}),
    signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
    ...(options.fetchImpl === undefined ? {} : {fetchImpl: options.fetchImpl}),
  })) {
    if (chunk.type === 'text') {
      text += chunk.text;
    }
  }

  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return {
    text: trimmed,
    coversThrough: plan.coversThrough,
    replaced: plan.summarise.length,
  };
}
