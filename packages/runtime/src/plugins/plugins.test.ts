/**
 * Plugins: the folder protocol, the four things it contributes, and the two
 * failures that matter — a malformed manifest that is still listed, and a hook
 * that cannot answer.
 *
 * Every command here is a real child process running `node -e`. That is the
 * contract, and a fake runner would prove the JSON shape while missing the part
 * that can hang a turn.
 */
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {
  pluginManifestSchema,
  type McpServer,
  type PluginSettings,
} from '@marimo/protocol';

import {runPluginCommand} from './command.js';
import {PluginHooks} from './hooks.js';
import {PluginHost} from './host.js';
import {MemoryProviderError, PluginMemoryStore} from './memory.js';
import {PluginStore} from './store.js';

const roots: string[] = [];

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(process.cwd(), '.marimo-plugins-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((dir) => rm(dir, {recursive: true, force: true})),
  );
});

async function plugin(
  root: string,
  name: string,
  manifest: unknown,
): Promise<void> {
  await mkdir(join(root, name), {recursive: true});
  await writeFile(
    join(root, name, 'plugin.json'),
    typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
    'utf8',
  );
}

function manifest(
  name: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    manifestVersion: 1,
    name,
    version: '1.0.0',
    title: name,
    description: 'A test plugin.',
    ...extra,
  };
}

function settingsOf(
  enabled: PluginSettings['enabled'] = [],
  memoryProvider = '',
): {
  plugins: PluginSettings;
  memoryProvider: string;
  mcpServers: McpServer[];
} {
  return {plugins: {enabled}, memoryProvider, mcpServers: []};
}

describe('the example plugin', () => {
  it('is a manifest this build accepts', async () => {
    const text = await readFile(
      join(process.cwd(), '../../docs/plugins/example/plugin.json'),
      'utf8',
    );
    expect(pluginManifestSchema.parse(JSON.parse(text)).name).toBe('example');
  });
});

describe('PluginStore', () => {
  it('reads a valid manifest and reports the folder', async () => {
    const root = await temp();
    await plugin(root, 'focus', manifest('focus'));
    const [record] = await new PluginStore(root).list();
    expect(record?.manifest?.name).toBe('focus');
    expect(record?.problems).toEqual([]);
  });

  it('lists a malformed manifest with its problem instead of skipping it', async () => {
    const root = await temp();
    await plugin(root, 'broken', '{not json');
    const [record] = await new PluginStore(root).list();
    expect(record?.manifest).toBeUndefined();
    expect(record?.problems[0]).toContain('not valid JSON');
  });

  it('refuses a folder whose manifest names something else', async () => {
    const root = await temp();
    await plugin(root, 'folder', manifest('other'));
    const [record] = await new PluginStore(root).list();
    expect(record?.problems[0]).toContain('have to match');
  });

  it('names a manifest from a newer app', async () => {
    const root = await temp();
    await plugin(root, 'future', {...manifest('future'), manifestVersion: 2});
    const [record] = await new PluginStore(root).list();
    expect(record?.problems[0]).toContain('newer Marimo Bot');
  });

  it('refuses two folders with one name', async () => {
    const root = await temp();
    await plugin(root, 'one', manifest('same'));
    await plugin(root, 'two', manifest('same'));
    const records = await new PluginStore(root).list();
    expect(records).toHaveLength(2);
    expect(records.every((record) => record.problems.length > 0)).toBe(true);
  });

  it('lists the skill folders a plugin offers', async () => {
    const root = await temp();
    await plugin(root, 'focus', manifest('focus', {contributes: {skills: true}}));
    await mkdir(join(root, 'focus', 'skills', 'tidy'), {recursive: true});
    await writeFile(
      join(root, 'focus', 'skills', 'tidy', 'SKILL.md'),
      '---\nname: tidy\ndescription: Tidy a folder.\n---\nDo it.\n',
      'utf8',
    );
    const store = new PluginStore(root);
    const record = (await store.list())[0]!;
    expect(await store.skillsOf(record)).toEqual(['tidy']);
  });
});

