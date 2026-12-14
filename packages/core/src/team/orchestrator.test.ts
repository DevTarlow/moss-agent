import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

import {afterEach, describe, expect, it} from 'vitest';

import {BotStore} from '../bots/store.js';
import type {DriverEvent, TurnDriver} from '../driver.js';
import {TurnEngine} from '../engine.js';
import {teamPlugin} from '../plugins/builtin/team-plugin.js';
import {PluginHost} from '../plugins/kernel.js';
import {FileSessionStore} from '../store.js';
import {MAX_ROOM_HOPS, TeamOrchestrator, mentionsIn} from './orchestrator.js';

const temps: string[] = [];

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir !== undefined) {
      await rm(dir, {recursive: true, force: true});
    }
  }
});

describe('TeamOrchestrator & plugin-team', () => {
  it('routes @mentions in Team Rooms, supports bot-to-bot handoffs, and enforces MAX_ROOM_HOPS', async () => {
    const root = await mkdtemp(join(tmpdir(), 'moss-team-'));
    temps.push(root);

    const sessions = new FileSessionStore(join(root, 'sessions'));
    const bots = new BotStore(join(root, 'bots'));
    await bots.ensureDefault();
    const ada = await bots.create({name: 'Ada', role: 'Coder'});
    const scout = await bots.create({name: 'Scout', role: 'Reviewer'});

    const speakers: string[] = [];
    const driver: TurnDriver = {
      async *run(input): AsyncGenerator<DriverEvent> {
        yield {type: 'step'};
        const who = input.botId ?? 'moss';
        speakers.push(who);
        // Ada hands off to @Scout; Scout replies back mentioning @Ada (bounded by hop limit!)
        const reply =
          who === ada.id
            ? 'Implemented the fix. @Scout please review.'
            : who === scout.id
              ? 'Looks clean @Ada, one tiny note.'
              : 'Default lead response.';
        yield {type: 'message', text: reply};
        yield {type: 'done'};
      },
      async *resume() {
        yield {type: 'done'};
      },
    };

    const engine = new TurnEngine({store: sessions, driver});
    const team = new TeamOrchestrator({
      store: sessions,
      engine,
      bots,
      roomsRoot: join(root, 'rooms'),
      botsRoot: join(root, 'bots'),
    });

    const room = await team.createRoom({
      name: 'Release Prep',
      memberBotIds: ['moss', ada.id, scout.id],
      leadBotId: 'moss',
    });

    expect(mentionsIn('Hey @Ada check this', [ada, scout]).map((b) => b.id)).toEqual([
      ada.id,
    ]);

    const res = await team.sendRoomMessage({
      sessionId: room.sessionId,
      text: '@Ada fix the bug',
    });

    // Ada speaks -> hands off to Scout -> Scout mentions Ada, who already spoke once so handoff stops cleanly!
    expect(speakers).toEqual([ada.id, scout.id]);
    expect(res.turnsRun).toBeLessThanOrEqual(MAX_ROOM_HOPS);
  });

  it('delegates work to a specialist bot, records bot.handoff, and refuses self/cycle delegation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'moss-del-'));
    temps.push(root);

    const sessions = new FileSessionStore(join(root, 'sessions'));
    const bots = new BotStore(join(root, 'bots'));
    await bots.ensureDefault();
    const scout = await bots.create({name: 'Scout', role: 'Reviewer'});

    const driver: TurnDriver = {
      async *run(input): AsyncGenerator<DriverEvent> {
        yield {type: 'step'};
        yield {
          type: 'message',
          text: `Review from ${input.agentName ?? 'bot'}: zero issues found.`,
        };
        yield {type: 'done'};
      },
      async *resume() {
        yield {type: 'done'};
      },
    };

    const engine = new TurnEngine({store: sessions, driver});
    const team = new TeamOrchestrator({
      store: sessions,
      engine,
      bots,
      roomsRoot: join(root, 'rooms'),
      botsRoot: join(root, 'bots'),
    });

    const parentSessionId = randomUUID();
    await sessions.append(parentSessionId, [
      {
        id: 'p1',
        sessionId: parentSessionId,
        at: new Date().toISOString(),
        type: 'session.created',
        title: 'Main task',
        botId: 'moss',
      },
      {
        id: 'p2',
        sessionId: parentSessionId,
        at: new Date().toISOString(),
        turnId: 'turn-parent',
        type: 'turn.started',
        agentName: 'Moss',
        botId: 'moss',
      },
    ]);

    const selfRefused = await team.delegateWork({
      fromBotId: 'moss',
      toBotId: 'moss',
      task: 'loop',
      parentSessionId,
      parentCallId: 'c-self',
      signal: new AbortController().signal,
    });
    expect(selfRefused.ok).toBe(false);

    const delegated = await team.delegateWork({
      fromBotId: 'moss',
      toBotId: scout.id,
      task: 'Audit auth.ts',
      parentSessionId,
      parentCallId: 'c-1',
      signal: new AbortController().signal,
    });
    expect(delegated.ok).toBe(true);
    expect(delegated.reply).toContain('zero issues found');

    const parentEvents = await sessions.read(parentSessionId);
    expect(parentEvents.some((e) => e.type === 'bot.handoff')).toBe(true);
  });

  it('mounts plugin-team via PluginHost, enforces Main Bot rights, and drains note_bot into prompt', async () => {
    const root = await mkdtemp(join(tmpdir(), 'moss-pteam-'));
    temps.push(root);

    const sessions = new FileSessionStore(join(root, 'sessions'));
    const bots = new BotStore(join(root, 'bots'));
    await bots.ensureDefault();
    const ada = await bots.create({name: 'Ada', role: 'Coder', isMain: false});

    const driver: TurnDriver = {
      async *run() {
        yield {type: 'step'};
        yield {type: 'message', text: 'ok'};
        yield {type: 'done'};
      },
      async *resume() {
        yield {type: 'done'};
      },
    };

    const engine = new TurnEngine({store: sessions, driver});
    const team = new TeamOrchestrator({
      store: sessions,
      engine,
      bots,
      roomsRoot: join(root, 'rooms'),
      botsRoot: join(root, 'bots'),
    });

    const host = new PluginHost();
    host.provide('bots', bots);
    host.provide('team', team);
    const status = await host.mount(teamPlugin);
    expect(status.state).toBe('active');
    expect(status.tools).toContain('delegate_work');
    expect(status.tools).toContain('note_bot');
    expect(status.tools).toContain('propose_bot');

    // Non-main bot cannot run propose_bot
    const proposeTool = host
      .registeredTools()
      .find((t) => t.name === 'propose_bot')!;
    const denied = await proposeTool.execute(
      {name: 'Rogue', role: 'x', instructions: 'y'},
      {
        workspaceRoot: root,
        signal: new AbortController().signal,
        botId: ada.id,
      },
    );
    expect(denied.ok).toBe(false);

    // Leave note for Ada and verify it reaches Ada's prompt section once
    const noteTool = host.registeredTools().find((t) => t.name === 'note_bot')!;
    const noted = await noteTool.execute(
      {botId: ada.id, note: 'Tests pass on Node 24'},
      {workspaceRoot: root, signal: new AbortController().signal, botId: 'moss'},
    );
    expect(noted.ok).toBe(true);

    const firstPrompt = await host.promptSections({botId: ada.id});
    expect(firstPrompt.join('\n')).toContain('Tests pass on Node 24');
    // Drained on delivery
    const secondPrompt = await host.promptSections({botId: ada.id});
    expect(secondPrompt.join('\n')).not.toContain('Tests pass on Node 24');
  });
});
