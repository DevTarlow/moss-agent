import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {BaseLlm} from '@google/adk';
import type {LlmRequest, LlmResponse} from '@google/adk';
import {afterEach, describe, expect, it} from 'vitest';

import {MemoryStore} from '../memory/memory-store.js';
import {OpenAiCompatLlm} from '../models/openai-compat-llm.js';
import {resolveHarness} from '../harness/resolve.js';
import type {PermissionMode} from '@marimo/protocol';
import type {
  HarnessAppDefaults,
  HarnessProfile,
  HarnessSpec,
} from '../harness/spec.js';
import {systemInstructionToText} from '../models/openai-mapping.js';
import {
  AdkDriver,
  decorateWithScreenshot,
  type HelperTarget,
} from './adk-driver.js';
import type {DriverEvent} from './driver.js';
import type {TurnHooks} from './hooks.js';
import type {SessionEvent} from './events.js';

const app: HarnessAppDefaults = {
  model: {provider: 'deepseek', model: 'deepseek-chat'},
  allowPrivateNetworkFetch: false,
  learning: {mode: 'propose', retainTraces: false},
};

const profile: HarnessProfile = {
  id: 'writer',
  name: 'Writer',
  role: 'Write for the person.',
  enabledTools: [
    'current_time',
    'read_file',
    'list_dir',
    'write_file',
    'run_shell',
  ],
  enabledSkills: [],
};

class ScriptedLlm extends BaseLlm {
  readonly requests: LlmRequest[] = [];
  /** What each request carried, so cancellation can be pinned to the wire. */
  readonly signals: Array<AbortSignal | undefined> = [];
  private readonly scripts: Array<LlmResponse[]>;

  constructor(scripts: LlmResponse[][]) {
    super({model: 'scripted'});
    this.scripts = scripts;
  }

  async *generateContentAsync(
    request: LlmRequest,
    _stream?: boolean,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse> {
    this.requests.push(request);
    this.signals.push(abortSignal);
    for (const response of this.scripts.shift() ?? []) {
      yield response;
    }
  }

  async connect(): Promise<never> {
    throw new Error('The scripted model has no live connection.');
  }
}

function text(value: string): LlmResponse {
  return {
    content: {role: 'model', parts: [{text: value}]},
    turnComplete: true,
  };
}

function call(
  name: string,
  args: Record<string, unknown>,
  id = 'call_1',
): LlmResponse {
  return {
    content: {
      role: 'model',
      parts: [{functionCall: {id, name, args}}],
    },
    turnComplete: true,
  };
}

async function collect(
  stream: AsyncIterable<DriverEvent>,
): Promise<DriverEvent[]> {
  const events: DriverEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

const roots: string[] = [];

async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(process.cwd(), '.marimo-adk-driver-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((dir) =>
        rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 20}),
      ),
  );
});

function harness(
  workspaceRoot?: string,
  grants?: string[],
  permission?: PermissionMode,
): HarnessSpec {
  return resolveHarness({
    profile:
      grants === undefined ? profile : {...profile, enabledTools: grants},
    app,
    version: 1,
    ...(workspaceRoot === undefined ? {} : {workspaceRoot}),
    ...(permission === undefined ? {} : {conversation: {permission}}),
  });
}

function userMessage(turnId: string, text: string): SessionEvent {
  return {
    id: `u-${turnId}`,
    sessionId: 's1',
    at: '2026-01-01T00:00:00.000Z',
    turnId,
    type: 'user.message',
    text,
  };
}

function toolCall(
  turnId: string,
  callId: string,
  tool: string,
  args: Record<string, unknown>,
): SessionEvent {
  return {
    id: `c-${callId}`,
    sessionId: 's1',
    at: '2026-01-01T00:00:00.000Z',
    turnId,
    type: 'tool.call',
    callId,
    tool,
    args,
    author: 'Writer',
  };
}

function toolResult(
  turnId: string,
  callId: string,
  tool: string,
  result: unknown,
): SessionEvent {
  return {
    id: `r-${callId}`,
    sessionId: 's1',
    at: '2026-01-01T00:00:00.000Z',
    turnId,
    type: 'tool.result',
    callId,
    tool,
    ok: true,
    result,
  };
}

function gate(
  turnId: string,
  callId: string,
  confirmationId: string,
  tool: string,
  args: Record<string, unknown>,
): SessionEvent {
  return {
    id: `g-${callId}`,
    sessionId: 's1',
    at: '2026-01-01T00:00:00.000Z',
    turnId,
    type: 'approval.requested',
    callId,
    confirmationId,
    tool,
    args,
    author: 'Writer',
  };
}

function decision(
  turnId: string,
  callId: string,
  confirmationId: string,
): SessionEvent {
  return {
    id: `d-${callId}`,
    sessionId: 's1',
    at: '2026-01-01T00:00:00.000Z',
    turnId,
    type: 'approval.decided',
    callId,
    confirmationId,
    confirmed: true,
  };
}

function history(...events: SessionEvent[]): SessionEvent[] {
  return events;
}

