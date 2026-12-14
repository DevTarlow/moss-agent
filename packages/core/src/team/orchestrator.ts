/**
 * Bot-to-bot collaboration & Team Room orchestrator.
 *
 * Keeps multi-bot coordination deterministic, bounded, and strictly event-sourced:
 * - **Direct delegation (`delegateWork`)**: runs a specialist Bot in a linked child
 *   session (`kind: 'delegation'`), enforcing `MAX_DELEGATION_DEPTH = 2`, cycle
 *   detection, and parent-to-child abort propagation.
 * - **Team Rooms (`createRoom`, `sendRoomMessage`)**: multi-bot group chats with a
 *   shared Space, shared white-box room memory, `@Bot` mention routing, a Lead bot
 *   default, and a strict `MAX_ROOM_HOPS = 4` ceiling so teammates never ping-pong
 *   indefinitely.
 */
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';

import type {BotProfile} from '../bots/presets.js';
import type {BotStore} from '../bots/store.js';
import type {TurnEngine} from '../engine.js';
import {
  pendingGatesIn,
  pendingQuestionsIn,
  type SessionEvent,
  type TurnMode,
} from '../events.js';
import {MemoryStore} from '../memory/memory.js';
import type {FileSessionStore} from '../store.js';
import {BotInboxStore} from './inbox.js';

export const MAX_DELEGATION_DEPTH = 2;
export const MAX_ROOM_HOPS = 4;

export interface DelegationInput {
  fromBotId: string;
  toBotId: string;
  task: string;
  context?: string;
  parentSessionId: string;
  parentCallId: string;
  spaceId?: string;
  signal: AbortSignal;
}

export interface DelegationResult {
  ok: boolean;
  childSessionId?: string;
  toBotName?: string;
  status: 'completed' | 'waiting' | 'failed';
  reply: string;
}

export interface CreateRoomInput {
  name: string;
  spaceId?: string;
  memberBotIds: string[];
  leadBotId?: string;
}

export interface RoomInfo {
  sessionId: string;
  title: string;
  spaceId?: string;
  memberBotIds: string[];
  leadBotId: string;
}

/** Extracts `@BotName` or `@botId` mentions matching any member of `members`, in order. */
export function mentionsIn(
  text: string,
  members: readonly BotProfile[],
): BotProfile[] {
  const hits: Array<{index: number; bot: BotProfile}> = [];
  for (const bot of members) {
    const patterns = [bot.id, bot.name]
      .filter((s) => s.trim().length > 0)
      .map((s) => escapeRegex(s.trim()));
    if (patterns.length === 0) {
      continue;
    }
    const regex = new RegExp(`@(?:${patterns.join('|')})(?![a-z0-9_-])`, 'iu');
    const match = regex.exec(text);
    if (match !== null) {
      hits.push({index: match.index, bot});
    }
  }
  hits.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const out: BotProfile[] = [];
  for (const hit of hits) {
    if (!seen.has(hit.bot.id)) {
      seen.add(hit.bot.id);
      out.push(hit.bot);
    }
  }
  return out;
}

export class TeamOrchestrator {
  private readonly store: FileSessionStore;
  private readonly engine: TurnEngine;
  private readonly bots: BotStore;
  private readonly roomsRoot: string;
  readonly inbox: BotInboxStore;
  private readonly activeChains = new Map<string, string[]>();
  private readonly onSessionChanged?: (sessionId: string) => void;

  constructor(options: {
    store: FileSessionStore;
    engine: TurnEngine;
    bots: BotStore;
    roomsRoot: string;
    botsRoot: string;
    onSessionChanged?: (sessionId: string) => void;
  }) {
    this.store = options.store;
    this.engine = options.engine;
    this.bots = options.bots;
    this.roomsRoot = options.roomsRoot;
    this.inbox = new BotInboxStore(options.botsRoot);
    this.onSessionChanged = options.onSessionChanged;
  }

  roomMemoryFor(sessionId: string): MemoryStore {
    return new MemoryStore(join(this.roomsRoot, sessionId));
  }

  /** Creates a new multi-bot Team Room session on disk. */
  async createRoom(input: CreateRoomInput): Promise<RoomInfo> {
    const title = input.name.trim();
    if (title.length === 0) {
      throw new Error('A Team Room needs a name.');
    }
    const allBots = await this.bots.list();
    const validIds = new Set(allBots.map((b) => b.id));
    const members = [...new Set(input.memberBotIds)].filter((id) =>
      validIds.has(id),
    );
    if (members.length < 2) {
      throw new Error('A Team Room needs at least two bots.');
    }
    const leadBotId =
      input.leadBotId !== undefined && members.includes(input.leadBotId)
        ? input.leadBotId
        : members[0]!;

    const sessionId = randomUUID();
    await this.store.append(sessionId, [
      {
        id: randomUUID(),
        sessionId,
        at: new Date().toISOString(),
        type: 'session.created',
        title: title.slice(0, 80),
        ...(input.spaceId === undefined ? {} : {spaceId: input.spaceId}),
        botId: leadBotId,
        kind: 'room',
        memberBotIds: members,
        leadBotId,
      },
    ]);
    this.onSessionChanged?.(sessionId);
    return {
      sessionId,
      title: title.slice(0, 80),
      ...(input.spaceId === undefined ? {} : {spaceId: input.spaceId}),
      memberBotIds: members,
      leadBotId,
    };
  }

