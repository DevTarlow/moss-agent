/**
 * The usage report: what a bot used, grouped by period, model and conversation.
 *
 * The store is the in-memory one, so these tests prove the reading and the
 * grouping rather than the disk. The interesting cases are the two unknowns —
 * no tokens reported, and tokens with no price — because both are easy to draw
 * as a zero that claims something untrue.
 */
import {describe, expect, it} from 'vitest';

import {MemoryEventStore} from '@marimo/agent';
import type {SessionEvent} from '@marimo/agent';
import type {ProviderId} from '@marimo/protocol';

import {buildUsageReport} from './usage.js';

const NOW = new Date('2026-03-10T12:00:00.000Z');

function created(sessionId: string, profileId: string, title: string): SessionEvent {
  return {
    id: `${sessionId}-created`,
    sessionId,
    at: '2026-01-01T00:00:00.000Z',
    type: 'session.created',
    profileId,
    title,
  };
}

function turn(options: {
  sessionId: string;
  turnId: string;
  at: string;
  model?: {provider: ProviderId; model: string};
  pricing?: {inputPerMillion: number; outputPerMillion: number};
  usage?: {promptTokens: number; completionTokens: number; totalTokens: number};
  costMicroUsd?: number;
  unattended?: boolean;
  terminal?: 'completed' | 'failed' | 'aborted';
}): SessionEvent[] {
  const model = options.model ?? {provider: 'openai', model: 'gpt-5'};
  return [
    {
      id: `${options.turnId}-start`,
      sessionId: options.sessionId,
      at: options.at,
      type: 'turn.started',
      turnId: options.turnId,
      profileId: 'writer',
      harnessVersion: 1,
      harnessHash: 'h',
      model,
      ...(options.pricing === undefined ? {} : {pricing: options.pricing}),
      ...(options.unattended === true ? {unattended: true} : {}),
    },
    {
      id: `${options.turnId}-end`,
      sessionId: options.sessionId,
      at: options.at,
      type:
        options.terminal === undefined || options.terminal === 'completed'
          ? 'turn.completed'
          : options.terminal === 'failed'
            ? 'turn.failed'
            : 'turn.aborted',
      turnId: options.turnId,
      ...(options.usage === undefined ? {} : {usage: options.usage}),
      ...(options.costMicroUsd === undefined
        ? {}
        : {costMicroUsd: options.costMicroUsd}),
      ...(options.terminal === 'failed' ? {message: 'It failed.'} : {}),
    } as SessionEvent,
  ];
}

async function reportFor(
  sessions: Array<{id: string; events: SessionEvent[]}>,
) {
  const store = new MemoryEventStore();
  for (const session of sessions) {
    await store.append(session.id, session.events);
  }
  return await buildUsageReport({store, profileId: 'writer', now: () => NOW});
}