describe('AdkDriver', () => {
  it('streams a text reply and records one step', async () => {
    const model = new ScriptedLlm([[text('Hello.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const updates = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Hi',
        harness: harness(),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    expect(updates.map((update) => update.type)).toEqual(['step', 'message']);
    expect(updates.find((update) => update.type === 'message')).toMatchObject({
      text: 'Hello.',
    });
    expect(model.requests).toHaveLength(1);
  });

  it('adds the live screenshot after its tool result', async () => {
    const workspace = await workDir();
    const computerRoot = join(workspace, 'computer');
    await mkdir(join(computerRoot, 's1', 't0'), {recursive: true});
    await writeFile(
      join(computerRoot, 's1', 't0', 'screen-1.png'),
      Buffer.from([137, 80, 78, 71]),
    );
    const request = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'look_at_screen',
                id: 'call-1',
                response: {
                  result: {
                    ok: true,
                    result: {
                      image: 'screen-1.png',
                      turn: 't0',
                      width: 1_280,
                      height: 720,
                    },
                  },
                },
              },
            },
          ],
        },
      ],
    } as unknown as LlmRequest;

    const decorated = await decorateWithScreenshot(request, {
      root: computerRoot,
      sessionId: 's1',
    });
    const parts = (decorated.contents ?? []).flatMap(
      (content) => content.parts ?? [],
    );
    expect(parts.some((part) => part.inlineData !== undefined)).toBe(true);

    // A request that already carries the picture is not decorated twice.
    expect(
      await decorateWithScreenshot(decorated, {
        root: computerRoot,
        sessionId: 's1',
      }),
    ).toBe(decorated);
  });

  it('replays the newest screenshot as the picture after its result', async () => {
    const workspace = await workDir();
    const computerRoot = join(workspace, 'computer');
    await mkdir(join(computerRoot, 's1', 't0'), {recursive: true});
    await writeFile(
      join(computerRoot, 's1', 't0', 'screen-1.png'),
      Buffer.from([137, 80, 78, 71]),
    );

    const model = new ScriptedLlm([[text('I can see it.')]]);
    const driver = new AdkDriver({
      resolveModel: () => model,
      computerRoot,
    });
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'What is on the screen?',
        harness: harness(),
        history: history(
          userMessage('t0', 'Look at the screen.'),
          toolCall('t0', 'call-1', 'look_at_screen', {}),
          toolResult('t0', 'call-1', 'look_at_screen', {
            image: 'screen-1.png',
            turn: 't0',
            width: 1_280,
            height: 720,
          }),
        ),
        signal: new AbortController().signal,
      }),
    );

    const parts = (model.requests[0]?.contents ?? []).flatMap(
      (content) => content.parts ?? [],
    );
    const image = parts.find((part) => part.inlineData !== undefined);
    expect(image?.inlineData?.mimeType).toBe('image/png');
    expect(image?.inlineData?.data).toBe(
      Buffer.from([137, 80, 78, 71]).toString('base64'),
    );
  });

  /*
   * The failure this guards is the one a 2B model actually made: it had
   * `write_file` granted, called `read_file`, and then told the person it had no
   * tool to edit a file. The tool JSON was in the request and the prose was not,
   * so the list now comes from the same definitions the agent is given.
   */
  it('lists the tools it offers in the instruction, and only those', async () => {
    const dir = await workDir();
    const model = new ScriptedLlm([[text('Hello.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Remove the line.',
        harness: harness(dir),
        history: [],
        signal: new AbortController().signal,
      }),
    );

    const system = systemInstructionToText(
      model.requests[0]?.config?.systemInstruction,
    );
    expect(system).toContain('# Tools you have');
    expect(system).toContain('- read_file — Read a UTF-8 text file');
    expect(system).toContain('- write_file — Create, edit or replace');
    expect(system).toContain(
      'To change what is inside a file, call `write_file`: read it first',
    );
    expect(system).not.toContain('- web_search');
    expect(system).not.toContain('- load_skill');
    expect(system).not.toContain('- ask_agent');

    /*
     * A clean turn carries no reminder. The old note listed every tool on every
     * turn, and a 2B model answered a thank-you by reading that list back to
     * the person — the note is only for the denial it was written for.
     */
    const sent = (model.requests[0]?.contents ?? [])
      .flatMap((content) => content.parts ?? [])
      .map((part) => part.text ?? '')
      .join('\n');
    expect(sent).not.toContain('[App correction:');
    expect(sent).not.toContain('do not list or describe your tools');
  });

  /*
   * The whole path a refused hosted key takes: the transport turns the 401 into
   * an error response, ADK passes it through, and the driver hands the engine a
   * code the window can act on. A thrown error would become ADK's UNKNOWN_ERROR
   * before it got here.
   */
  it('reports a refused hosted key with the code the window acts on', async () => {
    const dir = await workDir();
    const model = new OpenAiCompatLlm({
      model: 'gpt-5-mini',
      baseUrl: 'https://api.openai.com/v1',
      provider: 'openai',
      fetchImpl: (async () =>
        new Response('unauthorized', {
          status: 401,
        })) as unknown as typeof fetch,
    });
    const driver = new AdkDriver({resolveModel: () => model});
    const events = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Hello',
        harness: harness(dir),
        history: [],
        signal: new AbortController().signal,
      }),
    );

    expect(events).toContainEqual({
      type: 'error',
      code: 'model-auth',
      message: expect.stringContaining('OpenAI refused the API key (401)'),
    });
  });

  /*
   * The same path for an account with no credit: the transport answers a 429
   * that names the quota as `model-billing`, ADK passes the code through, and
   * the banner turns it into Model settings rather than a key field.
   */
  it('reports an empty account with the code the window acts on', async () => {
    const dir = await workDir();
    const model = new OpenAiCompatLlm({
      model: 'gpt-5-mini',
      baseUrl: 'https://api.openai.com/v1',
      provider: 'openai',
      fetchImpl: (async () =>
        new Response('{"error":{"code":"insufficient_quota"}}', {
          status: 429,
        })) as unknown as typeof fetch,
    });
    const driver = new AdkDriver({resolveModel: () => model});
    const events = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Hello',
        harness: harness(dir),
        history: [],
        signal: new AbortController().signal,
      }),
    );

    expect(events).toContainEqual({
      type: 'error',
      code: 'model-billing',
      message: expect.stringContaining(
        'OpenAI says the account is out of credit',
      ),
    });
  });

  /*
   * A composed prompt nobody sends would pass the unit test and still leave the
   * model guessing the year, so this goes through the adapter's system message.
   * The year is read from the clock rather than fixed in the test: a block that
   * was frozen at startup would carry the year the suite was written.
   */
  it('carries the current date in the system instruction it sends', async () => {
    const dir = await workDir();
    const model = new ScriptedLlm([[text('Hello.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'What day is it?',
        harness: harness(dir),
        history: [],
        signal: new AbortController().signal,
      }),
    );

    const system = systemInstructionToText(
      model.requests[0]?.config?.systemInstruction,
    );
    /*
     * This harness answers from a hosted provider, which gets the date alone:
     * the provider caches the prompt as a prefix, and a clock in the system
     * prompt would invalidate the conversation on every request.
     */
    expect(system).toContain('# The current date');
    expect(system).toMatch(/It is \w+day, \w+ \d{1,2}, \d{4} in /);
    expect(system).toMatch(/Treat \d{4} as the current year/);
    // The date-only form points at the tool for the exact time.
    expect(system.trimEnd().endsWith('`current_time`.')).toBe(true);
  });

  /*
   * The failure this guards is the one the reminder itself caused in the other
   * direction: it was sent on every turn with every tool name in it, and the
   * model read it aloud. It is still useful beside the question after a denial,
   * so it stays there — naming only the tool the denial was about.
   */
  it('corrects a past file denial beside the question, without listing the tools', async () => {
    const dir = await workDir();
    const model = new ScriptedLlm([[text('Done.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const denial: SessionEvent = {
      id: 'a-t0',
      sessionId: 's1',
      at: '2026-01-01T00:00:00.000Z',
      turnId: 't0',
      type: 'assistant.message',
      author: 'Writer',
      agentId: 'writer',
      text: "I don't have a tool to edit files directly.",
    };
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Just edit the current file.',
        harness: harness(dir),
        history: [denial],
        signal: new AbortController().signal,
      }),
    );

    const sent = (model.requests[0]?.contents ?? [])
      .flatMap((content) => content.parts ?? [])
      .map((part) => part.text ?? '')
      .join('\n');
    expect(sent).toContain('[App correction: the earlier answer was wrong.');
    expect(sent).toContain('`write_file` is available in this turn');
    expect(sent).toContain('do not list or describe your tools');
    // The note names the one tool the denial was about, not the whole list.
    expect(sent).not.toContain('list_dir');
    expect(sent).not.toContain('run_shell');
  });

  it('does not remind the model of tools the turn does not have', async () => {
    const dir = await workDir();
    const model = new ScriptedLlm([[text('Hello.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Hello.',
        harness: harness(dir, []),
        history: [],
        signal: new AbortController().signal,
      }),
    );

    const sent = (model.requests[0]?.contents ?? [])
      .flatMap((content) => content.parts ?? [])
      .map((part) => part.text ?? '')
      .join('\n');
    expect(sent).not.toContain('[App correction:');
  });

  /*
   * The session that prompted this had already heard the model say it could only
   * read files, twice. A fresh instruction does not break that pattern; the
   * replayed denial has to be replaced, or it is the sentence the model copies.
   * The stored log keeps the model's words, and only the prompt is corrected.
   */
  it('corrects a replayed denial when the turn does offer write_file', async () => {
    const dir = await workDir();
    const model = new ScriptedLlm([[text('Done.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const denial: SessionEvent = {
      id: 'a-t0',
      sessionId: 's1',
      at: '2026-01-01T00:00:00.000Z',
      turnId: 't0',
      type: 'assistant.message',
      author: 'Writer',
      agentId: 'writer',
      text:
        "I don't have a tool to edit files directly. I can only read files " +
        'using `read_file`.',
    };
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Just edit the current file.',
        harness: harness(dir),
        history: [denial],
        signal: new AbortController().signal,
      }),
    );

    const sent = (model.requests[0]?.contents ?? [])
      .flatMap((content) => content.parts ?? [])
      .map((part) => part.text ?? '')
      .join('\n');
    expect(sent).toContain('[App correction: the earlier answer was wrong.');
    expect(sent).toContain('`write_file` is available in this conversation');
    // The false sentence is not replayed, so there is nothing to copy.
    expect(sent).not.toContain('I can only read files');
    /*
     * And the correction is the person's note, not the model's own words: a
     * small model copies the last assistant message, which is how the denial
     * survived the first attempt at this.
     */
    const corrected = (model.requests[0]?.contents ?? []).find((content) =>
      (content.parts ?? []).some((part) =>
        (part.text ?? '').includes('[App correction:'),
      ),
    );
    expect(corrected?.role).toBe('user');
  });

  it('leaves a denial alone when the profile cannot write files', async () => {
    const dir = await workDir();
    const model = new ScriptedLlm([[text('Understood.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const denial: SessionEvent = {
      id: 'a-t0',
      sessionId: 's1',
      at: '2026-01-01T00:00:00.000Z',
      turnId: 't0',
      type: 'assistant.message',
      author: 'Writer',
      agentId: 'writer',
      text: "I don't have a tool to edit files directly.",
    };
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Just edit the current file.',
        harness: harness(dir, ['read_file']),
        history: [denial],
        signal: new AbortController().signal,
      }),
    );

    const sent = (model.requests[0]?.contents ?? [])
      .flatMap((content) => content.parts ?? [])
      .map((part) => part.text ?? '')
      .join('\n');
    expect(sent).not.toContain(
      '[App correction: the earlier answer was wrong.',
    );
  });

  it('bounds a long connector description in the prompt', async () => {
    const dir = await workDir();
    const model = new ScriptedLlm([[text('Hello.')]]);
    const driver = new AdkDriver({
      resolveModel: () => model,
      mcpTools: () => [
        {
          name: 'mcp_notes_search',
          description: `Search ${'the notes '.repeat(40)}`,
          parameters: {} as never,
          gate: 'never',
          execute: async () => ({ok: true, result: 'a note'}),
        },
      ],
    });
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Search the notes.',
        harness: harness(dir),
        history: [],
        signal: new AbortController().signal,
      }),
    );

    const system = systemInstructionToText(
      model.requests[0]?.config?.systemInstruction,
    );
    const line = system
      .split('\n')
      .find((entry) => entry.startsWith('- mcp_notes_search'));
    expect(line).toBeDefined();
    expect(line).toContain('...');
    expect(line?.length).toBeLessThanOrEqual(141);
  });

  /*
   * A connector's tools are part of the same offer, not a second menu. The
   * caller that owns the connection supplies them, and the driver's only job is
   * to put them beside the built-ins and answer a call to one.
   */
  it('offers a connector tool beside the built-ins and runs it', async () => {
    const model = new ScriptedLlm([
      [call('mcp_notes_search', {q: 'x'})],
      [text('Found it.')],
    ]);
    const calls: unknown[] = [];
    const driver = new AdkDriver({
      resolveModel: () => model,
      mcpTools: () => [
        {
          name: 'mcp_notes_search',
          description: 'Search the notes connector.',
          parameters: {} as never,
          gate: 'never',
          execute: async (args) => {
            calls.push(args);
            return {ok: true, result: 'a note'};
          },
        },
      ],
    });
    const updates = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Search the notes.',
        harness: harness(),
        history: [],
        signal: new AbortController().signal,
      }),
    );

    expect(model.requests[0]?.toolsDict).toHaveProperty('mcp_notes_search');
    expect(
      systemInstructionToText(model.requests[0]?.config?.systemInstruction),
    ).toContain('- mcp_notes_search — Search the notes connector.');
    expect(calls).toEqual([{q: 'x'}]);
    expect(
      updates.find((update) => update.type === 'tool.result'),
    ).toMatchObject({ok: true});
  });

  it('runs a non-gated tool and feeds its result back to the model', async () => {
    const model = new ScriptedLlm([
      [call('current_time', {})],
      [text('It is now.')],
    ]);
    const driver = new AdkDriver({resolveModel: () => model});
    const updates = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'What time is it?',
        harness: harness(),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    const types = updates.map((update) => update.type);
    expect(types).toContain('tool.call');
    expect(types).toContain('tool.result');
    expect(types).toContain('message');
    const result = updates.find((update) => update.type === 'tool.result');
    expect(result).toMatchObject({ok: true});
    expect(model.requests).toHaveLength(2);
  });

  it('offers a memory tool only when the turn has a memory store', async () => {
    const dir = await workDir();
    const memory = new MemoryStore({
      workspaceRoot: dir,
      personMemoryRoot: join(dir, 'person'),
      profileId: 'writer',
    });
    await memory.update({
      content: '- prefers tabs',
      section: 'Preferences and tone',
    });

    const model = new ScriptedLlm([
      [call('read_memory', {})],
      [text('I remember.')],
    ]);
    const driver = new AdkDriver({
      resolveModel: () => model,
      toolContext: () => ({
        workspaceRoot: dir,
        signal: new AbortController().signal,
        memory,
      }),
    });
    const updates = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'What do you remember?',
        harness: harness(dir, ['current_time', 'read_memory']),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    const result = updates.find((update) => update.type === 'tool.result');
    expect(result).toMatchObject({ok: true, tool: 'read_memory'});
    expect(
      result !== undefined && result.type === 'tool.result'
        ? String(result.result)
        : '',
    ).toContain('prefers tabs');
  });

  it('caps an over-long history and says it was omitted', async () => {
    const model = new ScriptedLlm([[text('Recent answer.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const history: SessionEvent[] = [];
    for (let index = 0; index < 700; index += 1) {
      history.push({
        id: `u-${index}`,
        sessionId: 's1',
        at: '2026-01-01T00:00:00.000Z',
        turnId: `t-${index}`,
        type: 'user.message',
        text: `question ${index}`,
      });
      history.push({
        id: `a-${index}`,
        sessionId: 's1',
        at: '2026-01-01T00:00:00.000Z',
        turnId: `t-${index}`,
        type: 'assistant.message',
        author: 'Writer',
        text: `answer ${index}`,
      });
    }
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't-now',
        profileId: 'writer',
        text: 'Now.',
        harness: harness(),
        history,
        signal: new AbortController().signal,
      }),
    );
    const contents = model.requests[0]?.contents ?? [];
    expect(contents.length).toBeLessThan(650);
    const first = contents[0]?.parts?.[0]?.text ?? '';
    expect(first).toContain('omitted from the prompt');
  });

  it('refuses a path that leaves the Space without asking the user', async () => {
    const dir = await workDir();
    const model = new ScriptedLlm([
      [call('read_file', {path: '../outside.txt'})],
      [text('I could not read it.')],
    ]);
    const driver = new AdkDriver({resolveModel: () => model});
    const updates = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Read outside',
        harness: harness(dir),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    const result = updates.find((update) => update.type === 'tool.result');
    expect(result).toMatchObject({ok: false});
    expect(
      result !== undefined && result.type === 'tool.result'
        ? String(result.result)
        : '',
    ).toContain('outside the workspace');
  });

  it('lets a plugin deny a tool before it runs', async () => {
    const dir = await workDir();
    const model = new ScriptedLlm([
      [call('read_file', {path: 'a.md'})],
      [text('I did not read it.')],
    ]);
    const hooks: TurnHooks = {
      userPrompt: async () => ({decision: 'allow'}),
      beforeToolUse: async () => ({decision: 'deny', reason: 'not now'}),
      afterToolUse: async () => undefined,
    };
    const driver = new AdkDriver({resolveModel: () => model, hooks});
    const updates = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Read it',
        harness: harness(dir),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    const result = updates.find((update) => update.type === 'tool.result');
    expect(result).toMatchObject({ok: false});
    expect(
      result !== undefined && result.type === 'tool.result'
        ? String(result.result)
        : '',
    ).toContain('A plugin stopped');
  });

  it('does not gate creating a file, and gates replacing one', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'existing.md'), 'old', 'utf8');

    const create = new ScriptedLlm([
      [call('write_file', {path: 'new.md', content: 'new'})],
      [text('Created.')],
    ]);
    const createDriver = new AdkDriver({resolveModel: () => create});
    const created = await collect(
      createDriver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Create it',
        harness: harness(dir),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    expect(created.map((update) => update.type)).not.toContain(
      'approval.request',
    );
    expect(
      created.find((update) => update.type === 'tool.result'),
    ).toMatchObject({
      ok: true,
    });

    const replace = new ScriptedLlm([
      [call('write_file', {path: 'existing.md', content: 'new'})],
    ]);
    const replaceDriver = new AdkDriver({resolveModel: () => replace});
    const gated = await collect(
      replaceDriver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Replace it',
        harness: harness(dir),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    const approval = gated.find((update) => update.type === 'approval.request');
    expect(approval).toMatchObject({
      tool: 'write_file',
      args: {path: 'existing.md'},
    });
    expect(gated.map((update) => update.type)).toContain('tool.call');
    expect(gated.map((update) => update.type)).not.toContain('tool.result');
  });

  it('gates a move onto a file that is already there, and not a fresh name', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'draft.md'), 'draft', 'utf8');
    await writeFile(join(dir, 'taken.md'), 'taken', 'utf8');

    const fresh = new ScriptedLlm([
      [call('move_file', {path: 'draft.md', to: 'archive/draft.md'})],
      [text('Moved.')],
    ]);
    const freshDriver = new AdkDriver({resolveModel: () => fresh});
    const moved = await collect(
      freshDriver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Move it into archive',
        harness: harness(dir, ['move_file']),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    expect(moved.map((update) => update.type)).not.toContain(
      'approval.request',
    );
    expect(moved.find((update) => update.type === 'tool.result')).toMatchObject(
      {ok: true},
    );

    const replace = new ScriptedLlm([
      [call('move_file', {path: 'draft.md', to: 'taken.md'})],
    ]);
    const replaceDriver = new AdkDriver({resolveModel: () => replace});
    const gated = await collect(
      replaceDriver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Move it onto taken.md',
        harness: harness(dir, ['move_file']),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    expect(
      gated.find((update) => update.type === 'approval.request'),
    ).toMatchObject({
      tool: 'move_file',
      args: {path: 'draft.md', to: 'taken.md'},
    });
    expect(gated.map((update) => update.type)).not.toContain('tool.result');
  });

  /*
   * A delete has no bin behind it, so it asks every time — including for a file
   * the model has just written in this same turn. The turn's copy is the undo,
   * and it is the answer's, not the card's.
   */
  it('gates every delete', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'gone.md'), 'x', 'utf8');
    const model = new ScriptedLlm([[call('delete_file', {path: 'gone.md'})]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const events = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Delete gone.md',
        harness: harness(dir, ['delete_file']),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    expect(
      events.find((update) => update.type === 'approval.request'),
    ).toMatchObject({tool: 'delete_file', args: {path: 'gone.md'}});
    expect(events.map((update) => update.type)).not.toContain('tool.result');
  });

  /*
   * Full Access is the one mode that removes the card rather than the tool. The
   * delete is deliberately the call used here: it is the one every other
   * sentence in the app says always asks, so if the mode can silence that, it
   * can silence the rest.
   */
  it('runs a delete without a card in a full-access chat', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'gone.md'), 'x', 'utf8');
    const model = new ScriptedLlm([
      [call('delete_file', {path: 'gone.md'})],
      [text('Deleted.')],
    ]);
    const driver = new AdkDriver({resolveModel: () => model});
    const events = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Delete gone.md',
        harness: harness(dir, ['delete_file'], 'full-access'),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    expect(events.map((update) => update.type)).not.toContain(
      'approval.request',
    );
    expect(events.find((update) => update.type === 'tool.result')).toMatchObject(
      {ok: true},
    );
  });

  /*
   * The catalogue is the sentence the model reads before it decides to ask, so
   * a tool the runtime refuses must not be in it. `run_shell` was the first;
   * `delete_file` is the second, and it is refused in three places.
   */
  it('does not offer the shell or the delete in the request catalogue', async () => {
    const dir = await workDir();
    const model = new ScriptedLlm([[text('Hello.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Hello.',
        harness: harness(dir, ['current_time', 'request_tool']),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    const system = systemInstructionToText(
      model.requests[0]?.config?.systemInstruction,
    );
    expect(system).toContain('Capabilities you do not have');
    expect(system).toContain('- read_file —');
    expect(system).not.toContain('- run_shell');
    expect(system).not.toContain('- delete_file');
  });

  it('runs a helper with tools in the parent session', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'existing.md'), 'old', 'utf8');
    const parent = new ScriptedLlm([
      [
        call(
          'ask_agent',
          {agent: 'Reader', task: 'What is in existing.md?'},
          'a1',
        ),
      ],
      [text('The helper answered.')],
    ]);
    const helper = new ScriptedLlm([
      [call('read_file', {path: 'existing.md'}, 'h1')],
      [text('It says old.')],
    ]);
    const helperHarness = resolveHarness({
      profile: {
        id: 'reader',
        name: 'Reader',
        role: 'Read files.',
        enabledTools: ['read_file'],
        enabledSkills: [],
      },
      app,
      version: 1,
      workspaceRoot: dir,
    });
    const target: HelperTarget = {
      harness: helperHarness,
      model: helper,
      name: 'Reader',
      promptContext: {memory: '', skills: []},
      toolContext: {workspaceRoot: dir, signal: new AbortController().signal},
    };
    const driver = new AdkDriver({
      resolveModel: () => parent,
      resolveHelper: async () => target,
      promptContext: () => ({memory: '', skills: []}),
      toolContext: (_harness, signal) => ({
        workspaceRoot: dir,
        signal,
        delegate: async () => ({ok: false, result: 'no'}),
      }),
    });
    const eventList = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Ask the reader.',
        harness: harness(dir, ['ask_agent']),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    expect(
      eventList.find((event) => event.type === 'tool.result'),
    ).toMatchObject({ok: true, result: 'It says old.'});
    expect(eventList.find((event) => event.type === 'message')).toMatchObject({
      text: 'The helper answered.',
    });
    /*
     * The helper is a real agent with tools, except the one that asked for it.
     * Both halves of the offer come from the same filtered definitions, so its
     * prompt must not advertise `ask_agent` back at it.
     */
    const helperSystem = systemInstructionToText(
      helper.requests[0]?.config?.systemInstruction,
    );
    expect(helperSystem).toContain('- read_file —');
    expect(helperSystem).not.toContain('- ask_agent');
  });

  it('raises a parent card for a helper gate, then wakes the helper', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'existing.md'), 'old', 'utf8');
    const cached = new Map<string, unknown>();
    const parent = new ScriptedLlm([
      [call('ask_agent', {agent: 'Reader', task: 'Replace existing.md'}, 'a1')],
      [text('The helper replaced it.')],
    ]);
    const helper = new ScriptedLlm([
      [call('write_file', {path: 'existing.md', content: 'new'}, 'h1')],
      [text('Replaced.')],
    ]);
    const helperHarness = resolveHarness({
      profile: {
        id: 'reader',
        name: 'Reader',
        role: 'Read files.',
        enabledTools: ['write_file'],
        enabledSkills: [],
      },
      app,
      version: 1,
      workspaceRoot: dir,
    });
    const target: HelperTarget = {
      harness: helperHarness,
      model: helper,
      name: 'Reader',
      promptContext: {memory: '', skills: []},
      toolContext: {workspaceRoot: dir, signal: new AbortController().signal},
    };
    const driver = new AdkDriver({
      resolveModel: (harness) => (harness.id === 'reader' ? helper : parent),
      resolveHelper: async () => target,
      promptContext: () => ({memory: '', skills: []}),
      toolContext: (_harness, signal) => ({
        workspaceRoot: dir,
        signal,
        delegate: async () => ({ok: false, result: 'no'}),
      }),
      resumeSessions: (id) => cached.get(id),
      rememberSessions: (id, sessions) => cached.set(id, sessions),
    });
    const first = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Ask the reader.',
        harness: harness(dir, ['ask_agent']),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    const approval = first.find(
      (event): event is Extract<DriverEvent, {type: 'approval.request'}> =>
        event.type === 'approval.request',
    );
    expect(approval).toMatchObject({tool: 'ask_agent', callId: 'a1'});

    const prior = history(
      userMessage('t1', 'Ask the reader.'),
      toolCall('t1', 'a1', 'ask_agent', {
        agent: 'Reader',
        task: 'Replace existing.md',
      }),
      gate('t1', 'a1', approval?.confirmationId ?? '', 'ask_agent', {
        agent: 'Reader',
        task: 'Replace existing.md',
      }),
      decision('t1', 'a1', approval?.confirmationId ?? ''),
    );
    const resumed = await collect(
      driver.resume({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        harness: harness(dir, ['ask_agent']),
        history: prior,
        decisions: [{callId: 'a1', confirmed: true}],
        signal: new AbortController().signal,
      }),
    );
    expect(resumed.find((event) => event.type === 'message')).toMatchObject({
      text: 'The helper replaced it.',
    });
    expect(
      await import('node:fs/promises').then((fs) =>
        fs.readFile(join(dir, 'existing.md'), 'utf8'),
      ),
    ).toBe('new');
  });

  it('resumes an approved call and records the tool result', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'existing.md'), 'old', 'utf8');

    const first = new ScriptedLlm([
      [call('write_file', {path: 'existing.md', content: 'new'})],
    ]);
    const driver = new AdkDriver({resolveModel: () => first});
    const paused = await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Replace it',
        harness: harness(dir),
        history: [],
        signal: new AbortController().signal,
      }),
    );
    const approval = paused.find(
      (update): update is Extract<DriverEvent, {type: 'approval.request'}> =>
        update.type === 'approval.request',
    );
    expect(approval).toBeDefined();

    const gateEvent = gate(
      't1',
      approval?.callId ?? '',
      approval?.confirmationId ?? '',
      'write_file',
      {path: 'existing.md', content: 'new'},
    );
    const prior = history(
      userMessage('t1', 'Replace it'),
      toolCall('t1', approval?.callId ?? '', 'write_file', {
        path: 'existing.md',
        content: 'new',
      }),
      gateEvent,
      decision('t1', approval?.callId ?? '', approval?.confirmationId ?? ''),
    );

    const second = new ScriptedLlm([[text('Replaced.')]]);
    const resumeDriver = new AdkDriver({resolveModel: () => second});
    const resumed = await collect(
      resumeDriver.resume({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        harness: harness(dir),
        history: prior,
        decisions: [
          {
            callId: approval?.callId ?? '',
            confirmed: true,
          },
        ],
        signal: new AbortController().signal,
      }),
    );
    const result = resumed.find((update) => update.type === 'tool.result');
    expect(result).toMatchObject({ok: true, callId: approval?.callId});
    expect(resumed.find((update) => update.type === 'message')).toMatchObject({
      text: 'Replaced.',
    });
    const written = await import('node:fs/promises').then((fs) =>
      fs.readFile(join(dir, 'existing.md'), 'utf8'),
    );
    expect(written).toBe('new');
  });

  it('resumes an imported card that has no turn.started', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'imported.md'), 'old', 'utf8');
    const callId = 'legacy-confirm-1';
    const prior = history(
      userMessage('legacy-0', 'Replace it'),
      toolCall('legacy-0', callId, 'write_file', {
        path: 'imported.md',
        content: 'new',
      }),
      gate('legacy-0', callId, 'confirm-1', 'write_file', {
        path: 'imported.md',
        content: 'new',
      }),
      decision('legacy-0', callId, 'confirm-1'),
    );
    const model = new ScriptedLlm([[text('Imported.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const resumed = await collect(
      driver.resume({
        sessionId: 's1',
        turnId: 'legacy-0',
        profileId: 'writer',
        harness: harness(dir),
        history: prior,
        decisions: [{callId, confirmed: true}],
        signal: new AbortController().signal,
      }),
    );
    expect(
      resumed.find((update) => update.type === 'tool.result'),
    ).toMatchObject({
      ok: true,
      callId,
    });
    expect(
      await import('node:fs/promises').then((fs) =>
        fs.readFile(join(dir, 'imported.md'), 'utf8'),
      ),
    ).toBe('new');
  });

  it('maps a denial to a failed tool result', async () => {
    const dir = await workDir();
    await writeFile(join(dir, 'existing.md'), 'old', 'utf8');
    const model = new ScriptedLlm([[text('I did not replace it.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const prior = history(
      userMessage('t1', 'Replace it'),
      toolCall('t1', 'call_1', 'write_file', {
        path: 'existing.md',
        content: 'new',
      }),
      gate('t1', 'call_1', 'confirm_1', 'write_file', {
        path: 'existing.md',
        content: 'new',
      }),
      decision('t1', 'call_1', 'confirm_1'),
    );
    const updates = await collect(
      driver.resume({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        harness: harness(dir),
        history: prior,
        decisions: [{callId: 'call_1', confirmed: false}],
        signal: new AbortController().signal,
      }),
    );
    expect(
      updates.find((update) => update.type === 'tool.result'),
    ).toMatchObject({
      ok: false,
    });
  });

  it('replays reasoning on a history that carried a tool call', async () => {
    const model = new ScriptedLlm([[text('Again.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const prior = history(
      userMessage('t0', 'First'),
      {
        id: 'a-0',
        sessionId: 's1',
        at: '2026-01-01T00:00:00.000Z',
        turnId: 't0',
        type: 'assistant.message',
        author: 'Writer',
        text: 'It was then.',
        reasoning: 'I checked the clock.',
      },
      userMessage('t1', 'Second'),
    );
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Second',
        harness: harness(),
        history: prior,
        signal: new AbortController().signal,
      }),
    );
    const parts = (model.requests[0]?.contents ?? []).flatMap(
      (content) => content.parts ?? [],
    );
    expect(parts).toContainEqual({
      text: 'I checked the clock.',
      thought: true,
    });
  });

  it('replays a summary instead of the events it covers', async () => {
    const model = new ScriptedLlm([[text('Okay.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const prior = history(
      userMessage('t0', 'The old question.'),
      {
        id: 'a-0',
        sessionId: 's1',
        at: '2026-01-01T00:00:00.000Z',
        turnId: 't0',
        type: 'assistant.message',
        author: 'Writer',
        text: 'The old answer.',
      },
      {
        id: 'sum-1',
        sessionId: 's1',
        at: '2026-01-01T00:00:01.000Z',
        type: 'summary',
        text: 'They discussed the old question.',
        coversThrough: 'a-0',
      },
      userMessage('t1', 'The newer question.'),
    );
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't2',
        profileId: 'writer',
        text: 'Now.',
        harness: harness(),
        history: prior,
        signal: new AbortController().signal,
      }),
    );
    const texts = (model.requests[0]?.contents ?? [])
      .flatMap((content) => content.parts ?? [])
      .map((part) => part.text ?? '')
      .filter((value) => value.length > 0);
    expect(
      texts.some((value) => value.includes('They discussed the old question.')),
    ).toBe(true);
    expect(texts).toContain('The newer question.');
    expect(texts).not.toContain('The old question.');
    expect(texts).not.toContain('The old answer.');
  });

  it('replays a task result as the other bot’s message', async () => {
    const model = new ScriptedLlm([[text('Noted.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const prior = history(
      userMessage('t0', 'Check the folder.'),
      {
        id: 'task-1',
        sessionId: 's1',
        at: '2026-01-01T00:00:00.000Z',
        type: 'task.result',
        taskSessionId: 'task-session',
        agentId: 'reader',
        agentName: 'Reader',
        ok: true,
        text: 'The folder has three notes.',
      },
      userMessage('t1', 'And now?'),
    );
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't2',
        profileId: 'writer',
        text: 'Now.',
        harness: harness(),
        history: prior,
        signal: new AbortController().signal,
      }),
    );
    const texts = (model.requests[0]?.contents ?? [])
      .flatMap((content) => content.parts ?? [])
      .map((part) => part.text ?? '');
    expect(
      texts.some((value) => value.includes('Task result from Reader')),
    ).toBe(true);
    expect(texts.some((value) => value.includes('three notes'))).toBe(true);
  });

  it('rebuilds prior tool history without duplicating the current message', async () => {
    const model = new ScriptedLlm([[text('Again.')]]);
    const driver = new AdkDriver({resolveModel: () => model});
    const prior = history(
      userMessage('t0', 'First'),
      toolCall('t0', 'call_0', 'current_time', {}),
      {
        id: 'r-0',
        sessionId: 's1',
        at: '2026-01-01T00:00:00.000Z',
        turnId: 't0',
        type: 'tool.result',
        callId: 'call_0',
        tool: 'current_time',
        ok: true,
        result: 'now',
      },
      {
        id: 'a-0',
        sessionId: 's1',
        at: '2026-01-01T00:00:00.000Z',
        turnId: 't0',
        type: 'assistant.message',
        author: 'Writer',
        text: 'It was then.',
      },
      userMessage('t1', 'Second'),
    );
    await collect(
      driver.run({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        text: 'Second',
        harness: harness(),
        history: prior,
        signal: new AbortController().signal,
      }),
    );
    const contents = model.requests[0]?.contents ?? [];
    const texts = contents
      .flatMap((content) => content.parts ?? [])
      .map((part) => part.text ?? '')
      .filter((value) => value.length > 0);
    expect(texts.filter((value) => value === 'Second')).toHaveLength(1);
    expect(texts).toContain('First');
    expect(texts).toContain('It was then.');
    const responses = contents
      .flatMap((content) => content.parts ?? [])
      .filter((part) => part.functionResponse !== undefined);
    expect(responses).toHaveLength(1);
  });
});

/*
 * The rescue for a silent turn. It is deliberately not a turn: no agent, no
 * session, no tools. A model that has just answered with nothing but reasoning
 * is asked to write down the reply it worked out, and offering the tools again
 * would invite it to start the work over rather than finish the answer.
 */
describe('AdkDriver recovery', () => {
  it('asks once, with no tools, and returns only the words', async () => {
    const model = new ScriptedLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {text: 'I had decided to centre the card.', thought: true},
              {
                text: 'The card is centred now, with more room between columns.',
              },
            ],
          },
          turnComplete: true,
        },
      ],
    ]);
    const driver = new AdkDriver({resolveModel: () => model});
    const signal = new AbortController().signal;

    const answer = await driver.recover({
      sessionId: 's1',
      turnId: 't1',
      profileId: 'writer',
      harness: harness(),
      text: 'Make sure it is centered and has good spacing',
      reasoning: 'The edit landed; say what changed.',
      signal,
    });

    expect(answer).toBe(
      'The card is centred now, with more room between columns.',
    );
    /*
     * The rescue is a request like any other turn's, so the person's Stop and
     * the turn's deadline reach it: passing the signal is what lets both cancel
     * an endpoint that would otherwise keep the one-turn lock.
     */
    expect(model.signals).toEqual([signal]);
    const sent = model.requests[0];
    expect(sent).toBeDefined();
    // No tools, so the model cannot restart the work instead of answering.
    expect(sent?.toolsDict).toBeUndefined();
    const prompt = (sent?.contents ?? [])
      .flatMap((content) => content.parts ?? [])
      .map((part) => part.text ?? '')
      .join('\n');
    expect(prompt).toContain('Make sure it is centered and has good spacing');
    expect(prompt).toContain('The edit landed; say what changed.');
  });

  it('reports a refused request instead of an empty answer', async () => {
    const model = new ScriptedLlm([
      [{errorCode: 'model-auth', errorMessage: 'The server refused the key.'}],
    ]);
    const driver = new AdkDriver({resolveModel: () => model});

    await expect(
      driver.recover({
        sessionId: 's1',
        turnId: 't1',
        profileId: 'writer',
        harness: harness(),
        text: 'Hi',
        reasoning: '',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('The server refused the key.');
  });
});