  /**
   * Routes a user message inside a Team Room:
   * - `@Bot` mentions run those member bots in order; otherwise the Lead bot answers.
   * - If a bot's reply mentions another teammate, that teammate may follow up,
   *   strictly capped at `MAX_ROOM_HOPS` turns per user message to prevent loops.
   */
  async sendRoomMessage(input: {
    sessionId: string;
    text: string;
    mode?: TurnMode;
  }): Promise<{sessionId: string; turnsRun: number}> {
    const events = await this.store.read(input.sessionId);
    const created = events.find((e) => e.type === 'session.created');
    if (created?.kind !== 'room' || created.memberBotIds === undefined) {
      throw new Error('That conversation is not a Team Room.');
    }
    const allBots = await this.bots.list();
    const members = created.memberBotIds
      .map((id) => allBots.find((b) => b.id === id))
      .filter((b): b is BotProfile => b !== undefined);
    if (members.length === 0) {
      throw new Error('This Team Room has no available bots.');
    }

    const lead =
      members.find((b) => b.id === created.leadBotId) ?? members[0]!;
    const explicit = mentionsIn(input.text, members);
    const queue: BotProfile[] = explicit.length > 0 ? [...explicit] : [lead];
    const spokenCount = new Map<string, number>();
    let turnsRun = 0;

    while (queue.length > 0 && turnsRun < MAX_ROOM_HOPS) {
      const bot = queue.shift()!;
      const alreadySpoken = spokenCount.get(bot.id) ?? 0;
      if (alreadySpoken >= 2) {
        continue;
      }
      spokenCount.set(bot.id, alreadySpoken + 1);

      const isFirst = turnsRun === 0;
      await this.engine.start({
        sessionId: input.sessionId,
        text: isFirst ? input.text : `Teammate turn for ${bot.name}`,
        skipUserMessage: !isFirst,
        ...(created.spaceId === undefined ? {} : {spaceId: created.spaceId}),
        botId: bot.id,
        agentName: bot.name,
        ...(input.mode === undefined ? {} : {mode: input.mode}),
      });
      turnsRun += 1;
      this.onSessionChanged?.(input.sessionId);

      // Stop chaining if the bot parked on an approval/question card or failed/aborted.
      const after = await this.store.read(input.sessionId);
      if (
        pendingGatesIn(after).length > 0 ||
        pendingQuestionsIn(after).length > 0
      ) {
        break;
      }
      const last = after.at(-1);
      if (last?.type === 'turn.failed' || last?.type === 'turn.aborted') {
        break;
      }

      // Check if this bot handed off via @mention in its final message.
      const latestMsg = latestAssistantMessage(after);
      if (latestMsg !== undefined && latestMsg.botId === bot.id) {
        const handoffs = mentionsIn(latestMsg.text, members).filter(
          (candidate) =>
            candidate.id !== bot.id &&
            !queue.some((queued) => queued.id === candidate.id) &&
            (spokenCount.get(candidate.id) ?? 0) < 1,
        );
        for (const nextBot of handoffs) {
          queue.push(nextBot);
        }
      }
    }

    return {sessionId: input.sessionId, turnsRun};
  }

