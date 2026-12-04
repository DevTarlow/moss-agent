/**
 * The plugin folder and the one child process a plugin gets.
 *
 * These tests use real temporary folders and, where a tool call is involved, a
 * real child process. That is deliberate: the parts worth guarding are the
 * manifest that disagree with its folder, the child that dies mid-call, and the
 * switch that is read per call. A mocked child would pass while the app could
 * not start one at all.
 */
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {defaultPluginsSettings} from '@marimo/protocol';
import type {PluginManifest, PluginsSettings} from '@marimo/protocol';

import {PluginHost, PluginStore} from './plugins.js';
import type {PluginHostOptions} from './plugins.js';

/**
 * A plugin small enough to read, with one tool per failure worth testing.
 *
 * It is ESM because the temporary folder sits under this repository, whose
 * package.json says `"type": "module"`. It answers host requests with the same
 * newline-delimited JSON the app sends, so no SDK is involved: this is the
 * contract, not the helper that happens to implement it.
 */
const FAKE_PLUGIN = String.raw`
import {createInterface} from 'node:readline';

const lines = createInterface({input: process.stdin, terminal: false});
const waiting = new Map();
let nextId = 1;

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function result(id, value) {
  send({jsonrpc: '2.0', id, result: value});
}

function callHost(method, params) {
  return new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({jsonrpc: '2.0', id, method, params});
  });
}

lines.on('line', (line) => {
  const message = JSON.parse(line);
  if (typeof message.method !== 'string') {
    const settle = waiting.get(message.id);
    if (settle !== undefined) {
      waiting.delete(message.id);
      settle(message);
    }
    return;
  }
  if (message.method === 'initialize') {
    result(message.id, {ready: true});
    return;
  }
  if (message.method === 'shutdown') {
    result(message.id, null);
    setTimeout(() => process.exit(0), 5);
    return;
  }
  if (message.method !== 'tool.call') {
    return;
  }
  const {tool, args} = message.params;
  if (tool === 'echo') {
    result(message.id, {ok: true, content: JSON.stringify(args)});
    return;
  }
  if (tool === 'crash') {
    process.exit(7);
  }
  if (tool === 'hang') {
    return;
  }
  if (tool === 'notify') {
    callHost('host/notify', {title: args.title, body: args.body}).then(() => {
      result(message.id, {ok: true, content: 'notified'});
    });
    return;
  }
  if (tool === 'ask') {
    callHost('host/turn', {text: args.text}).then((answer) => {
      if (answer.error !== undefined) {
        result(message.id, {
          ok: false,
          content: 'refused: ' + answer.error.message,
        });
      } else {
        result(message.id, {ok: true, content: 'answer: ' + answer.result.text});
      }
    });
    return;
  }
  result(message.id, {ok: false, content: 'unknown tool'});
});
`;

const FAKE_TOOLS: PluginManifest['tools'] = [
  {name: 'echo', description: 'Echoes the arguments as JSON.'},
  {name: 'crash', description: 'Exits before answering.'},
  {name: 'hang', description: 'Never answers.'},
  {name: 'notify', description: 'Shows a notification.'},
  {name: 'ask', description: 'Asks the assistant a question.'},
];

