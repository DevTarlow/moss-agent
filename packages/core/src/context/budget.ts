/**
 * How much of the window is in use, and whether that is too much.
 *
 * The measurement is of the text that will actually be sent: the active events
 * rendered the way the request builder reads them, so a summary already in the log
 * counts once as the summary and not as the messages it replaced.
 *
 * The reserve is the room a reply needs. A quarter of the window, capped at eight
 * thousand tokens, because a small model's answer plus the tool schemas is not
 * proportional to the window: at 128K a quarter would hold back more than the reply
 * could ever use, and at 32K a flat eight thousand would leave the conversation too
 * little to be worth having.
 */
import {
  activeEvents,
  countTokens,
  estimateTokens,
  renderForSummary,
} from './compact.js';
import type {SessionEvent} from '../events.js';

/** The window this build assumes when the server does not say. */
export const FALLBACK_WINDOW = 32_768;

export interface ContextBudget {
  /** The window the server reported, or the assumption. */
  window: number;
  /** What the conversation costs now. */
  used: number;
  /** Room kept back for the reply and the tool schemas. */
  reserve: number;
  /** True when the conversation should be compacted before the next turn. */
  over: boolean;
  /** True when the number came from the server rather than from an estimate. */
  counted: boolean;
}

export function reserveFor(window: number): number {
  return Math.min(Math.floor(window / 4), 8192);
}

/**
 * Measure the conversation.
 *
 * Counting is a request to the server, so it is only made when the cheap estimate says
 * there is any chance of being close: a two-message conversation is measured by
 * arithmetic, and the round trip is spent on the ones that might not fit.
 */
export async function measureContext(
  events: readonly SessionEvent[],
  options: {
    url: string;
    window?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<ContextBudget> {
  const window = options.window ?? FALLBACK_WINDOW;
  const reserve = reserveFor(window);
  const rendered = renderForSummary(activeEvents(events));
  const estimate = estimateTokens(rendered);

  // Below half the room left over, an estimate cannot be wrong enough to matter.
  const worthCounting = estimate > (window - reserve) / 2;
  const counted = worthCounting
    ? await countTokens({
        url: options.url,
        text: rendered,
        ...(options.fetchImpl === undefined
          ? {}
          : {fetchImpl: options.fetchImpl}),
      })
    : undefined;

  const used = counted ?? estimate;
  return {
    window,
    used,
    reserve,
    over: used > window - reserve,
    counted: counted !== undefined,
  };
}
