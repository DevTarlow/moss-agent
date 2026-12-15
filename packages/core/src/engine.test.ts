import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import type {DriverEvent, TurnDriver} from './driver.js';
import {TurnBusyError, TurnEngine, looksLikeAPromise} from './engine.js';
import {pendingGatesIn} from './events.js';
import {FileSessionStore, SessionLogError} from './store.js';

/*
 * Scratch files live under the working directory rather than /tmp: this project
 * is developed in an environment that only permits writes inside the workspace,
 * and a test that writes outside it fails there and passes on a laptop.
 */
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.moss-engine-'));
});

afterEach(async () => {
  await rm(root, {recursive: true, force: true});
});

/** Ids that satisfy the store's filename guard and sort in creation order. */
function counter() {
  let next = 0;
  return () => {
    next += 1;
    return `00000000-0000-4000-8000-${String(next).padStart(12, '0')}`;
  };
}

function clock() {
  let tick = 0;
  return () => {
    tick += 1;
    return new Date(1_700_000_000_000 + tick * 1000);
  };
}

/** A driver that yields exactly the events a test needs, then stops. */
function fixedDriver(script: {
  run: DriverEvent[];
  resume?: DriverEvent[];
}): TurnDriver {
  return {
    async *run() {
      for (const event of script.run) {
        yield event;
      }
    },
    async *resume() {
      for (const event of script.resume ?? []) {
        yield event;
      }
    },
  };
}

function engine(
  driver: TurnDriver,
  budgets = {maxSteps: 8, maxToolCalls: 4, timeoutMs: 5000},
) {
  const store = new FileSessionStore(root);
  const updates: string[] = [];
  const instance = new TurnEngine({
    store,
    driver,
    budgets,
    createId: counter(),
    now: clock(),
    onUpdate: (_sessionId, update) => {
      updates.push(update.type);
    },
  });
  return {engine: instance, store, updates};
}

const ANSWER: DriverEvent[] = [
  {type: 'step'},
  {type: 'text', text: 'Hello', partial: true},
  {type: 'message', text: 'Hello there.'},
  {type: 'done'},
];