describe('PluginStore', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-plugins-'));
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  it('lists nothing when the plugins folder is not there', async () => {
    const store = new PluginStore({root: join(dir, 'missing')});
    expect(await store.list()).toEqual([]);
  });

  it('lists a manifest that is not JSON with its problem instead of throwing', async () => {
    const folder = join(dir, 'broken');
    await mkdir(folder, {recursive: true});
    await writeFile(join(folder, 'marimo-plugin.json'), '{not json', 'utf8');

    const entries = await new PluginStore({root: dir}).list();

    expect(entries).toHaveLength(1);
    expect(entries[0]?.name).toBe('broken');
    expect(entries[0]?.manifest).toBeUndefined();
    expect(entries[0]?.problem).toContain('not valid JSON');
  });

  it('lists a manifest the schema refuses with its problem', async () => {
    const folder = join(dir, 'incomplete');
    await mkdir(folder, {recursive: true});
    await writeFile(
      join(folder, 'marimo-plugin.json'),
      JSON.stringify({
        apiVersion: 1,
        name: 'incomplete',
        version: '1.0.0',
      }),
      'utf8',
    );

    const entries = await new PluginStore({root: dir}).list();

    expect(entries).toHaveLength(1);
    expect(entries[0]?.manifest).toBeUndefined();
    expect(entries[0]?.problem).toContain(
      'A plugin needs an entry file or a command.',
    );
  });

  it('lists a manifest whose name disagrees with its folder', async () => {
    const folder = join(dir, 'discord');
    await mkdir(folder, {recursive: true});
    await writeFile(
      join(folder, 'marimo-plugin.json'),
      JSON.stringify({
        apiVersion: 1,
        name: 'somewhere-else',
        version: '1.0.0',
        entry: 'index.mjs',
      }),
      'utf8',
    );

    const entries = await new PluginStore({root: dir}).list();

    expect(entries[0]?.manifest?.name).toBe('somewhere-else');
    expect(entries[0]?.problem).toContain(
      'The manifest calls the plugin "somewhere-else", but its folder is "discord".',
    );
  });
});

