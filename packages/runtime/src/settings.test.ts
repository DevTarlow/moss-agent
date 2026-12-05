/**
 * Settings persistence, and the parts that have to be lenient.
 *
 * The file is hand-editable and has changed shape several times — most recently
 * when the provider catalogue left and four local models arrived. A field this
 * build no longer knows must cost its own value and nothing else, because a
 * settings file that fails to parse is every preference the user has, reset at
 * once.
 */
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  DEFAULT_MODEL_SERVER_URL,
  defaultListenSettings,
  defaultModelServerSettings,
  defaultSpeechSettings,
} from '@marimo/protocol';

import {
  mergeModelServer,
  readLegacyProfileSeed,
  SettingsStore,
} from './settings.js';

describe('readLegacyProfileSeed', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-settings-'));
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  it('keeps the workspace and prompt a pre-profile file held', async () => {
    const file = join(dir, 'settings.json');
    await writeFile(
      file,
      JSON.stringify({
        model: 'deepseek-flash',
        workspaceRoot: '/home/me/project',
        systemPrompt: 'You are the old prompt.',
      }),
      'utf8',
    );
    expect(await readLegacyProfileSeed(file)).toEqual({
      workspaceRoot: '/home/me/project',
      systemPrompt: 'You are the old prompt.',
    });
  });

  it('ignores a new-format file and a file that is not there', async () => {
    const file = join(dir, 'settings.json');
    await writeFile(file, JSON.stringify({model: 'deepseek-flash'}), 'utf8');
    expect(await readLegacyProfileSeed(file)).toEqual({});
    expect(await readLegacyProfileSeed(join(dir, 'missing.json'))).toEqual({});
  });

  it('ignores blank or wrong-typed values', async () => {
    const file = join(dir, 'settings.json');
    await writeFile(
      file,
      JSON.stringify({workspaceRoot: '   ', systemPrompt: 42}),
      'utf8',
    );
    // A blank prompt must not win over the default identity.
    expect(await readLegacyProfileSeed(file)).toEqual({});
  });
});