describe('buildUsageReport', () => {
  it('reads tokens and the frozen cost of a priced turn', async () => {
    const report = await reportFor([
      {
        id: 's1',
        events: [
          created('s1', 'writer', 'Release prep'),
          ...turn({
            sessionId: 's1',
            turnId: 't1',
            at: '2026-03-10T09:00:00.000Z',
            pricing: {inputPerMillion: 2, outputPerMillion: 10},
            usage: {promptTokens: 10, completionTokens: 5, totalTokens: 15},
            costMicroUsd: 70,
          }),
        ],
      },
    ]);

    expect(report.all).toMatchObject({
      turns: 1,
      localTurns: 0,
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      costMicroUsd: 70,
      unpricedTurns: 0,
      unmeasuredTurns: 0,
    });
    expect(report.install).toMatchObject({
      turns: 1,
      localTurns: 0,
      totalTokens: 15,
      costMicroUsd: 70,
    });
    expect(report.today.turns).toBe(1);
    expect(report.byModel).toEqual([
      {
        provider: 'openai',
        model: 'gpt-5',
        turns: 1,
        localTurns: 0,
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        costMicroUsd: 70,
        unpricedTurns: 0,
        unmeasuredTurns: 0,
        price: {inputPerMillion: 2, outputPerMillion: 10},
      },
    ]);
    expect(report.byConversation[0]).toMatchObject({
      sessionId: 's1',
      title: 'Release prep',
      turns: 1,
      totalTokens: 15,
      costMicroUsd: 70,
    });
  });

  it('counts an unpriced turn apart from an unmeasured one', async () => {
    const report = await reportFor([
      {
        id: 's1',
        events: [
          created('s1', 'writer', 'Chat'),
          ...turn({
            sessionId: 's1',
            turnId: 't1',
            at: '2026-03-10T09:00:00.000Z',
            usage: {promptTokens: 10, completionTokens: 5, totalTokens: 15},
          }),
          ...turn({
            sessionId: 's1',
            turnId: 't2',
            at: '2026-03-10T09:05:00.000Z',
            terminal: 'failed',
          }),
        ],
      },
    ]);

    expect(report.all.turns).toBe(2);
    expect(report.all.totalTokens).toBe(15);
    expect(report.all.costMicroUsd).toBe(0);
    expect(report.all.unpricedTurns).toBe(1);
    expect(report.all.unmeasuredTurns).toBe(1);
  });

  it('splits the scheduled runs out, and counts only this bot', async () => {
    const report = await reportFor([
      {
        id: 's1',
        events: [
          created('s1', 'writer', 'Jobs'),
          ...turn({
            sessionId: 's1',
            turnId: 't1',
            at: '2026-03-10T09:00:00.000Z',
            usage: {promptTokens: 1, completionTokens: 1, totalTokens: 2},
            costMicroUsd: 3,
            unattended: true,
          }),
        ],
      },
      {
        id: 's2',
        events: [
          created('s2', 'other', 'Someone else'),
          ...turn({
            sessionId: 's2',
            turnId: 't2',
            at: '2026-03-10T09:00:00.000Z',
            usage: {promptTokens: 100, completionTokens: 100, totalTokens: 200},
            costMicroUsd: 300,
          }),
        ],
      },
    ]);

    expect(report.all).toMatchObject({turns: 1, totalTokens: 2, costMicroUsd: 3});
    expect(report.install).toMatchObject({
      turns: 2,
      totalTokens: 202,
      costMicroUsd: 303,
    });
    expect(report.unattended).toMatchObject({turns: 1, costMicroUsd: 3});
    expect(report.byModel.map((row) => row.model)).toEqual(['gpt-5']);
  });

  it('counts local turns in each period rather than all time', async () => {
    const local = {provider: 'local' as const, model: 'served'};
    const report = await reportFor([
      {
        id: 's1',
        events: [
          created('s1', 'writer', 'Local work'),
          ...turn({
            sessionId: 's1',
            turnId: 't1',
            at: '2026-03-10T09:00:00.000Z',
            model: local,
            usage: {promptTokens: 1, completionTokens: 1, totalTokens: 2},
          }),
          ...turn({
            sessionId: 's1',
            turnId: 't2',
            at: '2026-03-01T09:00:00.000Z',
            model: local,
            usage: {promptTokens: 1, completionTokens: 1, totalTokens: 2},
          }),
        ],
      },
    ]);

    expect(report.all.localTurns).toBe(2);
    expect(report.install.localTurns).toBe(2);
    expect(report.today.localTurns).toBe(1);
    expect(report.week.localTurns).toBe(1);
    expect(report.month.localTurns).toBe(2);
  });

  it('puts a turn in the rolling windows it falls in', async () => {
    const report = await reportFor([
      {
        id: 's1',
        events: [
          created('s1', 'writer', 'Older work'),
          ...turn({
            sessionId: 's1',
            turnId: 't1',
            at: '2026-02-01T09:00:00.000Z',
            usage: {promptTokens: 1, completionTokens: 1, totalTokens: 2},
            costMicroUsd: 10,
          }),
          ...turn({
            sessionId: 's1',
            turnId: 't2',
            at: '2026-03-09T09:00:00.000Z',
            usage: {promptTokens: 1, completionTokens: 1, totalTokens: 2},
            costMicroUsd: 20,
          }),
        ],
      },
    ]);

    expect(report.all.turns).toBe(2);
    expect(report.month.turns).toBe(1);
    expect(report.week.turns).toBe(1);
    expect(report.today.turns).toBe(0);
  });
});