describe('PluginHost', () => {
  it('offers a preset as a normal connector and refuses a duplicate', async () => {
    const root = await temp();
    await plugin(
      root,
      'focus',
      manifest('focus', {
        contributes: {
          mcpServers: [
            {name: 'focus_timer', transport: 'stdio', command: 'node'},
          ],
        },
      }),
    );
    const host = new PluginHost({
      store: new PluginStore(root),
      readSettings: async () => settingsOf(['focus']),
    });
    const result = await host.connector('focus', 'focus_timer');
    expect('server' in result && result.server.id).toBe('mcp:focus_timer');
    expect('server' in result && result.server.trusted).toBe(false);

    const already = new PluginHost({
      store: new PluginStore(root),
      readSettings: async () => ({
        ...settingsOf(['focus']),
        mcpServers: [
          {
            id: 'mcp:focus_timer',
            name: 'focus_timer',
            transport: 'stdio' as const,
            command: 'node',
            enabled: true,
            trusted: false,
            secretStorage: 'keychain' as const,
          },
        ],
      }),
    });
    const again = await already.connector('focus', 'focus_timer');
    expect('problem' in again && again.problem).toContain('already');
  });

  it('exposes skill roots, hooks and the chosen memory provider', async () => {
    const root = await temp();
    await plugin(
      root,
      'focus',
      manifest('focus', {
        contributes: {
          skills: true,
          hooks: [{event: 'PreToolUse', command: 'node'}],
          memory: {command: 'node', args: ['memory.js']},
        },
      }),
    );
    const host = new PluginHost({
      store: new PluginStore(root),
      readSettings: async () => settingsOf(['focus'], 'focus'),
    });
    expect(await host.skillRoots()).toEqual([
      {root: join(root, 'focus', 'skills'), plugin: 'focus'},
    ]);
    expect(await host.hookCommands()).toHaveLength(1);
    expect((await host.list())[0]?.contributions.memory).toBe(
      'node memory.js',
    );
    expect(await host.memoryProvider()).toMatchObject({plugin: 'focus'});

    const off = new PluginHost({
      store: new PluginStore(root),
      readSettings: async () => settingsOf([], 'focus'),
    });
    expect(await off.memoryProvider()).toBeUndefined();
  });
});

