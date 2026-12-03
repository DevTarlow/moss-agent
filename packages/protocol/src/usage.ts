/**
 * What the bot's turns used, as the Usage card reads it.
 *
 * The numbers are read from the canonical logs rather than from a second
 * counter: a counter would be a document that drifts from the conversations it
 * counts, and the logs already hold one terminal event per turn with its tokens
 * and, when the app had a price, its cost. The report is a scan, cached by the
 * renderer for as long as the card is open.
 *
 * A turn that reported no tokens and a turn whose model had no price are two
 * different unknowns and are counted apart. Neither is zero.
 */
import type {TokenPrice} from './pricing.js';

export interface UsageTotals {
  /** Turns that ended, including failed and stopped ones that used tokens. */
  turns: number;
  /** How many of those turns ran on the local endpoint, which has no bill. */
  localTurns: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Micro-dollars, summed from the prices each turn froze. */
  costMicroUsd: number;
  /** Turns whose model neither the endpoint nor the person priced. */
  unpricedTurns: number;
  /** Turns whose provider reported no token counts at all. */
  unmeasuredTurns: number;
}

export interface UsageModelRow extends UsageTotals {
  provider: string;
  model: string;
  /** The price the latest priced turn froze, for the table's column. */
  price?: TokenPrice;
}

export interface UsageConversationRow {
  sessionId: string;
  title: string;
  turns: number;
  totalTokens: number;
  costMicroUsd: number;
  unpricedTurns: number;
}

export interface UsageReport {
  /** This bot's turns since the logs began. */
  all: UsageTotals;
  /** Every bot's turns on this computer, since the logs began. */
  install: UsageTotals;
  today: UsageTotals;
  /** The last seven days, by elapsed time rather than calendar week. */
  week: UsageTotals;
  /** The last thirty days. */
  month: UsageTotals;
  /** The part of `all` that a scheduled job ran. */
  unattended: UsageTotals;
  byModel: UsageModelRow[];
  byConversation: UsageConversationRow[];
}
