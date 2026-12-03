/**
 * Reading what a bot's turns used, across every conversation it owns.
 *
 * The Harness card already proves this shape works: the canonical logs hold one
 * terminal event per turn with its tokens and, when the app had a price, its
 * cost. This is the same scan grouped for a person rather than for a proposal —
 * by period, by model and by conversation — and it deliberately writes nothing.
 *
 * The period boundaries are elapsed time (the last seven days), not calendar
 * weeks: a Monday-morning reader asking "this week" and getting two days because
 * the calendar turned over is a worse answer than a rolling window that says
 * what it is. "Today" is the local day, which is the one the person is in.
 *
 * The install-wide summary rides the same scan: every session is read once, and
 * the owner filter only decides what belongs to the per-bot breakdown. Counting
 * all bots therefore costs no second pass over the logs.
 */
import type {EventStore, SessionEvent} from '@marimo/agent';
import type {
  UsageConversationRow,
  UsageModelRow,
  UsageReport,
  UsageTotals,
} from '@marimo/protocol';
import {LOCAL_PROVIDER_ID} from '@marimo/protocol';

const DAY_MS = 86_400_000;

type Started = Extract<SessionEvent, {type: 'turn.started'}>;
type Terminal = Extract<
  SessionEvent,
  {type: 'turn.completed' | 'turn.failed' | 'turn.aborted'}
>;

function emptyTotals(): UsageTotals {
  return {
    turns: 0,
    localTurns: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    costMicroUsd: 0,
    unpricedTurns: 0,
    unmeasuredTurns: 0,
  };
}

/**
 * Adds one finished turn.
 *
 * A turn with no tokens is counted as unmeasured and contributes nothing else;
 * a turn with tokens but no price is counted as unpriced, which is a different
 * sentence in the card. Neither is a zero, and neither is a failure.
 */
function addTurn(
  into: UsageTotals,
  usage: Terminal['usage'],
  cost: number | undefined,
  local: boolean,
): void {
  into.turns += 1;
  if (local) {
    into.localTurns += 1;
  }
  if (usage === undefined) {
    into.unmeasuredTurns += 1;
    return;
  }
  into.promptTokens += usage.promptTokens;
  into.completionTokens += usage.completionTokens;
  into.totalTokens += usage.totalTokens;
  if (cost === undefined) {
    into.unpricedTurns += 1;
  } else {
    into.costMicroUsd += cost;
  }
}

/** The local calendar day an instant falls on, for the "today" bucket. */
function localDayKey(date: Date): string {
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1)}-${String(date.getDate())}`;
}

function lastTitle(events: readonly SessionEvent[]): string {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'session.created' || event?.type === 'session.renamed') {
      return event.title;
    }
  }
  return 'Untitled';
}

export async function buildUsageReport(options: {
  store: EventStore;
  profileId: string;
  now?: () => Date;
}): Promise<UsageReport> {
  const now = options.now?.() ?? new Date();
  const nowMs = now.getTime();
  const todayKey = localDayKey(now);

  const install = emptyTotals();
  const all = emptyTotals();
  const today = emptyTotals();
  const week = emptyTotals();
  const month = emptyTotals();
  const unattended = emptyTotals();
  const models = new Map<string, UsageModelRow>();
  const conversations: UsageConversationRow[] = [];

  const ids = options.store.list === undefined ? [] : await options.store.list();
  for (const id of ids) {
    let events: SessionEvent[];
    try {
      events = await options.store.read(id);
    } catch {
      continue;
    }
    const owner =
      events.find((event) => event.type === 'session.created')?.profileId ??
      events.find((event) => event.type === 'turn.started')?.profileId;
    if (owner === undefined) {
      continue;
    }
    const mine = owner === options.profileId;

    const conversation: UsageConversationRow | undefined = mine
      ? {
          sessionId: id,
          title: lastTitle(events),
          turns: 0,
          totalTokens: 0,
          costMicroUsd: 0,
          unpricedTurns: 0,
        }
      : undefined;
    let started: Started | undefined;

    for (const event of events) {
      if (event.type === 'turn.started') {
        started = event;
        continue;
      }
      if (
        event.type !== 'turn.completed' &&
        event.type !== 'turn.failed' &&
        event.type !== 'turn.aborted'
      ) {
        continue;
      }

      const local = started?.model.provider === LOCAL_PROVIDER_ID;
      /*
       * The summary row is the same scan with the owner filter lifted: every
       * session is already read here, so counting all bots costs no extra I/O.
       */
      addTurn(install, event.usage, event.costMicroUsd, local);
      if (!mine || conversation === undefined) {
        started = undefined;
        continue;
      }

      addTurn(all, event.usage, event.costMicroUsd, local);
      conversation.turns += 1;
      if (event.usage !== undefined) {
        conversation.totalTokens += event.usage.totalTokens;
      }
      if (event.costMicroUsd === undefined) {
        if (event.usage !== undefined) {
          conversation.unpricedTurns += 1;
        }
      } else {
        conversation.costMicroUsd += event.costMicroUsd;
      }

      const at = Date.parse(event.at);
      if (Number.isFinite(at)) {
        if (localDayKey(new Date(at)) === todayKey) {
          addTurn(today, event.usage, event.costMicroUsd, local);
        }
        if (at >= nowMs - 7 * DAY_MS) {
          addTurn(week, event.usage, event.costMicroUsd, local);
        }
        if (at >= nowMs - 30 * DAY_MS) {
          addTurn(month, event.usage, event.costMicroUsd, local);
        }
      }

      if (started?.unattended === true) {
        addTurn(unattended, event.usage, event.costMicroUsd, local);
      }
      if (started !== undefined) {
        const key = `${started.model.provider}\u0000${started.model.model}`;
        const row: UsageModelRow = models.get(key) ?? {
          provider: started.model.provider,
          model: started.model.model,
          ...emptyTotals(),
        };
        addTurn(row, event.usage, event.costMicroUsd, local);
        if (started.pricing !== undefined) {
          row.price = started.pricing;
        }
        models.set(key, row);
      }

      // A terminal event closes the turn; a gate does not, so a resumed turn's
      // completion still belongs to the opening the loop last saw.
      started = undefined;
    }

    if (conversation !== undefined && conversation.turns > 0) {
      conversations.push(conversation);
    }
  }

  return {
    install,
    all,
    today,
    week,
    month,
    unattended,
    byModel: [...models.values()].sort(
      (left, right) =>
        right.costMicroUsd - left.costMicroUsd ||
        right.totalTokens - left.totalTokens,
    ),
    byConversation: conversations.sort(
      (left, right) =>
        right.costMicroUsd - left.costMicroUsd || right.turns - left.turns,
    ),
  };
}