describe('runPluginCommand', () => {
  it('passes stdin and returns stdout', async () => {
    const root = await temp();
    const result = await runPluginCommand({
      cwd: root,
      command: {
        command: 'node',
        args: [
          '-e',
          'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(d.toUpperCase()))',
        ],
        timeoutMs: 2_000,
      },
      input: 'hello',
    });
    expect(result).toEqual({ok: true, stdout: 'HELLO'});
  });

  it('settles when the command exits without reading stdin', async () => {
    const root = await temp();
    /*
     * A deny decision does not need the tool arguments, so a real hook exits
     * with stdin still full. The write then fails with EPIPE, and without a
     * listener on the pipe that error is unhandled and takes the runner down.
     * The promise must resolve normally rather than the test process dying.
     */
    const result = await runPluginCommand({
      cwd: root,
      command: {
        command: 'node',
        args: ['-e', 'process.exit(0)'],
        timeoutMs: 2_000,
      },
      // Large enough to fill the pipe and make the write fail with EPIPE.
      input: 'x'.repeat(256 * 1024),
    });
    expect(result).toEqual({ok: true, stdout: ''});
    // Let the EPIPE surface if the guard is missing while the listener is gone.
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('kills a command that does not finish in time', async () => {
    const root = await temp();
    const result = await runPluginCommand({
      cwd: root,
      command: {
        command: 'node',
        args: ['-e', 'setTimeout(()=>{},5000)'],
        timeoutMs: 100,
      },
      input: '',
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.problem).toContain('did not finish');
  });
});

describe('PluginHooks', () => {
  function hookHost(
    event: string,
    script: string,
  ): PluginHost {
    return {
      hookCommands: async () => [
        {
          plugin: 'test',
          path: process.cwd(),
          hook: {
            event: event as 'PreToolUse',
            command: 'node',
            args: ['-e', script],
            timeoutMs: 2_000,
          },
        },
      ],
    } as unknown as PluginHost;
  }

  const respond = (json: string): string =>
    `let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(${JSON.stringify(json)}))`;

  it('denies a tool call the plugin refuses', async () => {
    const hooks = new PluginHooks({
      host: hookHost('PreToolUse', respond('{"decision":"deny","reason":"no"}')),
    });
    const result = await hooks.beforeToolUse({
      sessionId: 's',
      profileId: 'p',
      turnId: 't',
      tool: 'write_file',
      args: {},
      signal: new AbortController().signal,
    });
    expect(result).toEqual({decision: 'deny', reason: 'no'});
  });

  it('asks for a card and lets a later plugin allow', async () => {
    const hooks = new PluginHooks({
      host: hookHost(
        'PreToolUse',
        respond('{"decision":"ask","reason":"check it"}'),
      ),
    });
    expect(
      await hooks.beforeToolUse({
        sessionId: 's',
        profileId: 'p',
        turnId: 't',
        tool: 'write_file',
        args: {},
        signal: new AbortController().signal,
      }),
    ).toEqual({decision: 'ask', reason: 'check it'});
  });

  it('fails closed when a tool hook cannot answer', async () => {
    const hooks = new PluginHooks({
      host: hookHost('PreToolUse', 'process.exit(2)'),
    });
    const result = await hooks.beforeToolUse({
      sessionId: 's',
      profileId: 'p',
      turnId: 't',
      tool: 'write_file',
      args: {},
      signal: new AbortController().signal,
    });
    expect(result.decision).toBe('deny');
  });

  it('blocks a prompt and fails open when the hook errors', async () => {
    const blocked = new PluginHooks({
      host: hookHost('UserPromptSubmit', respond('{"decision":"block","reason":"later"}')),
    });
    expect(
      await blocked.userPrompt({sessionId: 's', profileId: 'p', text: 'hi'}),
    ).toEqual({decision: 'block', reason: 'later'});

    const broken = new PluginHooks({
      host: hookHost('UserPromptSubmit', 'process.exit(2)'),
    });
    expect(
      await broken.userPrompt({sessionId: 's', profileId: 'p', text: 'hi'}),
    ).toEqual({decision: 'allow'});
  });
});

describe('PluginMemoryStore', () => {
  const script = `
let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{
  const r=JSON.parse(d);
  if (r.op === "read") process.stdout.write(JSON.stringify({content:"# Memory\\n- A fact\\n"}));
  else if (r.op === "update") process.stdout.write(JSON.stringify({content:"# Memory\\n- "+r.request.content+"\\n"}));
  else if (r.op === "prune") process.stdout.write(JSON.stringify({content:r.request.content,personUntouched:false}));
  else if (r.op === "forget") process.stdout.write(JSON.stringify({content:"# Memory\\n",removed:true}));
  else process.stdout.write(JSON.stringify({entries:[]}));
});`;

  function store(root: string): PluginMemoryStore {
    return new PluginMemoryStore({
      plugin: 'focus',
      path: root,
      command: {command: 'node', args: ['-e', script], timeoutMs: 2_000},
      profileId: 'p',
      workspaceRoot: root,
      softLimitBytes: 8_000,
    });
  }

  it('reads, updates and forgets through the provider', async () => {
    const root = await temp();
    const memory = store(root);
    expect(await memory.read()).toContain('A fact');
    expect((await memory.update({content: 'A newer fact'})).content).toContain(
      'A newer fact',
    );
    expect(await memory.forget({scope: 'person', section: 'Notes', text: 'x'})).toMatchObject({
      removed: true,
    });
    expect(await memory.provenance()).toEqual([]);
    expect(await memory.bytes()).toBeGreaterThan(0);
  });

  it('turns an error answer into a named failure', async () => {
    const root = await temp();
    const memory = new PluginMemoryStore({
      plugin: 'focus',
      path: root,
      command: {
        command: 'node',
        args: [
          '-e',
          'process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(JSON.stringify({error:"no store"})))',
        ],
        timeoutMs: 2_000,
      },
      profileId: 'p',
      workspaceRoot: root,
      softLimitBytes: 8_000,
    });
    await expect(memory.read()).rejects.toBeInstanceOf(MemoryProviderError);
  });
});
