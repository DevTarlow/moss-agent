import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import type {DriverEvent} from '../driver.js';
import {CheckpointStore} from '../tools/checkpoints.js';
import {
  createOpenAiDriver,
  parseToolArguments,
  type OpenAiDriverOptions,
} from './openai-driver.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.moss-driver-'));
});

afterEach(async () => {
  await rm(root, {recursive: true, force: true});
});

/** A server that answers each request with the next scripted body. */
function fakeServer(bodies: string[]) {
  let index = 0;
  const sent: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const body = bodies[Math.min(index, bodies.length - 1)] ?? '[]';
    index += 1;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of JSON.parse(body) as string[]) {
          controller.enqueue(encoder.encode(`data: ${event}\n\n`));
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(stream, {status: 200});
  }) as unknown as typeof fetch;
  return {fetchImpl, sent};
}

const say = (text: string): string =>
  JSON.stringify({choices: [{delta: {content: text}, finish_reason: null}]});

const call = (
  name: string,
  args: Record<string, unknown>,
  id = 'call_1',
): string =>
  JSON.stringify({
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id,
              function: {name, arguments: JSON.stringify(args)},
            },
          ],
        },
        finish_reason: null,
      },
    ],
  });

async function drive(options: OpenAiDriverOptions): Promise<DriverEvent[]> {
  const driver = createOpenAiDriver(options);
  const events: DriverEvent[] = [];
  for await (const event of driver.run({
    sessionId: 's',
    turnId: 't',
    text: 'go',
    history: [],
    signal: new AbortController().signal,
  })) {
    events.push(event);
  }
  return events;
}

describe('a turn with tools', () => {
  it('runs an ungated call and asks the model again with the result', async () => {
    await writeFile(join(root, 'notes.txt'), 'the body');
    const server = fakeServer([
      JSON.stringify([call('read_file', {path: 'notes.txt'})]),
      JSON.stringify([say('It says: the body')]),
    ]);

    const events = await drive({
      config: async () => ({url: 'http://x/v1'}),
      workspaceRoot: async () => root,
      fetchImpl: server.fetchImpl,
    });

    const calls = events.filter((event) => event.type === 'tool.call');
    const results = events.filter((event) => event.type === 'tool.result');
    expect(calls).toHaveLength(1);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ok: true, result: 'the body'});
    expect(events.some((event) => event.type === 'message')).toBe(true);
    // The second request carries the result, which is what lets the model answer.
    expect(JSON.stringify(server.sent[1])).toContain('the body');
  });

  it('parks on a gated call instead of running it', async () => {
    await writeFile(join(root, 'notes.txt'), 'old body');
    const server = fakeServer([
      JSON.stringify([call('write_file', {path: 'notes.txt', content: 'new'})]),
    ]);

    const events = await drive({
      config: async () => ({url: 'http://x/v1'}),
      workspaceRoot: async () => root,
      fetchImpl: server.fetchImpl,
    });

    expect(events.some((event) => event.type === 'approval.request')).toBe(
      true,
    );
    expect(events.some((event) => event.type === 'tool.result')).toBe(false);
    expect(events.at(-1)?.type).toBe('approval.request');
    // Nothing was written: the card is a question, not a formality.
    await expect(readFile(join(root, 'notes.txt'), 'utf8')).resolves.toBe(
      'old body',
    );
  });

  it('refuses a path outside the Space without writing anything', async () => {
    const server = fakeServer([
      JSON.stringify([
        call('write_file', {path: '../escape.txt', content: 'x'}),
      ]),
      JSON.stringify([say('I could not do that.')]),
    ]);

    const events = await drive({
      config: async () => ({url: 'http://x/v1'}),
      workspaceRoot: async () => root,
      fetchImpl: server.fetchImpl,
    });

    const result = events.find((event) => event.type === 'tool.result');
    expect(result).toMatchObject({ok: false});
    expect(String((result as {result: unknown}).result)).toContain(
      'outside the folder',
    );
  });

  it('offers no file tools when there is no Space', async () => {
    const server = fakeServer([JSON.stringify([say('Hello.')])]);
    await drive({
      config: async () => ({url: 'http://x/v1'}),
      workspaceRoot: async () => undefined,
      fetchImpl: server.fetchImpl,
    });

    const body = JSON.stringify(server.sent[0]);
    expect(body).toContain('current_time');
    expect(body).not.toContain('write_file');
  });

  it('reports a model server that is not there as a failed turn', async () => {
    const events = await drive({
      config: async () => ({problem: 'Nothing answered at that address.'}),
      workspaceRoot: async () => root,
    });

    expect(events).toEqual([
      {
        type: 'error',
        message: 'Nothing answered at that address.',
        code: 'model',
      },
    ]);
  });

  it('does not loop forever on a model that keeps asking for tools', async () => {
    await writeFile(join(root, 'a.txt'), 'a');
    const forever = JSON.stringify([call('read_file', {path: 'a.txt'})]);
    const server = fakeServer([forever]);

    const events = await drive({
      config: async () => ({url: 'http://x/v1'}),
      workspaceRoot: async () => root,
      fetchImpl: server.fetchImpl,
    });

    expect(events.at(-1)).toMatchObject({type: 'error', code: 'steps'});
  });
});