describe('a turn', () => {
  it('writes the opening, the answer and a completion to the log', async () => {
    const {engine: turnEngine, store} = engine(fixedDriver({run: ANSWER}));
    const {sessionId} = await turnEngine.start({text: 'Say hello'});

    const events = await store.read(sessionId);
    expect(events.map((event) => event.type)).toEqual([
      'session.created',
      'user.message',
      'turn.started',
      'assistant.message',
      'turn.completed',
    ]);
    expect(events[0]).toMatchObject({title: 'Say hello'});
    expect(events[3]).toMatchObject({text: 'Hello there.', author: 'Moss'});
  });

  /*
   * The number the window draws as "Thought for 1s".
   *
   * It is taken from the deltas rather than from the request, because the request
   * includes the server reading the prompt — time the model did not spend thinking.
   * The clock here moves a second per reading, so the number is the measurement rather
   * than merely present.
   */
  it('records how long a response thought before it spoke', async () => {
    const {engine: turnEngine, store} = engine(
      fixedDriver({
        run: [
          {type: 'step'},
          {type: 'reasoning', text: 'They want a greeting.', partial: true},
          {type: 'text', text: 'Hello', partial: true},
          {
            type: 'message',
            text: 'Hello there.',
            reasoning: 'They want a greeting.',
          },
          {type: 'done'},
        ],
      }),
    );
    const {sessionId} = await turnEngine.start({text: 'Say hello'});
    const events = await store.read(sessionId);
    expect(events[3]).toMatchObject({
      type: 'assistant.message',
      reasoning: 'They want a greeting.',
      reasoningMs: 1000,
    });
  });

  it('records no thinking time for a response that did not think', async () => {
    const {engine: turnEngine, store} = engine(fixedDriver({run: ANSWER}));
    const {sessionId} = await turnEngine.start({text: 'Say hello'});
    const events = await store.read(sessionId);
    expect(events[3]).not.toHaveProperty('reasoningMs');
  });

  it('titles a conversation from its first line, not its first paragraph', async () => {
    const {engine: turnEngine, store} = engine(fixedDriver({run: ANSWER}));
    const {sessionId} = await turnEngine.start({
      text: 'First line\nsecond line',
    });
    const events = await store.read(sessionId);
    expect(events[0]).toMatchObject({title: 'First line'});
  });

  it('counts a step against the budget and fails the turn past it', async () => {
    const {engine: turnEngine, store} = engine(
      fixedDriver({
        run: [
          {type: 'step'},
          {type: 'step'},
          {type: 'message', text: 'Still going.'},
          {type: 'done'},
        ],
      }),
      {maxSteps: 1, maxToolCalls: 4, timeoutMs: 5000},
    );
    const {sessionId} = await turnEngine.start({text: 'Go'});
    const last = (await store.read(sessionId)).at(-1);
    expect(last?.type).toBe('turn.failed');
    expect(last).toMatchObject({code: 'steps'});
    /*
     * A failure says what a person can do about it: the budget in the words the
     * Settings card uses, and the control to change. "The turn used its 1 model
     * steps before it finished" is a sentence about the harness, and the person
     * reading it asked for a file to be edited.
     */
    const said = last?.type === 'turn.failed' ? last.message : '';
    expect(said).toContain('ran out of model steps');
    expect(said).toContain('Model steps in Settings');
  });

  it('says the same about a distance measured in tool calls', async () => {
    const {engine: turnEngine, store} = engine(
      fixedDriver({
        run: [
          {type: 'step'},
          {type: 'tool.call', callId: 'c1', tool: 'read_file', args: {path: 'a'}},
          {type: 'tool.call', callId: 'c2', tool: 'read_file', args: {path: 'b'}},
          {type: 'done'},
        ],
      }),
      {maxSteps: 8, maxToolCalls: 1, timeoutMs: 5000},
    );
    const {sessionId} = await turnEngine.start({text: 'Go'});
    const last = (await store.read(sessionId)).at(-1);
    expect(last).toMatchObject({type: 'turn.failed', code: 'tools'});
    const said = last?.type === 'turn.failed' ? last.message : '';
    expect(said).toContain('ran out of tool calls');
    expect(said).toContain('Tool calls in Settings');
  });

  it('reports a turn with no visible words as a failure, not an answer', async () => {
    const {engine: turnEngine, store} = engine(
      fixedDriver({run: [{type: 'step'}, {type: 'done'}]}),
    );
    const {sessionId} = await turnEngine.start({text: 'Anything?'});
    const last = (await store.read(sessionId)).at(-1);
    expect(last).toMatchObject({type: 'turn.failed', code: 'silent'});
  });
});

describe('a turn that ended on a promise', () => {
  /*
   * The observed failure: asked what a file it had just written was about, the model
   * answered "Let me check the song's context to give you an accurate answer." and
   * stopped — 1 step, 0 tool calls, stored as a completed turn. The page was never
   * read and the person was told nothing was wrong.
   */
  const PROMISE = 'Let me check the song\u2019s context to give you an accurate answer.';

  /** A driver that promises on its first invocation and answers on the second. */
  function promisingDriver(options: {answers: boolean}): {
    driver: TurnDriver;
    nudges: Array<string | undefined>;
  } {
    const nudges: Array<string | undefined> = [];
    const driver: TurnDriver = {
      async *run(input) {
        nudges.push(input.nudge);
        yield {type: 'step'};
        if (input.nudge === undefined) {
          yield {type: 'message', text: PROMISE};
          yield {type: 'done'};
          return;
        }
        yield {
          type: 'message',
          text: options.answers
            ? 'It is a love song about total devotion.'
            : 'Let me fetch the page now.',
        };
        yield {type: 'done'};
      },
      async *resume() {
        yield {type: 'step'};
        yield {type: 'done'};
      },
    };
    return {driver, nudges};
  }

  it('asks once more, and stores the answer it should have given', async () => {
    const {driver, nudges} = promisingDriver({answers: true});
    const {engine: turnEngine, store} = engine(driver);
    const {sessionId} = await turnEngine.start({text: 'What is that about?'});

    const events = await store.read(sessionId);
    expect(nudges).toHaveLength(2);
    expect(nudges[1]).toContain('You announced that and then stopped');
    expect(events.filter((event) => event.type === 'assistant.message')).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({type: 'turn.completed'});
    const answer = events.at(-2);
    expect(answer?.type === 'assistant.message' ? answer.text : '').toContain(
      'love song',
    );
  });

  it('reports a second promise rather than calling the turn finished', async () => {
    const {driver, nudges} = promisingDriver({answers: false});
    const {engine: turnEngine, store} = engine(driver);
    const {sessionId} = await turnEngine.start({text: 'What is that about?'});

    const last = (await store.read(sessionId)).at(-1);
    expect(nudges).toHaveLength(2);
    expect(last).toMatchObject({type: 'turn.failed', code: 'promise'});
    const said = last?.type === 'turn.failed' ? last.message : '';
    expect(said).toContain('stopped without doing it');
  });

  it('leaves a short answer that opens the same way alone', async () => {
    const {engine: turnEngine, store} = engine(
      fixedDriver({
        run: [
          {type: 'step'},
          {type: 'message', text: 'Let me know if you want the whole album.'},
          {type: 'done'},
        ],
      }),
    );
    const {sessionId} = await turnEngine.start({text: 'Thanks'});
    const events = await store.read(sessionId);
    expect(events.at(-1)).toMatchObject({type: 'turn.completed'});
    expect(events.filter((event) => event.type === 'assistant.message')).toHaveLength(1);
  });
});