  /**
   * Delegates a scoped task from one Bot to another specialist Bot in a linked
   * child session, guarding depth, cycles, and abort propagation.
   */
  async delegateWork(input: DelegationInput): Promise<DelegationResult> {
    if (input.fromBotId === input.toBotId) {
      return {
        ok: false,
        status: 'failed',
        reply: 'A bot cannot delegate work to itself. Do the task directly or pick another specialist.',
      };
    }

    const parentChain = this.activeChains.get(input.parentSessionId) ?? [
      input.fromBotId,
    ];
    if (parentChain.includes(input.toBotId)) {
      return {
        ok: false,
        status: 'failed',
        reply: `Delegation cycle refused (${[...parentChain, input.toBotId].join(' → ')}). Complete this step directly.`,
      };
    }
    if (parentChain.length > MAX_DELEGATION_DEPTH) {
      return {
        ok: false,
        status: 'failed',
        reply: `Delegation depth limit (${String(MAX_DELEGATION_DEPTH)}) reached. Finish the work directly instead of delegating further.`,
      };
    }

    const target = await this.bots.get(input.toBotId);
    if (target === undefined) {
      return {
        ok: false,
        status: 'failed',
        reply: `There is no specialist bot with id "${input.toBotId}".`,
      };
    }

    const fromBot = await this.bots.get(input.fromBotId);
    const childSessionId = randomUUID();
    const nextChain = [...parentChain, target.id];
    this.activeChains.set(childSessionId, nextChain);

    const onParentAbort = (): void => {
      this.engine.abort(childSessionId);
    };
    input.signal.addEventListener('abort', onParentAbort, {once: true});

    const promptLines = [
      `Delegated task from ${fromBot?.name ?? input.fromBotId}:`,
      input.task.trim(),
    ];
    if (input.context !== undefined && input.context.trim().length > 0) {
      promptLines.push('', 'Additional context:', input.context.trim());
    }
    promptLines.push(
      '',
      'Return a clear, concise result so your teammate can continue.',
    );

    try {
      await this.engine.start({
        sessionId: childSessionId,
        text: promptLines.join('\n'),
        ...(input.spaceId === undefined ? {} : {spaceId: input.spaceId}),
        botId: target.id,
        agentName: target.name,
        sessionMeta: {
          title: `${fromBot?.name ?? input.fromBotId} → ${target.name}: ${input.task.slice(0, 40)}`,
          kind: 'delegation',
          parentSessionId: input.parentSessionId,
          parentCallId: input.parentCallId,
        },
      });
      this.onSessionChanged?.(childSessionId);

      const childEvents = await this.store.read(childSessionId);
      const waitingGates = pendingGatesIn(childEvents);
      const waitingQuestions = pendingQuestionsIn(childEvents);
      const latest = latestAssistantMessage(childEvents);

      if (waitingGates.length > 0 || waitingQuestions.length > 0) {
        const note =
          `${target.name} paused for user approval or input in delegation session ${childSessionId}. ` +
          'Tell the person to open the delegated task card to approve or answer it.';
        await this.recordHandoff(input, target, childSessionId, 'waiting', note);
        return {
          ok: true,
          childSessionId,
          toBotName: target.name,
          status: 'waiting',
          reply: note,
        };
      }

      const terminal = childEvents.at(-1);
      if (terminal?.type === 'turn.failed') {
        const msg = `${target.name} failed: ${terminal.message}`;
        await this.recordHandoff(input, target, childSessionId, 'failed', msg);
        return {
          ok: false,
          childSessionId,
          toBotName: target.name,
          status: 'failed',
          reply: msg,
        };
      }
      if (terminal?.type === 'turn.aborted') {
        const msg = `${target.name}'s delegated turn was stopped.`;
        await this.recordHandoff(input, target, childSessionId, 'failed', msg);
        return {
          ok: false,
          childSessionId,
          toBotName: target.name,
          status: 'failed',
          reply: msg,
        };
      }

      const reply =
        latest?.text ?? `${target.name} finished without a written summary.`;
      await this.recordHandoff(
        input,
        target,
        childSessionId,
        'completed',
        reply.slice(0, 240),
      );
      return {
        ok: true,
        childSessionId,
        toBotName: target.name,
        status: 'completed',
        reply,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        childSessionId,
        toBotName: target.name,
        status: 'failed',
        reply: `Delegation to ${target.name} failed: ${msg}`,
      };
    } finally {
      input.signal.removeEventListener('abort', onParentAbort);
      this.activeChains.delete(childSessionId);
    }
  }

  private async recordHandoff(
    input: DelegationInput,
    target: BotProfile,
    childSessionId: string,
    status: 'completed' | 'waiting' | 'failed',
    summary: string,
  ): Promise<void> {
    const parentEvents = await this.store.read(input.parentSessionId);
    const turnId =
      [...parentEvents]
        .reverse()
        .find((e) => e.type === 'turn.started')?.turnId ?? 'delegation';
    await this.store.append(input.parentSessionId, [
      {
        id: randomUUID(),
        sessionId: input.parentSessionId,
        turnId,
        at: new Date().toISOString(),
        type: 'bot.handoff',
        callId: input.parentCallId,
        fromBotId: input.fromBotId,
        toBotId: target.id,
        toBotName: target.name,
        childSessionId,
        task: input.task.slice(0, 200),
        status,
        summary: summary.slice(0, 300),
      },
    ]);
    this.onSessionChanged?.(input.parentSessionId);
  }
}

function latestAssistantMessage(
  events: readonly SessionEvent[],
): Extract<SessionEvent, {type: 'assistant.message'}> | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type === 'assistant.message') {
      return ev;
    }
  }
  return undefined;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