describe('the window a turn is given', () => {
  it('reaches the read tool, so a big file is cut to the window', async () => {
    /*
     * The link this proves: `config` reports the window, the driver puts it on the
     * tool context, and the read bounds itself by it. Without the middle step a turn
     * on an 8K server would ask for a megabyte and be refused by the server, and
     * nothing between here and there would have noticed.
     */
    await writeFile(join(root, 'big.txt'), 'x'.repeat(40_000));
    const server = fakeServer([
      JSON.stringify([call('read_file', {path: 'big.txt'})]),
      JSON.stringify([say('It was cut short.')]),
    ]);

    const events = await drive({
      config: async () => ({url: 'http://x/v1', contextTokens: 8192}),
      workspaceRoot: async () => root,
      fetchImpl: server.fetchImpl,
    });

    const result = events.find((event) => event.type === 'tool.result');
    expect(String(result && 'result' in result ? result.result : '')).toContain(
      'truncated: 8192 of 40000 bytes',
    );
    // And the model is told, in the request that follows.
    expect(JSON.stringify(server.sent[1])).toContain('truncated');
  });
});

describe('Phase 18 hardening', () => {
  it('repairs trailing-comma tool JSON and reports truly invalid JSON cleanly', () => {
    expect(parseToolArguments('{"path": "a.txt",}')).toEqual({
      ok: true,
      args: {path: 'a.txt'},
    });
    const broken = parseToolArguments('{path: bad');
    expect(broken.ok).toBe(false);
  });

  it('omits mutating tools and refuses them in Plan mode', async () => {
    const server = fakeServer([
      JSON.stringify([call('write_file', {path: 'a.txt', content: 'hi'})]),
      JSON.stringify([say('Here is the plan.')]),
    ]);
    const driver = createOpenAiDriver({
      config: async () => ({url: 'http://x/v1'}),
      workspaceRoot: async () => root,
      fetchImpl: server.fetchImpl,
    });
    const events: DriverEvent[] = [];
    for await (const event of driver.run({
      sessionId: randomUUID(),
      turnId: 't1',
      text: 'plan a change',
      mode: 'plan',
      history: [],
      signal: new AbortController().signal,
    })) {
      events.push(event);
    }
    expect(JSON.stringify(server.sent[0])).not.toContain('"write_file"');
    const result = events.find((event) => event.type === 'tool.result');
    expect(result).toMatchObject({ok: false});
    expect(String(result && 'result' in result ? result.result : '')).toContain(
      'disabled in Plan mode',
    );
  });

  it('captures a checkpoint when creating a new file and injects steering between rounds', async () => {
    const ckptDir = await mkdtemp(join(root, '.ckpts-'));
    const checkpoints = new CheckpointStore(ckptDir);
    const server = fakeServer([
      JSON.stringify([call('write_file', {path: 'new.txt', content: 'hello'})]),
      JSON.stringify([say('Steered and done.')]),
    ]);
    const driver = createOpenAiDriver({
      config: async () => ({url: 'http://x/v1'}),
      workspaceRoot: async () => root,
      checkpoints,
      fetchImpl: server.fetchImpl,
    });
    let steerCalls = 0;
    const events: DriverEvent[] = [];
    const sessionId = randomUUID();
    for await (const event of driver.run({
      sessionId,
      turnId: 't1',
      text: 'create new.txt',
      history: [],
      drainSteer: () => {
        steerCalls += 1;
        return steerCalls === 2 ? ['also keep it short'] : [];
      },
      signal: new AbortController().signal,
    })) {
      events.push(event);
    }

    const ckpt = events.find((event) => event.type === 'checkpoint.created');
    expect(ckpt).toBeDefined();
    expect(events.some((event) => event.type === 'user.steer')).toBe(true);
    expect(JSON.stringify(server.sent[1])).toContain('also keep it short');
  });
});

describe('the nudge a continued turn carries', () => {
  /** One run whose events are collected, with the nudge when a test gives one. */
  async function runWith(
    options: OpenAiDriverOptions,
    nudge?: string,
  ): Promise<DriverEvent[]> {
    const driver = createOpenAiDriver(options);
    const events: DriverEvent[] = [];
    for await (const event of driver.run({
      sessionId: 's',
      turnId: 't',
      text: '',
      history: [],
      ...(nudge === undefined ? {} : {nudge}),
      signal: new AbortController().signal,
    })) {
      events.push(event);
    }
    return events;
  }

  it('sends it as the last thing the model reads', async () => {
    const server = fakeServer([JSON.stringify([say('Here it is.')])]);
    await runWith(
      {
        config: async () => ({url: 'http://x/v1'}),
        workspaceRoot: async () => root,
        fetchImpl: server.fetchImpl,
      },
      'You announced that and then stopped without calling a tool.',
    );

    const messages = server.sent[0]?.messages as Array<{
      role: string;
      content: string;
    }>;
    const last = messages.at(-1);
    expect(last?.role).toBe('user');
    expect(last?.content).toContain('You announced that');
  });

  it('sends nothing extra when there is no promise to continue', async () => {
    const server = fakeServer([JSON.stringify([say('Here it is.')])]);
    await runWith({
      config: async () => ({url: 'http://x/v1'}),
      workspaceRoot: async () => root,
      fetchImpl: server.fetchImpl,
    });

    const messages = server.sent[0]?.messages as Array<{role: string}>;
    expect(messages.some((message) => message.role === 'user')).toBe(false);
  });
});