describe('the words that count as a promise', () => {
  it('reads an announcement with no answer behind it', () => {
    expect(looksLikeAPromise('Let me check that page for you.')).toBe(true);
    expect(looksLikeAPromise("I'll search for the lyrics first.")).toBe(true);
    expect(looksLikeAPromise("Let me check the song\u2019s context.")).toBe(true);
  });

  it('leaves a sign-off, a question and a paragraph alone', () => {
    expect(looksLikeAPromise('Let me know if you want more.')).toBe(false);
    expect(looksLikeAPromise('Let me see \u2014 which file did you mean?')).toBe(false);
    expect(
      looksLikeAPromise(
        `Let me explain what the song is about. ${'It is a love song. '.repeat(20)}`,
      ),
    ).toBe(false);
    expect(looksLikeAPromise('It is a love song about devotion.')).toBe(false);
  });
});

describe('a gated call', () => {
  const GATED: DriverEvent[] = [
    {type: 'step'},
    {
      type: 'tool.call',
      callId: 'call_1',
      tool: 'delete_file',
      args: {path: 'a'},
    },
    {
      type: 'approval.request',
      callId: 'call_1',
      tool: 'delete_file',
      args: {path: 'a'},
      hint: 'It is gone for good.',
      preview: {beforeLabel: 'you have now', before: 'line one', note: '12 bytes'},
    },
  ];

  it('parks the turn with no terminal event and a card in the log', async () => {
    const {engine: turnEngine, store} = engine(fixedDriver({run: GATED}));
    const {sessionId} = await turnEngine.start({text: 'Delete it'});

    const events = await store.read(sessionId);
    expect(events.some((event) => event.type === 'turn.completed')).toBe(false);
    expect(events.at(-1)?.type).toBe('approval.requested');
    expect(pendingGatesIn(events)).toHaveLength(1);
    /*
     * The card's two sides survive the log and reach the window. The log is the only
     * source: a reload rebuilds the card from these events, so a preview held in
     * memory would be a card that changes shape when the window is reopened.
     */
    const gate = (await turnEngine.transcript(sessionId)).pendingGates[0];
    expect(gate?.preview).toEqual({
      beforeLabel: 'you have now',
      before: 'line one',
      note: '12 bytes',
    });
    expect(turnEngine.isRunning(sessionId)).toBe(false);
  });

  it('resumes and completes when the card is approved', async () => {
    const {engine: turnEngine, store} = engine(
      fixedDriver({
        run: GATED,
        resume: [
          {type: 'step'},
          {
            type: 'tool.result',
            callId: 'call_1',
            tool: 'delete_file',
            ok: true,
            result: 'Deleted.',
          },
          {type: 'message', text: 'Done.'},
          {type: 'done'},
        ],
      }),
    );
    const {sessionId} = await turnEngine.start({text: 'Delete it'});
    await turnEngine.approve({sessionId, callId: 'call_1', confirmed: true});

    const events = await store.read(sessionId);
    const types = events.map((event) => event.type);
    expect(types).toContain('approval.decided');
    expect(types.at(-1)).toBe('turn.completed');
    expect(pendingGatesIn(events)).toHaveLength(0);
  });

  it('records a refusal as a result the model can read', async () => {
    const {engine: turnEngine, store} = engine(
      fixedDriver({
        run: GATED,
        resume: [
          {
            type: 'tool.result',
            callId: 'call_1',
            tool: 'delete_file',
            ok: false,
            result: 'The person declined.',
          },
          {type: 'message', text: 'Left it alone.'},
          {type: 'done'},
        ],
      }),
    );
    const {sessionId} = await turnEngine.start({text: 'Delete it'});
    await turnEngine.approve({sessionId, callId: 'call_1', confirmed: false});

    const events = await store.read(sessionId);
    const result = events.find((event) => event.type === 'tool.result');
    expect(result).toMatchObject({ok: false, callId: 'call_1'});
    expect(events.at(-1)?.type).toBe('turn.completed');
  });

  it('refuses a card that is not waiting', async () => {
    const {engine: turnEngine} = engine(fixedDriver({run: ANSWER}));
    const {sessionId} = await turnEngine.start({text: 'Hello'});
    await expect(
      turnEngine.approve({sessionId, callId: 'call_nope', confirmed: true}),
    ).rejects.toThrow(/No approval is waiting/u);
  });
});

