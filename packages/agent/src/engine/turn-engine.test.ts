import {describe, expect, it} from 'vitest';

import {resolveHarness} from '../harness/resolve.js';
import type {
  HarnessAppDefaults,
  HarnessProfile,
  HarnessSpec,
} from '../harness/spec.js';
import type {
  DriverEvent,
  DriverRecover,
  DriverResume,
  DriverRun,
  TurnDriver,
} from './driver.js';
import {pendingGatesIn} from './events.js';
import {MemoryEventStore} from './event-store.js';
import {GateNotFoundError, TurnBusyError, TurnEngine} from './turn-engine.js';
import type {EngineUpdate} from './turn-engine.js';

const app: HarnessAppDefaults = {
  model: {provider: 'deepseek', model: 'deepseek-chat'},
  allowPrivateNetworkFetch: false,
  learning: {mode: 'propose', retainTraces: false},
};

const profile: HarnessProfile = {
  id: 'writer',
  name: 'Writer',
  role: 'Write for the person.',
  enabledTools: ['read_file', 'write_file'],
  enabledSkills: [],
};

function harness(overrides: Partial<HarnessAppDefaults> = {}): HarnessSpec {
  return resolveHarness({
    profile,
    app: {...app, ...overrides},
    version: 1,
  });
}

class ScriptedDriver implements TurnDriver {
  readonly runs: DriverEvent[][];
  readonly resumes: DriverEvent[][];
  runCalls = 0;
  resumeCalls = 0;
  lastDecisions: DriverResume['decisions'] = [];
  lastRunInstruction: string | undefined;
  lastResumeInstruction: string | undefined;
  /** What each rescue returns, in order. Empty means the model had nothing. */
  recoveries: string[] = [];
  lastRecover: DriverRecover | undefined;

  constructor(runs: DriverEvent[][], resumes: DriverEvent[][] = []) {
    this.runs = runs;
    this.resumes = resumes;
  }

  async *run(input: DriverRun): AsyncIterable<DriverEvent> {
    this.runCalls += 1;
    this.lastRunInstruction = input.instruction;
    for (const event of this.runs.shift() ?? []) {
      yield event;
    }
  }

  async *resume(input: DriverResume): AsyncIterable<DriverEvent> {
    this.resumeCalls += 1;
    this.lastDecisions = input.decisions;
    this.lastResumeInstruction = input.instruction;
    for (const event of this.resumes.shift() ?? []) {
      yield event;
    }
  }

  async recover(input: DriverRecover): Promise<string> {
    this.lastRecover = input;
    return this.recoveries.shift() ?? '';
  }
}

function engineFor(driver: TurnDriver): {
  engine: TurnEngine;
  store: MemoryEventStore;
} {
  const store = new MemoryEventStore();
  let counter = 0;
  const engine = new TurnEngine({
    store,
    driver,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    createId: () => `id-${(counter += 1)}`,
  });
  return {engine, store};
}

async function collect(
  stream: AsyncIterable<EngineUpdate>,
): Promise<EngineUpdate[]> {
  const updates: EngineUpdate[] = [];
  for await (const update of stream) {
    updates.push(update);
  }
  return updates;
}