describe('PluginHost', () => {
  let dir: string;
  let root: string;
  let settings: PluginsSettings;
  let hosts: PluginHost[];

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-plugins-'));
    root = join(dir, 'plugins');
    await mkdir(root, {recursive: true});
    settings = defaultPluginsSettings();
    hosts = [];
  });

  afterEach(async () => {
    for (const host of hosts) {
      await host.stopAll();
    }
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  it('offers tools only for enabled plugins, with each plugin trust flag', async () => {
    await installPlugin(root, 'one');
    await installPlugin(root, 'two');
    await installPlugin(root, 'three');
    settings = {...settings, enabled: ['one', 'two'], trusted: ['one']};

    const definitions = await makeHost().definitions();

    expect(new Set(definitions.map((entry) => entry.plugin))).toEqual(
      new Set(['one', 'two']),
    );
    expect(
      definitions
        .filter((entry) => entry.plugin === 'one')
        .every((entry) => entry.trusted),
    ).toBe(true);
    expect(
      definitions
        .filter((entry) => entry.plugin === 'two')
        .every((entry) => !entry.trusted),
    ).toBe(true);
    expect(
      definitions
        .filter((entry) => entry.plugin === 'one')
        .map((entry) => entry.tool.name),
    ).toEqual(FAKE_TOOLS.map((tool) => tool.name));
  });

  it('answers a call to a plugin that is off, missing or without that tool', async () => {
    await installPlugin(root, 'fake');
    const host = makeHost();

    await expect(host.callTool('fake', 'echo', {})).resolves.toEqual({
      ok: false,
      result: 'The "fake" plugin is switched off.',
    });

    settings = {...settings, enabled: ['missing']};
    await expect(host.callTool('missing', 'echo', {})).resolves.toEqual({
      ok: false,
      result: 'The "missing" plugin cannot start: its manifest is missing.',
    });

    settings = {...settings, enabled: ['fake']};
    await expect(host.callTool('fake', 'nope', {})).resolves.toEqual({
      ok: false,
      result: 'The "fake" plugin has no "nope" tool.',
    });
    expect(host.running('fake')).toBe(false);
  });

  it('starts a real child, echoes a tool call, and stops it', async () => {
    await installPlugin(root, 'fake');
    settings = {...settings, enabled: ['fake']};
    const host = makeHost();

    await expect(
      host.callTool('fake', 'echo', {hello: 'world'}),
    ).resolves.toEqual({ok: true, result: '{"hello":"world"}'});
    expect(host.running('fake')).toBe(true);

    await host.stop('fake');
    expect(host.running('fake')).toBe(false);
  });

  it('stopAll ends the child process', async () => {
    await installPlugin(root, 'fake');
    settings = {...settings, enabled: ['fake']};
    const host = makeHost();
    await host.callTool('fake', 'echo', {});
    expect(host.running('fake')).toBe(true);

    await host.stopAll();

    expect(host.running('fake')).toBe(false);
  });

  it('answers a plugin that exits non-zero with a sentence, not a throw', async () => {
    await installPlugin(root, 'fake');
    settings = {...settings, enabled: ['fake']};
    const host = makeHost();

    const answer = await host.callTool('fake', 'crash', {});

    expect(answer.ok).toBe(false);
    expect(answer.result).toContain('The "fake" plugin failed:');
    expect(answer.result).toContain('it exited with code 7');
    expect(host.running('fake')).toBe(false);
  });

  it('fails a hung call within its short timeout', async () => {
    await installPlugin(root, 'fake');
    settings = {...settings, enabled: ['fake']};
    const host = makeHost({callTimeoutMs: 250});
    const started = Date.now();

    const answer = await host.callTool('fake', 'hang', {});

    expect(answer.ok).toBe(false);
    expect(answer.result).toContain('took longer than');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('refuses host/turn until the person allows the plugin', async () => {
    await installPlugin(root, 'fake');
    settings = {...settings, enabled: ['fake']};
    const turns: Array<{plugin: string; text: string}> = [];
    const host = makeHost({
      runTurn: async (plugin, text) => {
        turns.push({plugin, text});
        return {ok: true, text: 'the canned answer'};
      },
    });

    const refused = await host.callTool('fake', 'ask', {
      text: 'is anyone there?',
    });
    expect(refused.ok).toBe(false);
    expect(refused.result).toContain(
      'The "fake" plugin may not ask the assistant a question.',
    );
    expect(turns).toEqual([]);

    settings = {...settings, allowTurns: ['fake']};
    const allowed = await host.callTool('fake', 'ask', {
      text: 'is anyone there?',
    });

    expect(allowed).toEqual({ok: true, result: 'answer: the canned answer'});
    expect(turns).toEqual([{plugin: 'fake', text: 'is anyone there?'}]);
  });

  it('turns host/notify into the injected notification', async () => {
    await installPlugin(root, 'fake');
    settings = {...settings, enabled: ['fake']};
    const shown: Array<{plugin: string; title: string; body: string}> = [];
    const host = makeHost({
      notify: (plugin, title, body) => {
        shown.push({plugin, title, body});
      },
    });

    const answer = await host.callTool('fake', 'notify', {
      title: 'Build finished',
      body: 'The tests passed.',
    });

    expect(answer).toEqual({ok: true, result: 'notified'});
    expect(shown).toEqual([
      {plugin: 'fake', title: 'Build finished', body: 'The tests passed.'},
    ]);
  });

  function makeHost(overrides: Partial<PluginHostOptions> = {}): PluginHost {
    const host = new PluginHost({
      store: new PluginStore({root}),
      settings: async () => settings,
      readSecret: async () => undefined,
      nodePath: process.execPath,
      notify: () => {},
      runTurn: async () => ({ok: false, text: 'No turn in this test.'}),
      log: () => {},
      // Short enough that a hung fake plugin fails the test in a second, not
      // in the two minutes a real tool is allowed.
      callTimeoutMs: 500,
      shutdownTimeoutMs: 500,
      ...overrides,
    });
    hosts.push(host);
    return host;
  }
});

/**
 * Writes a plugin the host can actually start.
 *
 * The entry is ESM and is run with `process.execPath`, which is the same shape
 * the app uses: its own binary, the plugin's folder as the working directory,
 * and `MARIMO_PLUGIN` in the environment.
 */
async function installPlugin(
  root: string,
  name: string,
  tools: PluginManifest['tools'] = FAKE_TOOLS,
): Promise<void> {
  const folder = join(root, name);
  await mkdir(folder, {recursive: true});
  await writeFile(
    join(folder, 'marimo-plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      name,
      version: '1.0.0',
      entry: 'index.mjs',
      tools,
    }),
    'utf8',
  );
  await writeFile(join(folder, 'index.mjs'), FAKE_PLUGIN, 'utf8');
}