describe('abandoning an unanswered card', () => {
  it('closes it before the next message, so no call is left without an answer', async () => {
    // The first turn parks on a card; the second one answers properly, so what is
    // left in the log is the abandoned gate and nothing of the new turn's.
    let runs = 0;
    const driver: TurnDriver = {
      async *run() {
        runs += 1;
        yield {type: 'step'};
        if (runs === 1) {
          yield {
            type: 'tool.call',
            callId: 'call_1',
            tool: 'delete_file',
            args: {},
          };
          yield {
            type: 'approval.request',
            callId: 'call_1',
            tool: 'delete_file',
            args: {},
          };
          return;
        }
        yield {type: 'message', text: 'Fine.'};
        yield {type: 'done'};
      },
      async *resume() {
        yield {type: 'done'};
      },
    };
    const {engine: turnEngine, store} = engine(driver);
    const {sessionId} = await turnEngine.start({text: 'Delete it'});

    // A second message abandons the card that was left on screen.
    await turnEngine.start({sessionId, text: 'Actually, never mind'});

    const events = await store.read(sessionId);
    expect(pendingGatesIn(events)).toHaveLength(0);
    const synthetic = events.filter(
      (event) => event.type === 'tool.result' && event.synthetic === true,
    );
    expect(synthetic).toHaveLength(1);
    const aborted = events.filter((event) => event.type === 'turn.aborted');
    expect(aborted).toHaveLength(1);
  });
});

describe('one turn at a time', () => {
  it('refuses a second turn while one is running', async () => {
    let release: (() => void) | undefined;
    let reachedDriver: (() => void) | undefined;
    const started = new Promise<void>((ready) => {
      reachedDriver = ready;
    });

    const driver: TurnDriver = {
      async *run() {
        yield {type: 'step'};
        reachedDriver?.();
        await new Promise<void>((settle) => {
          release = settle;
        });
        yield {type: 'message', text: 'Late.'};
        yield {type: 'done'};
      },
      async *resume() {
        yield {type: 'done'};
      },
    };
    const {engine: turnEngine, store} = engine(driver);

    const first = turnEngine.start({text: 'One'});
    // Wait until the driver is actually running, which means the engine owns the
    // session; the opening events are already on disk by then, so the id is
    // readable rather than guessed at.
    await started;
    const [summary] = await store.list();
    expect(summary).toBeDefined();

    // The engine reserves the session before its first await, so this second call
    // sees it as busy without waiting for the first to finish.
    await expect(
      turnEngine.start({sessionId: summary?.id, text: 'Two'}),
    ).rejects.toBeInstanceOf(TurnBusyError);

    release?.();
    const {sessionId} = await first;
    expect(turnEngine.isRunning(sessionId)).toBe(false);
  });
});