describe('TurnEngine', () => {
  it('persists the opening, the reply and the completion', async () => {
    const driver = new ScriptedDriver([
      [
        {type: 'step'},
        {type: 'text', text: 'Hel', partial: true},
        {type: 'text', text: 'lo', partial: true},
        {type: 'message', text: 'Hello'},
        {
          type: 'usage',
          usage: {promptTokens: 3, completionTokens: 2, totalTokens: 5},
        },
        {type: 'done'},
      ],
    ]);
    const {engine, store} = engineFor(driver);

    const updates = await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Hi',
        harness: harness(),
      }),
    );

    expect(
      updates
        .filter((update) => update.type === 'delta')
        .map((update) => (update.type === 'delta' ? update.text : '')),
    ).toEqual(['Hel', 'lo']);

    const events = await store.read('s1');
    expect(events.map((event) => event.type)).toEqual([
      'session.created',
      'user.message',
      'turn.started',
      'assistant.message',
      'turn.completed',
    ]);
    const assistant = events.find(
      (event) => event.type === 'assistant.message',
    );
    expect(assistant).toMatchObject({text: 'Hello', author: 'Writer'});
    const started = events.find((event) => event.type === 'turn.started');
    expect(started).toMatchObject({
      profileId: 'writer',
      harnessVersion: 1,
      model: {provider: 'deepseek', model: 'deepseek-chat'},
    });
  });

  it('records what the turn cost on the event that ends it', async () => {
    const driver = new ScriptedDriver([
      [
        {type: 'step'},
        {type: 'tool.call', callId: 'c1', tool: 'read_file', args: {}},
        {
          type: 'tool.result',
          callId: 'c1',
          tool: 'read_file',
          ok: false,
          result: 'No such file.',
        },
        {type: 'step'},
        {type: 'message', text: 'I could not read it.'},
        {type: 'done'},
      ],
    ]);
    const {engine, store} = engineFor(driver);

    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Read it',
        harness: harness(),
      }),
    );

    const events = await store.read('s1');
    const completed = events.find((event) => event.type === 'turn.completed');
    /*
     * `durationMs` is zero here because the test injects a fixed clock. What is
     * asserted is the shape and the counts; the clock is not this test's job.
     */
    expect(completed?.outcome).toEqual({
      steps: 2,
      toolCalls: 1,
      toolErrors: 1,
      approvals: 0,
      durationMs: 0,
    });
  });

  /*
   * "Thought for 8s" has to be the time on the private channel, not the wall
   * time of the turn. The clock is closed when the first visible word arrives —
   * and again when the model reaches for a tool — so the row cannot bill an
   * answer's generation to the thinking that came before it.
   */
  it('records how long the thinking streamed before the answer started', async () => {
    let clock = Date.parse('2026-01-01T00:00:00.000Z');
    const driver: TurnDriver = {
      async *run(): AsyncIterable<DriverEvent> {
        yield {type: 'step'};
        yield {type: 'reasoning', text: 'Weighing ', partial: true};
        clock += 4_000;
        yield {type: 'reasoning', text: 'it up.', partial: true};
        clock += 1_000;
        yield {type: 'text', text: 'Done.', partial: true};
        clock += 30_000;
        yield {type: 'message', text: 'Done.', reasoning: 'Weighing it up.'};
        yield {type: 'done'};
      },
      async *resume(): AsyncIterable<DriverEvent> {},
    };
    const store = new MemoryEventStore();
    let counter = 0;
    const engine = new TurnEngine({
      store,
      driver,
      now: () => new Date(clock),
      createId: () => `id-${(counter += 1)}`,
    });

    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Do it',
        harness: harness(),
      }),
    );

    const events = await store.read('s1');
    expect(
      events.find((event) => event.type === 'assistant.message'),
    ).toMatchObject({
      text: 'Done.',
      reasoning: 'Weighing it up.',
      reasoningMs: 5_000,
    });
  });

  it('sums the tokens of every model request in a turn', async () => {
    const driver = new ScriptedDriver([
      [
        {type: 'step'},
        {
          type: 'usage',
          usage: {promptTokens: 10, completionTokens: 5, totalTokens: 15},
        },
        {type: 'tool.call', callId: 'c1', tool: 'read_file', args: {}},
        {
          type: 'tool.result',
          callId: 'c1',
          tool: 'read_file',
          ok: true,
          result: 'x',
        },
        {type: 'step'},
        {
          type: 'usage',
          usage: {promptTokens: 20, completionTokens: 7, totalTokens: 27},
        },
        {type: 'message', text: 'Done.'},
        {type: 'done'},
      ],
    ]);
    const {engine, store} = engineFor(driver);

    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Read it.',
        harness: harness(),
      }),
    );

    const completed = (await store.read('s1')).find(
      (event) => event.type === 'turn.completed',
    );
    // Two requests, each billed its own prompt: 30 in, 12 out.
    expect(completed).toMatchObject({
      usage: {promptTokens: 30, completionTokens: 12, totalTokens: 42},
    });
  });

  it('prices the summed tokens at the price the opening froze', async () => {
    const driver = new ScriptedDriver([
      [
        {type: 'step'},
        {
          type: 'usage',
          usage: {promptTokens: 10, completionTokens: 5, totalTokens: 15},
        },
        {type: 'message', text: 'Done.'},
        {type: 'done'},
      ],
    ]);
    const {engine, store} = engineFor(driver);

    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Hi.',
        harness: harness(),
        pricing: {inputPerMillion: 2, outputPerMillion: 10},
      }),
    );

    const events = await store.read('s1');
    expect(events.find((event) => event.type === 'turn.started')).toMatchObject(
      {pricing: {inputPerMillion: 2, outputPerMillion: 10}},
    );
    // 10 × $2/1M + 5 × $10/1M = 70 micro-dollars.
    expect(events.find((event) => event.type === 'turn.completed')).toMatchObject(
      {costMicroUsd: 70},
    );
  });

  it('stores the turn instruction and replays it on resume', async () => {
    const driver = new ScriptedDriver(
      [
        [
          {type: 'step'},
          {type: 'message', text: 'I need to write.'},
          {
            type: 'approval.request',
            callId: 'call-1',
            tool: 'write_file',
            args: {path: 'a.md'},
          },
          {type: 'done'},
        ],
      ],
      [[{type: 'step'}, {type: 'message', text: 'Done.'}, {type: 'done'}]],
    );
    const {engine, store} = engineFor(driver);
    const spec = harness();
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Write it briefly',
        harness: spec,
        instruction: 'Answer in two sentences.',
      }),
    );
    expect(driver.lastRunInstruction).toBe('Answer in two sentences.');
    const started = (await store.read('s1')).find(
      (event) => event.type === 'turn.started',
    );
    expect(started).toMatchObject({instruction: 'Answer in two sentences.'});

    await collect(
      engine.approve({
        sessionId: 's1',
        callId: 'call-1',
        confirmed: true,
        harness: spec,
      }),
    );
    expect(driver.lastResumeInstruction).toBe('Answer in two sentences.');
  });

  it('refuses to resume a card after the harness changed', async () => {
    const driver = new ScriptedDriver([
      [
        {type: 'step'},
        {type: 'message', text: 'I need to write.'},
        {
          type: 'approval.request',
          callId: 'call-1',
          tool: 'write_file',
          args: {path: 'a.md'},
        },
        {type: 'done'},
      ],
    ]);
    const {engine, store} = engineFor(driver);
    const original = harness();
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Write.',
        harness: original,
      }),
    );
    const changed = {...original, version: original.version + 1};
    await expect(
      collect(
        engine.approve({
          sessionId: 's1',
          callId: 'call-1',
          confirmed: true,
          harness: changed,
        }),
      ),
    ).rejects.toThrow('instructions changed');
    expect(driver.resumeCalls).toBe(0);
    expect(
      pendingGatesIn(await store.read('s1')).map((gate) => gate.callId),
    ).toEqual(['call-1']);
  });

  it('allows a new turn after the previous one completed', async () => {
    const driver = new ScriptedDriver([
      [{type: 'step'}, {type: 'message', text: 'One'}, {type: 'done'}],
    ]);
    const {engine} = engineFor(driver);
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'First',
        harness: harness(),
      }),
    );
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Second',
        harness: harness(),
      }),
    );
    expect(driver.runCalls).toBe(2);
  });

  it('leaves a gated turn waiting and resumes it after the click', async () => {
    const driver = new ScriptedDriver(
      [
        [
          {type: 'step'},
          {type: 'text', text: 'I can write that.', partial: true},
          {type: 'message', text: 'I can write that.'},
          {
            type: 'approval.request',
            callId: 'call-1',
            tool: 'write_file',
            args: {path: 'a.md'},
            hint: 'Replace a.md',
          },
          {type: 'done'},
        ],
      ],
      [
        [
          {type: 'step'},
          {
            type: 'tool.result',
            callId: 'call-1',
            tool: 'write_file',
            ok: true,
            result: 'wrote a.md',
          },
          {type: 'message', text: 'Done.'},
          {type: 'done'},
        ],
      ],
    );
    const {engine, store} = engineFor(driver);
    const spec = harness();
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Write a.md',
        harness: spec,
      }),
    );

    const gates = await engine.pendingGates('s1');
    expect(gates).toHaveLength(1);
    expect(gates[0]).toMatchObject({
      callId: 'call-1',
      tool: 'write_file',
      hint: 'Replace a.md',
    });
    const before = await store.read('s1');
    expect(before.map((event) => event.type)).not.toContain('turn.completed');

    await collect(
      engine.approve({
        sessionId: 's1',
        callId: 'call-1',
        confirmed: true,
        harness: spec,
      }),
    );

    expect(driver.resumeCalls).toBe(1);
    expect(driver.lastDecisions).toEqual([{callId: 'call-1', confirmed: true}]);
    const after = await store.read('s1');
    expect(after.map((event) => event.type)).toEqual([
      'session.created',
      'user.message',
      'turn.started',
      'assistant.message',
      'approval.requested',
      'approval.decided',
      'tool.result',
      'assistant.message',
      'turn.completed',
    ]);
    expect(await engine.pendingGates('s1')).toEqual([]);
  });

  it('prices a resumed turn at the price its opening froze', async () => {
    const driver = new ScriptedDriver(
      [
        [
          {type: 'step'},
          {
            type: 'usage',
            usage: {promptTokens: 10, completionTokens: 5, totalTokens: 15},
          },
          {
            type: 'approval.request',
            callId: 'call-1',
            tool: 'write_file',
            args: {path: 'a.md'},
            hint: 'Replace a.md',
          },
          {type: 'done'},
        ],
      ],
      [
        [
          {type: 'step'},
          {
            type: 'usage',
            usage: {promptTokens: 10, completionTokens: 5, totalTokens: 15},
          },
          {
            type: 'tool.result',
            callId: 'call-1',
            tool: 'write_file',
            ok: true,
            result: 'wrote a.md',
          },
          {type: 'message', text: 'Done.'},
          {type: 'done'},
        ],
      ],
    );
    const {engine, store} = engineFor(driver);
    const spec = harness();
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Write a.md',
        harness: spec,
        pricing: {inputPerMillion: 2, outputPerMillion: 10},
      }),
    );

    await collect(
      engine.approve({
        sessionId: 's1',
        callId: 'call-1',
        confirmed: true,
        harness: spec,
      }),
    );

    const completed = (await store.read('s1')).find(
      (event) => event.type === 'turn.completed',
    );
    /*
     * Both requests, at the price the opening froze: 20 in × $2 + 10 out × $10
     * = 140 micro-dollars, even though `approve` was given no price. The
     * pre-approval request's tokens are on the card the resume answered.
     */
    expect(completed).toMatchObject({
      usage: {promptTokens: 20, completionTokens: 10, totalTokens: 30},
      costMicroUsd: 140,
    });
  });

  it('reports the whole turn across two approval gates', async () => {
    const driver = new ScriptedDriver(
      [
        [
          {type: 'step'},
          {
            type: 'usage',
            usage: {promptTokens: 10, completionTokens: 5, totalTokens: 15},
          },
          {
            type: 'approval.request',
            callId: 'call-1',
            tool: 'write_file',
            args: {path: 'a.md'},
          },
          {type: 'done'},
        ],
      ],
      [
        [
          {type: 'step'},
          {
            type: 'usage',
            usage: {promptTokens: 20, completionTokens: 7, totalTokens: 27},
          },
          {
            type: 'tool.result',
            callId: 'call-1',
            tool: 'write_file',
            ok: true,
            result: 'wrote a.md',
          },
          {
            type: 'approval.request',
            callId: 'call-2',
            tool: 'write_file',
            args: {path: 'b.md'},
          },
          {type: 'done'},
        ],
        [
          {type: 'step'},
          {
            type: 'usage',
            usage: {promptTokens: 5, completionTokens: 3, totalTokens: 8},
          },
          {
            type: 'tool.result',
            callId: 'call-2',
            tool: 'write_file',
            ok: true,
            result: 'wrote b.md',
          },
          {type: 'message', text: 'Both done.'},
          {type: 'done'},
        ],
      ],
    );
    const {engine, store} = engineFor(driver);
    const spec = harness();
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Write a.md and then b.md',
        harness: spec,
        pricing: {inputPerMillion: 2, outputPerMillion: 10},
      }),
    );

    await collect(
      engine.approve({
        sessionId: 's1',
        callId: 'call-1',
        confirmed: true,
        harness: spec,
      }),
    );
    await collect(
      engine.approve({
        sessionId: 's1',
        callId: 'call-2',
        confirmed: true,
        harness: spec,
      }),
    );

    const completed = (await store.read('s1')).find(
      (event) => event.type === 'turn.completed',
    );
    // Three requests: 35 in × $2 + 15 out × $10 = 220 micro-dollars.
    expect(completed).toMatchObject({
      usage: {promptTokens: 35, completionTokens: 15, totalTokens: 50},
      costMicroUsd: 220,
    });
  });

  it('waits for every card in a round before resuming', async () => {
    const driver = new ScriptedDriver(
      [
        [
          {type: 'step'},
          {
            type: 'approval.request',
            callId: 'call-1',
            tool: 'write_file',
            args: {path: 'a.md'},
          },
          {
            type: 'approval.request',
            callId: 'call-2',
            tool: 'write_file',
            args: {path: 'b.md'},
          },
          {type: 'done'},
        ],
      ],
      [
        [
          {type: 'step'},
          {
            type: 'tool.result',
            callId: 'call-1',
            tool: 'write_file',
            ok: true,
            result: 'wrote a.md',
          },
          {
            type: 'tool.result',
            callId: 'call-2',
            tool: 'write_file',
            ok: true,
            result: 'wrote b.md',
          },
          {type: 'message', text: 'Both done.'},
          {type: 'done'},
        ],
      ],
    );
    const {engine, store} = engineFor(driver);
    const spec = harness();
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Write both',
        harness: spec,
      }),
    );
    expect(await engine.pendingGates('s1')).toHaveLength(2);

    await collect(
      engine.approve({
        sessionId: 's1',
        callId: 'call-1',
        confirmed: true,
        harness: spec,
      }),
    );
    expect(driver.resumeCalls).toBe(0);
    expect(await engine.pendingGates('s1')).toHaveLength(1);

    await collect(
      engine.approve({
        sessionId: 's1',
        callId: 'call-2',
        confirmed: false,
        harness: spec,
      }),
    );
    expect(driver.resumeCalls).toBe(1);
    expect(driver.lastDecisions).toEqual([
      {callId: 'call-1', confirmed: true},
      {callId: 'call-2', confirmed: false},
    ]);
    const events = await store.read('s1');
    expect(events.map((event) => event.type)).toContain('turn.completed');
  });

  it('abandons the previous card when a new turn starts', async () => {
    const driver = new ScriptedDriver([
      [
        {type: 'step'},
        {type: 'message', text: 'I need to write.'},
        {
          type: 'approval.request',
          callId: 'call-1',
          tool: 'write_file',
          args: {path: 'a.md'},
        },
        {type: 'done'},
      ],
      [
        {type: 'step'},
        {type: 'message', text: 'Something else.'},
        {type: 'done'},
      ],
    ]);
    const {engine, store} = engineFor(driver);
    const spec = harness();
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Write a.md',
        harness: spec,
      }),
    );
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Never mind',
        harness: spec,
      }),
    );

    const events = await store.read('s1');
    const synthetic = events.filter(
      (event) => event.type === 'tool.result' && event.synthetic === true,
    );
    expect(synthetic).toHaveLength(1);
    expect(synthetic[0]).toMatchObject({
      callId: 'call-1',
      ok: false,
      synthetic: true,
    });
    expect(await engine.pendingGates('s1')).toEqual([]);
  });

  it('refuses an approval for a call that is not waiting', async () => {
    const driver = new ScriptedDriver([]);
    const {engine} = engineFor(driver);
    await expect(
      (async () => {
        for await (const _ of engine.approve({
          sessionId: 's1',
          callId: 'nope',
          confirmed: true,
          harness: harness(),
        })) {
          // drain
        }
      })(),
    ).rejects.toBeInstanceOf(GateNotFoundError);
  });

  it('stops a running turn and answers its dangling call', async () => {
    let announce!: () => void;
    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    const driver: TurnDriver = {
      async *run(input) {
        yield {type: 'step'};
        yield {
          type: 'tool.call',
          callId: 'call-1',
          tool: 'read_file',
          args: {path: 'a.md'},
        };
        announce();
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) {
            resolve();
            return;
          }
          input.signal.addEventListener('abort', () => resolve(), {once: true});
        });
      },
      async *resume() {
        // unused
      },
    };
    const {engine, store} = engineFor(driver);
    const updates: EngineUpdate[] = [];
    const running = (async () => {
      for await (const update of engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Read it',
        harness: harness(),
      })) {
        updates.push(update);
      }
    })();
    await started;
    expect(engine.abort('s1')).toBe(true);
    await running;

    const events = await store.read('s1');
    expect(events.map((event) => event.type)).toEqual([
      'session.created',
      'user.message',
      'turn.started',
      'tool.call',
      'tool.result',
      'turn.aborted',
    ]);
    expect(events.find((event) => event.type === 'tool.result')).toMatchObject({
      synthetic: true,
      ok: false,
    });
    expect(engine.isRunning('s1')).toBe(false);
  });

  it('fails a turn that exceeds its step budget', async () => {
    const driver = new ScriptedDriver([
      [
        {type: 'step'},
        {type: 'step'},
        {type: 'message', text: 'Too late.'},
        {type: 'done'},
      ],
    ]);
    const {engine, store} = engineFor(driver);
    const spec = resolveHarness({
      profile: {...profile, harness: {tools: {budgets: {maxSteps: 1}}}},
      app,
      version: 1,
    });
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Go',
        harness: spec,
      }),
    );
    const events = await store.read('s1');
    const failed = events.find((event) => event.type === 'turn.failed');
    expect(failed).toMatchObject({code: 'steps'});
    expect(events.map((event) => event.type)).not.toContain('turn.completed');
  });

  it('fails a turn that produced no visible reply', async () => {
    const driver = new ScriptedDriver([
      [
        {type: 'step'},
        {type: 'reasoning', text: 'thinking', partial: true},
        {type: 'done'},
      ],
    ]);
    const {engine, store} = engineFor(driver);
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Hello',
        harness: harness(),
      }),
    );
    const events = await store.read('s1');
    expect(events.find((event) => event.type === 'turn.failed')).toMatchObject({
      code: 'silent',
    });
  });

  /*
   * The failure a4f2-style: a local model answered with 122 tokens of reasoning
   * and no words, right after a `write_file` the person had approved. The work
   * was done; only the sentence was missing. The engine now asks once more with
   * that reasoning handed back, and stores what it says as an ordinary reply —
   * the window re-reads the log when the turn ends, so a streamed-only answer
   * would vanish on the reload that follows.
   */
  it('recovers the answer a silent turn thought but did not say', async () => {
    const driver = new ScriptedDriver([
      [
        {type: 'step'},
        {
          type: 'message',
          text: '',
          reasoning: 'They want the card centred; say I fixed the spacing.',
        },
        {type: 'done'},
      ],
    ]);
    driver.recoveries = [
      'I centred the card and gave the two columns more room.',
    ];
    const {engine, store} = engineFor(driver);

    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Make sure it is centered and has good spacing',
        harness: harness(),
      }),
    );

    const events = await store.read('s1');
    expect(events.map((event) => event.type)).not.toContain('turn.failed');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'assistant.message',
        text: 'I centred the card and gave the two columns more room.',
      }),
    );
    expect(
      events.find((event) => event.type === 'turn.completed'),
    ).toBeDefined();
    // The rescue is the same conversation continued, not a new question.
    expect(driver.lastRecover).toMatchObject({
      text: 'Make sure it is centered and has good spacing',
      reasoning: 'They want the card centred; say I fixed the spacing.',
    });
  });

  it('still fails a turn whose recovery is empty too', async () => {
    const driver = new ScriptedDriver([
      [
        {type: 'step'},
        {type: 'message', text: '', reasoning: 'still thinking'},
        {type: 'done'},
      ],
    ]);
    driver.recoveries = ['   '];
    const {engine, store} = engineFor(driver);

    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Hello',
        harness: harness(),
      }),
    );

    const events = await store.read('s1');
    expect(events.find((event) => event.type === 'turn.failed')).toMatchObject({
      code: 'silent',
    });
    expect(events.map((event) => event.type)).not.toContain(
      'assistant.message',
    );
  });

  it('fails a silent turn when the driver cannot recover', async () => {
    /*
     * A driver with no model behind it — a scripted one in a test, or a future
     * transport — says so by leaving `recover` out. The turn then ends the way
     * it always did rather than waiting on a request nobody can make.
     */
    const driver: TurnDriver = {
      async *run(): AsyncIterable<DriverEvent> {
        yield {type: 'step'};
        yield {type: 'message', text: '', reasoning: 'thinking'};
        yield {type: 'done'};
      },
      async *resume(): AsyncIterable<DriverEvent> {},
    };
    const {engine, store} = engineFor(driver);

    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Hello',
        harness: harness(),
      }),
    );

    const events = await store.read('s1');
    expect(events.find((event) => event.type === 'turn.failed')).toMatchObject({
      code: 'silent',
    });
  });

  /*
   * A resumed turn has no text of its own — the click on the card is the
   * message. The person's question comes from the turn's opening, so it is read
   * back from the log; without it the rescue asks the model to answer nothing.
   */
  it('recovers a silent resume with the question that opened the turn', async () => {
    const driver = new ScriptedDriver(
      [
        [
          {type: 'step'},
          {
            type: 'approval.request',
            callId: 'call-1',
            tool: 'write_file',
            args: {path: 'styles.css'},
          },
          {type: 'done'},
        ],
      ],
      [
        [
          {type: 'step'},
          {type: 'message', text: '', reasoning: 'The edit landed.'},
          {type: 'done'},
        ],
      ],
    );
    driver.recoveries = ['Done — styles.css is centred now.'];
    const {engine, store} = engineFor(driver);
    const spec = harness();
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Make sure it is centered and has good spacing',
        harness: spec,
      }),
    );

    await collect(
      engine.approve({
        sessionId: 's1',
        callId: 'call-1',
        confirmed: true,
        harness: spec,
      }),
    );

    expect(driver.lastRecover).toMatchObject({
      text: 'Make sure it is centered and has good spacing',
      reasoning: 'The edit landed.',
    });
    const events = await store.read('s1');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'assistant.message',
        text: 'Done — styles.css is centred now.',
      }),
    );
  });

  /*
   * A Stop during the rescue is a Stop, even when the model's words are already
   * on their way back. The rescued reply is one aggregated answer, so none of it
   * has been drawn yet; storing it would put an answer in the conversation and
   * mark the turn completed after the person said to stop.
   */
  it('stores no reply when the person stops during the rescue', async () => {
    let announced!: () => void;
    const started = new Promise<void>((resolve) => {
      announced = resolve;
    });
    let finish!: () => void;
    const answered = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let recoverSignal: AbortSignal | undefined;
    const driver: TurnDriver = {
      async *run() {
        yield {type: 'step'};
        yield {
          type: 'message',
          text: '',
          reasoning: 'The card is centred; say what changed.',
        };
        yield {type: 'done'};
      },
      async *resume() {
        // unused
      },
      async recover(input: DriverRecover) {
        recoverSignal = input.signal;
        announced();
        await answered;
        return 'Late answer.';
      },
    };
    const {engine, store} = engineFor(driver);
    const running = collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Centre the card',
        harness: harness(),
      }),
    );
    await started;
    expect(engine.abort('s1')).toBe(true);
    finish();
    await running;

    expect(recoverSignal?.aborted).toBe(true);
    const events = await store.read('s1');
    expect(events.map((event) => event.type)).toContain('turn.aborted');
    expect(events.map((event) => event.type)).not.toContain(
      'assistant.message',
    );
    expect(events.map((event) => event.type)).not.toContain('turn.completed');
  });

  /*
   * The turn's clock covers the rescue too: it is one more model request inside
   * the same invocation, and an endpoint that accepts it and then goes quiet
   * must not hold the one-turn lock past the budget the person set.
   */
  it("bounds the rescue with the turn's own time budget", async () => {
    let recovered = false;
    const driver: TurnDriver = {
      async *run() {
        yield {type: 'step'};
        yield {type: 'message', text: '', reasoning: 'Say what changed.'};
        yield {type: 'done'};
      },
      async *resume() {
        // unused
      },
      async recover(input: DriverRecover) {
        recovered = true;
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) {
            resolve();
            return;
          }
          // The fallback keeps a regression from hanging the suite: without the
          // budget the reply still lands, and the assertion below fails.
          const fallback = setTimeout(resolve, 500);
          input.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(fallback);
              resolve();
            },
            {once: true},
          );
        });
        return 'A late reply.';
      },
    };
    const {engine, store} = engineFor(driver);
    const spec = resolveHarness({
      profile: {...profile, harness: {tools: {budgets: {timeoutMs: 60}}}},
      app,
      version: 1,
    });

    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Hello',
        harness: spec,
      }),
    );

    expect(recovered).toBe(true);
    const events = await store.read('s1');
    expect(events.find((event) => event.type === 'turn.failed')).toMatchObject({
      code: 'timeout',
    });
    expect(events.map((event) => event.type)).not.toContain(
      'assistant.message',
    );
    expect(events.map((event) => event.type)).not.toContain('turn.completed');
  });

  it('answers a tool call the driver never answered', async () => {
    const driver = new ScriptedDriver([
      [
        {type: 'step'},
        {
          type: 'tool.call',
          callId: 'call-1',
          tool: 'read_file',
          args: {path: 'a.md'},
        },
        {type: 'message', text: 'I looked.'},
        {type: 'done'},
      ],
    ]);
    const {engine, store} = engineFor(driver);
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'Read it',
        harness: harness(),
      }),
    );
    const events = await store.read('s1');
    expect(events.find((event) => event.type === 'tool.result')).toMatchObject({
      callId: 'call-1',
      synthetic: true,
      ok: false,
    });
    expect(events.map((event) => event.type)).toContain('turn.completed');
  });

  it('refuses a concurrent turn while one is streaming', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let announce!: () => void;
    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    const driver: TurnDriver = {
      async *run() {
        yield {type: 'step'};
        announce();
        await gate;
        yield {type: 'message', text: 'Done.'};
      },
      async *resume() {
        // unused
      },
    };
    const {engine} = engineFor(driver);
    const running = (async () => {
      for await (const _ of engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'One',
        harness: harness(),
      })) {
        // drain
      }
    })();
    await started;
    await expect(
      (async () => {
        for await (const _ of engine.run({
          sessionId: 's1',
          profileId: 'writer',
          text: 'Two',
          harness: harness(),
        })) {
          // drain
        }
      })(),
    ).rejects.toBeInstanceOf(TurnBusyError);
    release();
    await running;
  });

  it('keeps events of two conversations independent', async () => {
    const driver = new ScriptedDriver([
      [{type: 'step'}, {type: 'message', text: 'One'}, {type: 'done'}],
      [{type: 'step'}, {type: 'message', text: 'Two'}, {type: 'done'}],
    ]);
    const {engine, store} = engineFor(driver);
    await collect(
      engine.run({
        sessionId: 's1',
        profileId: 'writer',
        text: 'First',
        harness: harness(),
      }),
    );
    await collect(
      engine.run({
        sessionId: 's2',
        profileId: 'writer',
        text: 'Second',
        harness: harness(),
      }),
    );
    const first = await store.read('s1');
    const second = await store.read('s2');
    expect(first.every((event) => event.sessionId === 's1')).toBe(true);
    expect(second.every((event) => event.sessionId === 's2')).toBe(true);
  });
});