describe('SettingsStore', () => {
  let dir: string;
  let store: SettingsStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-settings-store-'));
    store = new SettingsStore(join(dir, 'settings.json'));
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  it('starts a fresh install on the local server and no provider block', async () => {
    const settings = await store.load();
    expect(settings.modelServer).toEqual(defaultModelServerSettings());
    expect(settings.modelServer.active).toBe('local');
    expect(settings.modelServer.configs.local.url).toBe(
      DEFAULT_MODEL_SERVER_URL,
    );
    expect(settings.speech).toEqual(defaultSpeechSettings());
    expect(settings.listen).toEqual(defaultListenSettings());
    expect('providers' in settings).toBe(false);
    expect('availableModels' in settings).toBe(false);
  });

  /*
   * The upgrade that matters: a file written by the provider build has a block
   * this schema does not know. It is stripped, and the local model choices fill
   * from the defaults — the preferences beside it survive.
   */
  it('reads a provider-era file and fills the model server', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 1,
        setupSeen: true,
        expandedSections: ['Memory'],
        providers: {
          active: 'deepseek',
          configs: {
            deepseek: {
              baseUrl: 'https://api.deepseek.com',
              model: 'deepseek-flash',
              keyStorage: 'keychain',
            },
          },
        },
        availableModels: {deepseek: ['deepseek-flash']},
      }),
      'utf8',
    );

    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    expect(settings.setupSeen).toBe(true);
    expect(settings.modelServer).toEqual(defaultModelServerSettings());
    expect('providers' in settings).toBe(false);
  });

  it('moves a version 1 install through every model era to the server, once', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 1,
        setupSeen: true,
        localModels: {
          tasks: {
            chat: 'lfm3-1.7b',
            vision: 'lfm3-vl-2b',
            voice: 'lfm3-audio-2b',
          },
          idleMinutes: 5,
        },
      }),
      'utf8',
    );

    const settings = await store.load();
    // The old block is gone, and the address is llama.cpp's default: the
    // assignments named models no server is running.
    expect(settings.modelServer).toEqual(defaultModelServerSettings());
    expect(settings.setupSeen).toBe(true);
    const raw = JSON.parse(
      await readFile(join(dir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['version']).toBe(19);
    expect(raw['localModels']).toBeUndefined();
    expect(raw['modelServer']).toBeDefined();
    expect(raw['speech']).toEqual(defaultSpeechSettings());
    expect(raw['listen']).toEqual(defaultListenSettings());
  });

  it('merges a model-server patch one endpoint field at a time', async () => {
    await store.load();
    await store.patch({modelServer: {configs: {local: {model: 'qwen3-8b'}}}});
    await store.patch({
      modelServer: {configs: {local: {url: 'http://localhost:9000/'}}},
    });

    const settings = await store.load();
    expect(settings.modelServer.configs.local.model).toBe('qwen3-8b');
    // The address is normalised on the way in, not stored as it was typed.
    expect(settings.modelServer.configs.local.url).toBe(
      'http://localhost:9000/v1',
    );
    // And the window the first patch did not mention is still the default.
    expect(settings.modelServer.configs.local.contextTokens).toBe(32_768);
  });

  it('merges one endpoint without touching the others', () => {
    const defaults = defaultModelServerSettings();
    const merged = mergeModelServer(defaults, {
      active: 'openai',
      configs: {local: {model: 'old'}, openai: {contextTokens: 8192}},
    });
    expect(merged.active).toBe('openai');
    expect(merged.configs.local.model).toBe('old');
    expect(merged.configs.local.url).toBe(DEFAULT_MODEL_SERVER_URL);
    expect(merged.configs.openai.contextTokens).toBe(8192);
    expect(merged.configs.openai.url).toBe(defaults.configs.openai.url);
    expect(merged.configs.groq).toEqual(defaults.configs.groq);
  });

  it('moves a version 7 file to one local config and provider defaults', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 7,
        expandedSections: ['Memory'],
        modelServer: {
          url: 'http://localhost:9000/',
          model: 'qwen3-8b',
          contextTokens: 8192,
        },
      }),
      'utf8',
    );

    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    expect(settings.modelServer.active).toBe('local');
    expect(settings.modelServer.configs.local).toEqual({
      url: 'http://localhost:9000/v1',
      model: 'qwen3-8b',
      contextTokens: 8192,
      keyStorage: 'keychain',
    });
    expect(settings.modelServer.configs.openai).toEqual(
      defaultModelServerSettings().configs.openai,
    );
    expect(settings.modelServer.configs.openai_completions.url).toBe('');
    const raw = JSON.parse(
      await readFile(join(dir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['version']).toBe(19);
  });

  it('adds the computer switch off to a version 10 file', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({version: 10, expandedSections: ['Memory']}),
      'utf8',
    );

    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    expect(settings.computer).toEqual({enabled: false});
    const raw = JSON.parse(
      await readFile(join(dir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['version']).toBe(19);
    expect(raw['computer']).toEqual({enabled: false});
  });

  it('keeps a version 11 preference and arrives with the new plugin switches', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({version: 11, expandedSections: ['Memory']}),
      'utf8',
    );

    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    /*
     * The version 12 block is gone, and version 18's own block arrives empty.
     * The old fields must not survive under the new name: a memory provider or
     * an enabled list from a build with no plugin host would be a switch for
     * something that cannot run.
     */
    expect(settings.plugins).toEqual({
      enabled: [],
      trusted: [],
      allowTurns: [],
      config: {},
    });
    expect('memoryProvider' in settings).toBe(false);
    const raw = JSON.parse(
      await readFile(join(dir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['version']).toBe(19);
    expect(raw['plugins']).toEqual({
      enabled: [],
      trusted: [],
      allowTurns: [],
      config: {},
    });
    expect(raw['memoryProvider']).toBeUndefined();
  });

  /*
   * The session's default is off with a phrase already in it: a version 12 file
   * listened on a press, so the switch must arrive off, and the phrase must not
   * arrive blank because a session with nothing to say could never start.
   */
  it('adds the capability rows to a version 14 file without picking a provider', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({version: 14, expandedSections: ['Memory']}),
      'utf8',
    );

    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    // Nothing chosen: the chat model reads pictures, and nothing draws one.
    expect(settings.capabilities).toEqual({});
    const raw = JSON.parse(
      await readFile(join(dir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['version']).toBe(19);
  });

  it('adds the spoken-approval choice to a version 13 file', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({version: 13, speech: {enabled: true, voice: 'eleanor'}}),
      'utf8',
    );

    const settings = await store.load();
    // The chosen voice survives, and the new choice is the safe default.
    expect(settings.speech.voice).toBe('eleanor');
    expect(settings.speech.approval).toBe('safe');
    expect(settings.speech.answerLength).toBe('brief');
  });

  it('adds the listening session to a version 12 file and keeps the microphone', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 12,
        listen: {enabled: true, deviceId: 'mic-1', deviceLabel: 'Desk mic'},
      }),
      'utf8',
    );

    const settings = await store.load();
    // The chosen microphone survives; the session arrives off and usable.
    expect(settings.listen.deviceId).toBe('mic-1');
    expect(settings.listen.alwaysListen).toBe(false);
    expect(settings.listen.wakePhrase.length).toBeGreaterThan(0);
    expect(settings.listen.followUpSeconds).toBeGreaterThanOrEqual(0);
    const raw = JSON.parse(
      await readFile(join(dir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['version']).toBe(19);
  });

  /*
   * A row can be set and cleared, and clearing is absence rather than a null
   * stored in the file.
   */
  it('merges the vision row and clears it', async () => {
    await store.load();
    await store.patch({
      capabilities: {vision: {provider: 'openai_completions', model: ''}},
    });
    await store.patch({
      capabilities: {vision: {provider: 'local', model: 'MiniCPM-V-4.7-1B'}},
    });
    let settings = await store.load();
    expect(settings.capabilities.vision).toEqual({
      provider: 'local',
      model: 'MiniCPM-V-4.7-1B',
    });

    // Null is the patch schema's word for "clear the row", not a value to store.
    await store.patch({capabilities: {vision: null}});
    settings = await store.load();
    expect(settings.capabilities.vision).toBeUndefined();
  });

  it('stores a preference and keeps every other one', async () => {
    await store.load();
    await store.patch({
      modelServer: {configs: {local: {contextTokens: 8192}}},
      expandedSections: ['Memory'],
    });
    const settings = await store.load();
    expect(settings.modelServer.configs.local.contextTokens).toBe(8192);
    expect(settings.expandedSections).toEqual(['Memory']);
  });

  it('switches endpoint without losing the one left behind', async () => {
    await store.load();
    await store.patch({
      modelServer: {
        configs: {local: {url: 'http://localhost:9000/', model: 'mine'}},
      },
    });
    await store.patch({modelServer: {active: 'openai'}});
    const settings = await store.load();
    expect(settings.modelServer.active).toBe('openai');
    expect(settings.modelServer.configs.local.url).toBe(
      'http://localhost:9000/v1',
    );
    expect(settings.modelServer.configs.local.model).toBe('mine');
    expect(settings.modelServer.configs.local.contextTokens).toBe(32_768);
  });

  /*
   * A block that does not validate costs the block, not the document. This is
   * the hand-edited case that matters most: an address off the machine is the
   * one thing the app's privacy promise depends on, so it falls back to the
   * loopback default rather than being dialled.
   */
  it('falls back on a model server that is not on this computer', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 4,
        expandedSections: ['Memory'],
        modelServer: {
          url: 'https://api.example.com/v1',
          model: 'something-hosted',
        },
      }),
      'utf8',
    );

    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    expect(settings.modelServer).toEqual(defaultModelServerSettings());
  });

  it('reads a version 3 file and leaves the old model block behind', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 3,
        expandedSections: ['Memory'],
        localModels: {
          tasks: {chat: 'qwen2.5-vl-7b', vision: 'qwen2.5-vl-7b'},
          idleMinutes: 10,
        },
      }),
      'utf8',
    );

    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    expect(settings.modelServer).toEqual(defaultModelServerSettings());
  });

  it('writes a current document, with no provider block', async () => {
    await store.load();
    await store.patch({setupSeen: true});
    const raw = JSON.parse(
      await readFile(join(dir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['version']).toBe(19);
    expect(raw['setupSeen']).toBe(true);
    expect(raw['providers']).toBeUndefined();
    expect(raw['availableModels']).toBeUndefined();
    expect(raw['localModels']).toBeUndefined();
    expect(raw['modelServer']).toBeDefined();
  });

  it('keeps the companion block of an old file, without the speech keys', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 1,
        companion: {
          answerLength: 'detailed',
          visibleMessages: 6,
          alwaysOnTop: true,
          clickThrough: true,
          speakReplies: true,
          speechVoice: 'male',
          speechLanguage: 'en-gb',
        },
      }),
      'utf8',
    );
    const settings = await store.load();
    expect(settings.companion.answerLength).toBe('detailed');
    expect(settings.companion).not.toHaveProperty('speakReplies');
    expect(settings.companion).not.toHaveProperty('speechVoice');
    // The voice model that replaced those keys is a separate block, off.
    expect(settings.speech).toEqual(defaultSpeechSettings());
  });

  it('adds the spoken-replies block to a version 4 file and keeps the rest', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 4,
        expandedSections: ['Memory'],
        setupSeen: true,
        companion: {answerLength: 'detailed'},
        modelServer: defaultModelServerSettings(),
      }),
      'utf8',
    );

    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    expect(settings.setupSeen).toBe(true);
    expect(settings.companion.answerLength).toBe('detailed');
    expect(settings.speech).toEqual(defaultSpeechSettings());
  });

  it('adds the speed default to a version 5 spoken-replies block', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 5,
        speech: {
          enabled: true,
          voice: 'martha',
          answerLength: 'balanced',
        },
      }),
      'utf8',
    );
    const settings = await store.load();
    expect(settings.speech).toEqual({
      enabled: true,
      voice: 'martha',
      answerLength: 'balanced',
      speed: 1,
      // Version 14's spoken-approval default, safe for recoverable tools.
      approval: 'safe',
    });
  });

  it('merges a spoken-replies patch one field at a time', async () => {
    await store.load();
    await store.patch({speech: {enabled: true}});
    await store.patch({speech: {answerLength: 'balanced'}});

    const settings = await store.load();
    expect(settings.speech).toEqual({
      enabled: true,
      voice: 'eleanor',
      answerLength: 'balanced',
      speed: 1,
      // Version 14's spoken-approval default, safe for recoverable tools.
      approval: 'safe',
    });
  });

  it('adds the plugin switches to a version 17 file, all off', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({version: 17, expandedSections: ['Memory']}),
      'utf8',
    );
    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    expect(settings.plugins).toEqual({
      enabled: [],
      trusted: [],
      allowTurns: [],
      config: {},
    });
    const raw = JSON.parse(
      await readFile(join(dir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['version']).toBe(19);
    expect(raw['plugins']).toEqual({
      enabled: [],
      trusted: [],
      allowTurns: [],
      config: {},
    });
  });

  it('deletes the workbench widths and window from a version 18 file', async () => {
    /*
     * The rail and the document drawer are deleted with the window they were
     * dragged in, so their widths are not preferences any more. A file that
     * still carries them arrives without them — and keeps everything that is
     * still a setting.
     */
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 18,
        setupSeen: true,
        sidebarWidth: 331,
        filesWidth: 320,
        documentsWidth: 420,
        documentsLibraryShare: 0.34,
        filesOpen: true,
        window: {width: 1180, height: 780, x: 10, y: 20},
        expandedSections: ['Memory'],
        recall: {
          enabled: false,
          memory: true,
          workspace: true,
          conversations: true,
          media: false,
          codeQueries: false,
          introSeen: true,
        },
      }),
      'utf8',
    );
    const settings = await store.load();
    expect(settings.setupSeen).toBe(true);
    expect(settings.expandedSections).toEqual(['Memory']);
    expect(
      (settings.recall as Record<string, unknown>)['introSeen'],
    ).toBeUndefined();
    const raw = JSON.parse(
      await readFile(join(dir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['version']).toBe(19);
    for (const gone of [
      'sidebarWidth',
      'filesWidth',
      'documentsWidth',
      'documentsLibraryShare',
      'filesOpen',
      'window',
    ]) {
      expect(raw[gone]).toBeUndefined();
    }
    expect((raw['recall'] as Record<string, unknown>)['introSeen']).toBeUndefined();
  });

  it('removes the commands switched off from a version 16 file', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 16,
        expandedSections: ['Memory'],
        disabledCommands: ['learn'],
      }),
      'utf8',
    );
    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    const raw = JSON.parse(
      await readFile(join(dir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['version']).toBe(19);
    expect(raw['disabledCommands']).toBeUndefined();
  });

  it('adds voice input to a version 6 file and keeps the speed', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 6,
        expandedSections: ['Memory'],
        speech: {
          enabled: true,
          voice: 'martha',
          answerLength: 'balanced',
          speed: 1.3,
        },
      }),
      'utf8',
    );
    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    expect(settings.speech.speed).toBe(1.3);
    expect(settings.listen).toEqual(defaultListenSettings());
    const raw = JSON.parse(
      await readFile(join(dir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['version']).toBe(19);
    expect(raw['listen']).toEqual(defaultListenSettings());
  });

  it('falls back on a malformed voice-input block and keeps the rest', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 7,
        expandedSections: ['Memory'],
        listen: {enabled: 'yes', deviceId: 42},
      }),
      'utf8',
    );
    const settings = await store.load();
    expect(settings.expandedSections).toEqual(['Memory']);
    expect(settings.listen).toEqual(defaultListenSettings());
  });

  it('merges a voice-input patch one field at a time', async () => {
    await store.load();
    await store.patch({
      listen: {enabled: true, deviceId: 'mic-1', deviceLabel: 'Desk mic'},
    });
    await store.patch({listen: {autoSend: true}});

    const settings = await store.load();
    expect(settings.listen).toEqual({
      enabled: true,
      deviceId: 'mic-1',
      deviceLabel: 'Desk mic',
      autoSend: true,
      autoStopOnSilence: false,
      // The session fields a version 12 file gains on the way through.
      alwaysListen: false,
      wakePhrase: 'hey marimo',
      followUpSeconds: 20,
    });
  });
});