describe('the store', () => {
  it('refuses a damaged line rather than skipping it', async () => {
    const store = new FileSessionStore(root);
    const sessionId = counter()();
    await store.append(sessionId, [
      {
        id: 'x',
        sessionId,
        at: new Date().toISOString(),
        type: 'session.created',
        title: 'Fine',
      },
    ]);
    await writeFile(join(root, `${sessionId}.jsonl`), '{"type":"nonsense"}\n', {
      flag: 'a',
    });

    await expect(store.read(sessionId)).rejects.toBeInstanceOf(SessionLogError);
    await expect(store.read(sessionId)).rejects.toThrow(/line 2/u);
  });

  it('refuses an id that would leave the folder', async () => {
    const store = new FileSessionStore(root);
    await expect(store.read('../../etc/passwd')).rejects.toThrow(
      /not a conversation id/u,
    );
  });

  it('lists a conversation that reached session.created, and nothing else', async () => {
    const {engine: turnEngine} = engine(fixedDriver({run: ANSWER}));
    const {sessionId} = await turnEngine.start({text: 'Listed'});
    const store = new FileSessionStore(root);
    const summaries = await store.list();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({id: sessionId, title: 'Listed'});
  });
});

describe('budgets that can change between turns', () => {
  it('reads them when the turn starts, not when the engine was built', async () => {
    /*
     * Settings has to be able to change what a turn may spend without rebuilding the
     * engine, because a rebuilt engine forgets the abort of whatever is running. So
     * the numbers are asked for at the start of each turn — and read once, so a change
     * made mid-turn cannot move the deadline that turn is already living under.
     */
    const store = new FileSessionStore(root);
    let allowed = 1;
    const instance = new TurnEngine({
      store,
      driver: fixedDriver({
        run: [
          {type: 'step'},
          {type: 'step'},
          {type: 'message', text: 'done', reasoning: ''},
        ],
      }),
      budgets: () => ({maxSteps: allowed, maxToolCalls: 4, timeoutMs: 5000}),
      createId: counter(),
      now: clock(),
    });

    // One step is not enough for two, so the first turn stops on the cap.
    const first = await instance.start({text: 'go'});
    const afterFirst = await store.read(first.sessionId);
    expect(afterFirst.at(-1)?.type).toBe('turn.failed');

    // Raise it, and the same engine lets the next turn through.
    allowed = 8;
    await instance.start({sessionId: first.sessionId, text: 'again'});
    const afterSecond = await store.read(first.sessionId);
    expect(afterSecond.at(-1)?.type).toBe('turn.completed');
  });
});

describe('interrupted turn recovery and mid-turn steering', () => {
  it('flags an unclosed turn with no pending gate as interrupted and dismisses it cleanly', async () => {
    const store = new FileSessionStore(root);
    const sessionId = counter()();
    await store.append(sessionId, [
      {
        id: 'e1',
        sessionId,
        at: '2026-01-01T00:00:00.000Z',
        type: 'session.created',
        title: 'Interrupted',
      },
      {
        id: 'e2',
        sessionId,
        at: '2026-01-01T00:00:01.000Z',
        turnId: 't1',
        type: 'user.message',
        text: 'hello',
      },
      {
        id: 'e3',
        sessionId,
        at: '2026-01-01T00:00:02.000Z',
        turnId: 't1',
        type: 'turn.started',
        agentName: 'Moss',
      },
    ]);

    const instance = new TurnEngine({
      store,
      driver: fixedDriver({run: ANSWER}),
      createId: counter(),
      now: clock(),
    });

    const before = await instance.transcript(sessionId);
    expect(before.interrupted).toBe(true);

    const after = await instance.dismissInterrupted(sessionId);
    expect(after.interrupted).toBeUndefined();
    expect(after.events.at(-1)?.type).toBe('turn.aborted');
  });

  it('queues mid-turn steering and drains it to the running driver', async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let drained: string[] = [];
    const driver: TurnDriver = {
      async *run(input) {
        yield {type: 'step'};
        await waiting;
        drained = input.drainSteer?.() ?? [];
        for (const text of drained) {
          yield {type: 'user.steer', text};
        }
        yield {type: 'message', text: 'Adjusted.'};
        yield {type: 'done'};
      },
      async *resume() {
        yield {type: 'done'};
      },
    };
    const {engine: instance, store} = engine(driver);
    const running = instance.start({text: 'Work'});
    // Wait a tick for the turn to become active
    await new Promise((r) => setTimeout(r, 10));
    const [summary] = await store.list();
    expect(instance.steer(summary!.id, 'use TypeScript')).toBe(true);
    release();
    const {sessionId} = await running;
    expect(drained).toEqual(['use TypeScript']);
    const events = await store.read(sessionId);
    expect(events.some((e) => e.type === 'user.steer')).toBe(true);
  });
});
