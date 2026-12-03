/**
 * The probe: what a running endpoint says, and what the absence of one says.
 *
 * The app no longer owns a chat process, so this is the only thing between a
 * settings endpoint and a turn. The local cases are the ones that used to be
 * download and engine failures: nothing listening, the wrong path, a server
 * that wants a key, a server with no model loaded. The hosted cases are the
 * ones a provider introduces: a key that is absent or unreadable, a key the
 * provider refuses, and a model list that has to be asked for.
 *
 * `fetchImpl` is injected throughout: a test that dialled a real port or a real
 * provider would be a test that fails on a machine with something else on 8080
 * or no network at all.
 */
import {mkdtemp, mkdir, readdir, rm} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {defaultModelServerSettings} from '@marimo/protocol';
import type {
  ModelProviderId,
  ModelServerConfig,
  ModelServerSettings,
} from '@marimo/protocol';

import type {SecretRead} from './secrets.js';
import {ModelServer} from './model-server.js';

describe('ModelServer', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-model-server-'));
  });

  afterEach(async () => {
    await rm(dir, {recursive: true, force: true, maxRetries: 5});
  });

  function client(
    settings: Partial<ModelServerConfig> & {provider?: ModelProviderId} = {},
    fetchImpl: typeof fetch,
    overrides: {
      cacheMs?: number;
      readKey?: (provider: ModelProviderId) => Promise<SecretRead>;
      pricing?: Record<string, {inputPerMillion: number; outputPerMillion: number}>;
    } = {},
  ): ModelServer {
    const {provider = 'local', ...config} = settings;
    const defaults = defaultModelServerSettings();
    const modelServer: ModelServerSettings = {
      ...defaults,
      active: provider,
      configs: {
        ...defaults.configs,
        [provider]: {...defaults.configs[provider], ...config},
      },
    };
    return new ModelServer({
      modelRoot: dir,
      readSettings: async () => ({
        modelServer,
        pricing: overrides.pricing ?? {},
      }),
      fetchImpl,
      ...overrides,
    });
  }

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {'content-type': 'application/json'},
    });
  }

  /** A server whose two endpoints answer from a table. */
  function answering(paths: {
    models?: unknown;
    props?: unknown;
    modelsStatus?: number;
    propsStatus?: number;
  }): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/models')) {
        return json(
          paths.models ?? {data: [{id: 'qwen3-8b'}]},
          paths.modelsStatus ?? 200,
        );
      }
      if (url.endsWith('/props')) {
        return json(
          paths.props ?? {},
          paths.propsStatus ?? 200,
        );
      }
      return json({}, 404);
    }) as typeof fetch;
  }

  /** A key store that always answers one value. */
  function key(
    value: string,
  ): (provider: ModelProviderId) => Promise<SecretRead> {
    return async () => ({state: 'present', value});
  }

  it('is ready when the local server names a model, and reports its window', async () => {
    const probe = client(
      {},
      answering({
        models: {data: [{id: 'qwen3-8b', max_model_len: 65_536}]},
        props: {
          default_generation_settings: {n_ctx: 32_768},
          chat_template: '{% if tools %}{{ tool_calls }}{% endif %}',
        },
      }),
    );

    const status = await probe.status();
    expect(status.state).toBe('ready');
    expect(status.provider).toBe('local');
    expect(status.model).toBe('qwen3-8b');
    expect(status.models).toEqual(['qwen3-8b']);
    // The listing's own window is kept beside the name, so a router can size a
    // model it is not currently pointed at.
    expect(status.catalog).toEqual([{id: 'qwen3-8b', contextTokens: 65_536}]);
    // /props is the server's own answer and wins over the model listing.
    expect(status.contextTokens).toBe(32_768);
    expect(status.contextSource).toBe('server');
    expect(status.tools).toBe(true);
    expect(status.detail).toBeUndefined();
  });

  it('takes the model’s own context when the server has no /props', async () => {
    const probe = client(
      {},
      answering({
        models: {data: [{id: 'qwen3-8b', max_model_len: 8192}]},
        propsStatus: 404,
      }),
    );

    const status = await probe.status();
    expect(status.state).toBe('ready');
    expect(status.contextTokens).toBe(8192);
    expect(status.contextSource).toBe('server');
    expect(status.tools).toBeUndefined();
  });

  it('asks /props at the server root, not under /v1', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      return url.endsWith('/models')
        ? json({data: [{id: 'qwen3-8b'}]})
        : json({default_generation_settings: {n_ctx: 8192}});
    }) as typeof fetch;
    const probe = client({}, fetchImpl);
    await probe.status();
    expect(calls).toContain('http://127.0.0.1:8080/props');
    expect(calls).not.toContain('http://127.0.0.1:8080/v1/props');
  });

  it('falls back to the settings window when the server says neither', async () => {
    const probe = client(
      {model: 'qwen3-8b', contextTokens: 16_384},
      answering({models: {data: [{id: 'other'}]}, propsStatus: 404}),
    );

    const status = await probe.status();
    expect(status.model).toBe('qwen3-8b');
    expect(status.contextTokens).toBe(16_384);
    expect(status.contextSource).toBe('settings');
  });

  it('warns when a template exists but has no tools block', async () => {
    const probe = client(
      {},
      answering({
        models: {data: [{id: 'qwen3-8b'}]},
        props: {chat_template: '{% for message in messages %}{{ message }}{% endfor %}'},
      }),
    );
    expect((await probe.status()).tools).toBe(false);
  });

  it('believes the capabilities the server reports', async () => {
    const probe = client(
      {},
      answering({
        models: {data: [{id: 'qwen3-8b'}]},
        props: {
          chat_template: 'renders tools somewhere',
          chat_template_caps: {
            supports_tools: false,
            supports_tool_calls: false,
          },
          modalities: {vision: true},
        },
      }),
    );
    const status = await probe.status();
    expect(status.tools).toBe(false);
    expect(status.vision).toBe(true);
  });

  it('resolves the local endpoint a turn will use', async () => {
    const probe = client(
      {},
      answering({models: {data: [{id: 'qwen3-8b'}]}}),
    );
    expect(await probe.resolve()).toEqual({
      ok: true,
      provider: 'local',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'qwen3-8b',
      contextTokens: 32_768,
      apiKey: '',
    });
  });

  it('probes a local server per turn instead of trusting a cached success', async () => {
    const fetchImpl = vi.fn(
      answering({models: {data: [{id: 'qwen3-8b'}]}}),
    ) as unknown as typeof fetch;
    const probe = client({}, fetchImpl);

    expect((await probe.resolve()).ok).toBe(true);
    expect((await probe.resolve()).ok).toBe(true);
    // Two /models calls and two /props calls, not one cached pair.
    expect(vi.mocked(fetchImpl).mock.calls.length).toBe(4);
  });

  it('caches the badge’s copy for a few seconds', async () => {
    const fetchImpl = vi.fn(
      answering({models: {data: [{id: 'qwen3-8b'}]}}),
    ) as unknown as typeof fetch;
    const probe = client({}, fetchImpl, {cacheMs: 60_000});

    await probe.status();
    await probe.status();
    expect(vi.mocked(fetchImpl).mock.calls.length).toBe(2);
    await probe.refresh();
    expect(vi.mocked(fetchImpl).mock.calls.length).toBe(4);
  });

  it('says nothing is listening rather than showing a transport error', async () => {
    const probe = client(
      {},
      (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch,
    );

    const status = await probe.status();
    expect(status.state).toBe('off');
    expect(status.models).toEqual([]);
    expect(status.detail).toContain('Nothing is answering at');
    expect((await probe.resolve()).ok).toBe(false);
  });

  it('names a key the local build will not send', async () => {
    const probe = client({}, answering({modelsStatus: 401}));
    const status = await probe.status();
    expect(status.state).toBe('failed');
    expect(status.detail).toContain('asks for an API key');
  });

  it('names the path when the server is not OpenAI-compatible', async () => {
    const probe = client({}, answering({modelsStatus: 404}));
    const status = await probe.status();
    expect(status.state).toBe('failed');
    expect(status.detail).toContain('OpenAI-compatible');
    expect(status.detail).toContain('/v1');
  });

  it('refuses a server that reports no models', async () => {
    const probe = client({}, answering({models: {data: []}}));
    const status = await probe.status();
    expect(status.state).toBe('failed');
    expect(status.detail).toContain('reports no models');
  });

  it('reports JSON that is not a model list', async () => {
    const probe = client(
      {},
      (async () =>
        new Response('not json', {status: 200})) as unknown as typeof fetch,
    );
    const status = await probe.status();
    expect(status.state).toBe('failed');
    expect(status.detail).toContain('not OpenAI-compatible');
  });

  it('lists old chat directories but never recall’s', async () => {
    for (const name of ['engine', 'qwen2.5-vl-7b', 'lfm3-1.7b', 'recall']) {
      await mkdir(join(dir, name), {recursive: true});
    }
    const probe = client({}, answering({}));

    const status = await probe.status();
    expect(status.leftOver).toEqual([
      'engine',
      'qwen2.5-vl-7b',
      'lfm3-1.7b',
    ]);

    const after = await probe.removeLeftOver('engine');
    expect(after.leftOver).not.toContain('engine');
    const names = await readdir(dir);
    expect(names).not.toContain('engine');
    // The search feature still uses this directory, so removing an old chat
    // engine must not take it.
    expect(names).toContain('recall');
  });

  it('removes the Qwen copy and says so', async () => {
    await mkdir(join(dir, 'qwen2.5-vl-7b'), {recursive: true});
    const probe = client({}, answering({}));
    expect((await probe.status()).leftOver).toContain('qwen2.5-vl-7b');
    expect((await probe.removeLeftOver('qwen2.5-vl-7b')).leftOver).not.toContain(
      'qwen2.5-vl-7b',
    );
  });

  describe('a hosted provider', () => {
    const hosted = {
      provider: 'openai' as const,
      url: 'https://api.openai.com/v1',
      model: 'gpt-5-mini',
    };

    it('is ready from the provider’s model list, with no /props call', async () => {
      const calls: string[] = [];
      const fetchImpl = vi.fn(
        (async (input: string | URL | Request) => {
          calls.push(String(input));
          return json({
            data: [
              {id: 'gpt-5-mini', context_length: 128_000},
              {id: 'gpt-5'},
            ],
          });
        }) as unknown as typeof fetch,
      );
      const probe = client(
        {...hosted, model: ''},
        fetchImpl,
        {readKey: key('sk-secret')},
      );

      const status = await probe.status();
      expect(status.state).toBe('ready');
      expect(status.provider).toBe('openai');
      expect(status.url).toBe('https://api.openai.com/v1');
      expect(status.model).toBe('gpt-5-mini');
      expect(status.models).toEqual(['gpt-5-mini', 'gpt-5']);
      expect(status.contextTokens).toBe(128_000);
      expect(status.contextSource).toBe('server');
      expect(calls).toEqual(['https://api.openai.com/v1/models']);
      expect(status.tools).toBeUndefined();
      expect(status.vision).toBeUndefined();
    });

    it('carries the window and the price a provider lists for each model', async () => {
      const probe = client(
        {
          provider: 'openrouter',
          url: 'https://openrouter.ai/api/v1',
          model: '',
        },
        (async () =>
          json({
            data: [
              {
                id: 'anthropic/claude-sonnet-4',
                context_length: 200_000,
                pricing: {prompt: '0.000003', completion: '0.000015'},
              },
              // A listing that describes one model and only names another.
              {id: 'free/model'},
            ],
          })) as unknown as typeof fetch,
        {readKey: key('sk-or-secret')},
      );

      const status = await probe.status();
      expect(status.state).toBe('ready');
      expect(status.catalog).toEqual([
        {
          id: 'anthropic/claude-sonnet-4',
          contextTokens: 200_000,
          inputPerMillion: 3,
          outputPerMillion: 15,
        },
        {id: 'free/model'},
      ]);
    });

  it('omits a price the listing cannot mean', async () => {
      const probe = client(
        {...hosted, model: ''},
        (async () =>
          json({
            data: [{id: 'gpt-5-mini', pricing: {prompt: '-1', completion: 'free'}}],
          })) as unknown as typeof fetch,
        {readKey: key('sk-secret')},
      );

      const status = await probe.status();
      expect(status.state).toBe('ready');
      // No window and no usable price: there is nothing to put in a catalogue.
      expect(status.catalog).toBeUndefined();
    });

    it('drops a listed price above the ceiling the app can store', async () => {
      const probe = client(
        {
          provider: 'openrouter',
          url: 'https://openrouter.ai/api/v1',
          model: 'pricey/model',
        },
        (async () =>
          json({
            data: [
              {
                id: 'pricey/model',
                pricing: {prompt: '0.5', completion: '0.000015'},
              },
            ],
          })) as unknown as typeof fetch,
        {readKey: key('sk-or-secret')},
      );

      const status = await probe.status();
      expect(status.state).toBe('ready');
      /*
       * 0.5 per token is $500,000 per million, past the price schema's cap. A
       * listing in the wrong unit is "no price", not a figure to put in
       * `turn.started` where validation would throw the turn away.
       */
      expect(status.catalog).toEqual([
        {id: 'pricey/model', outputPerMillion: 15},
      ]);
      const resolved = await probe.resolve();
      // Half a price is not a price, so the turn records none.
      expect(resolved.ok && resolved.pricing).toBeUndefined();
    });

    it('prices a hosted turn from the person’s list, over the listing', async () => {
      const probe = client(
        {...hosted, model: 'gpt-5-mini'},
        (async () =>
          json({
            data: [
              {
                id: 'gpt-5-mini',
                pricing: {prompt: '0.000001', completion: '0.000002'},
              },
            ],
          })) as unknown as typeof fetch,
        {
          readKey: key('sk-secret'),
          pricing: {
            'openai/gpt-5-mini': {inputPerMillion: 0.5, outputPerMillion: 1},
          },
        },
      );

      await probe.status();
      const resolved = await probe.resolve();
      expect(resolved.ok && resolved.pricing).toEqual({
        inputPerMillion: 0.5,
        outputPerMillion: 1,
      });
    });

    it('takes the listing’s price when the person has none', async () => {
      const probe = client(
        {...hosted, model: 'gpt-5-mini'},
        (async () =>
          json({
            data: [
              {
                id: 'gpt-5-mini',
                pricing: {prompt: '0.000001', completion: '0.000002'},
              },
            ],
          })) as unknown as typeof fetch,
        {readKey: key('sk-secret')},
      );

      // The listing is read by a status probe; a hosted turn with a model name
      // does not probe, so the catalogue has to be there already.
      await probe.status();
      const resolved = await probe.resolve();
      expect(resolved.ok && resolved.pricing).toEqual({
        inputPerMillion: 1,
        outputPerMillion: 2,
      });
    });

    it('sends the key as a bearer token', async () => {
      let authorization: string | undefined;
      const probe = client(
        hosted,
        (async (_input: string | URL | Request, init?: RequestInit) => {
          authorization = new Headers(init?.headers).get('authorization') ?? undefined;
          return json({data: [{id: 'gpt-5-mini'}]});
        }) as typeof fetch,
        {readKey: key('sk-secret')},
      );

      expect((await probe.status()).state).toBe('ready');
      expect(authorization).toBe('Bearer sk-secret');
    });

    it('refuses a required key that is absent before dialling', async () => {
      const fetchImpl = vi.fn() as unknown as typeof fetch;
      const probe = client(hosted, fetchImpl, {
        readKey: async () => ({state: 'absent'}),
      });

      const status = await probe.status();
      expect(status.state).toBe('failed');
      expect(status.provider).toBe('openai');
      expect(status.detail).toContain('needs an API key');
      expect((await probe.resolve()).ok).toBe(false);
      expect(vi.mocked(fetchImpl).mock.calls.length).toBe(0);
    });

    it('refuses a key this process cannot decrypt, quoting the store', async () => {
      const probe = client(hosted, vi.fn() as unknown as typeof fetch, {
        readKey: async () => ({
          state: 'unreadable',
          reason: 'The OpenAI API key is encrypted and this process cannot decrypt it.',
        }),
      });

      const status = await probe.status();
      expect(status.state).toBe('failed');
      expect(status.detail).toContain('cannot decrypt');
      expect(status.detail).toContain('Re-enter it');
    });

    it('says the provider refused the key rather than that none was sent', async () => {
      const probe = client(
        hosted,
        (async () => json({error: 'unauthorized'}, 401)) as typeof fetch,
        {readKey: key('sk-wrong')},
      );

      const status = await probe.status();
      expect(status.state).toBe('failed');
      expect(status.detail).toContain('OpenAI refused the API key');
      expect(status.detail).not.toContain('This build sends none');
    });

    it('names an empty account rather than the key, whichever status carries it', async () => {
      const cases = [
        {status: 402, body: {error: {message: 'Insufficient Balance'}}},
        {
          status: 429,
          body: {
            error: {
              code: 'insufficient_quota',
              message: 'You exceeded your current quota',
            },
          },
        },
      ];

      for (const {status: code, body} of cases) {
        const probe = client(
          hosted,
          (async () => json(body, code)) as typeof fetch,
          {readKey: key('sk-secret')},
        );

        const status = await probe.status();
        expect(status.state, String(code)).toBe('failed');
        expect(status.detail, String(code)).toContain('out of credit');
        expect(status.detail, String(code)).toContain(
          'choose another endpoint',
        );
        expect(status.detail, String(code)).not.toContain(
          'refused the API key',
        );
      }
    });

    it('keeps a 403 that names no billing problem about the key or the account', async () => {
      const probe = client(
        hosted,
        (async () => json({error: 'Forbidden'}, 403)) as typeof fetch,
        {readKey: key('sk-secret')},
      );

      const status = await probe.status();
      expect(status.state).toBe('failed');
      expect(status.detail).toContain('refused the key or the account (403)');
    });

    it('says a rate limit is a rate limit rather than an address problem', async () => {
      const probe = client(
        hosted,
        (async () =>
          new Response('slow down', {
            status: 429,
            headers: {'content-type': 'text/plain'},
          })) as typeof fetch,
        {readKey: key('sk-secret')},
      );

      const status = await probe.status();
      expect(status.state).toBe('failed');
      expect(status.detail).toContain('limiting requests');
    });

    it('refuses a blank custom address without dialling', async () => {
      const fetchImpl = vi.fn() as unknown as typeof fetch;
      const probe = client(
        {provider: 'openai_completions', url: '', model: 'local-model'},
        fetchImpl,
        {readKey: async () => ({state: 'absent'})},
      );

      const status = await probe.status();
      expect(status.state).toBe('failed');
      expect(status.detail).toContain('Add the address');
      expect(vi.mocked(fetchImpl).mock.calls.length).toBe(0);
    });

    it('resolves the stored endpoint without a network call when a model is named', async () => {
      const fetchImpl = vi.fn() as unknown as typeof fetch;
      const probe = client(hosted, fetchImpl, {readKey: key('sk-secret')});

      expect(await probe.resolve()).toEqual({
        ok: true,
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5-mini',
        contextTokens: 32_768,
        apiKey: 'sk-secret',
      });
      expect(vi.mocked(fetchImpl).mock.calls.length).toBe(0);
    });

    it('discovers the first model when the name is blank', async () => {
      const probe = client(
        {...hosted, model: ''},
        (async () => json({data: [{id: 'gpt-5-mini'}]})) as typeof fetch,
        {readKey: key('sk-secret')},
      );

      expect(await probe.resolve()).toEqual({
        ok: true,
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5-mini',
        contextTokens: 32_768,
        apiKey: 'sk-secret',
      });
    });

    it('uses the provider’s reported window on the next turn', async () => {
      const probe = client(
        hosted,
        (async () =>
          json({data: [{id: 'gpt-5-mini', context_length: 128_000}]})) as typeof fetch,
        {readKey: key('sk-secret')},
      );

      // A status read learns the window; the named-model turn then takes it
      // from the cache instead of the settings fallback.
      expect((await probe.status()).contextTokens).toBe(128_000);
      const next = await probe.resolve();
      expect(next.ok && next.contextTokens).toBe(128_000);
    });

    it('does not poll a hosted provider from the watcher', async () => {
      const fetchImpl = vi.fn(
        (async () => json({data: [{id: 'gpt-5-mini'}]})) as unknown as typeof fetch,
      );
      const probe = client(hosted, fetchImpl, {
        readKey: key('sk-secret'),
        cacheMs: 0,
      });

      await probe.status();
      await probe.poll();
      await probe.poll();
      // One /models from the status, and no more from the watcher.
      expect(vi.mocked(fetchImpl).mock.calls.length).toBe(1);
    });

    it('still refreshes a local server from the watcher', async () => {
      const fetchImpl = vi.fn(
        answering({models: {data: [{id: 'qwen3-8b'}]}}),
      ) as unknown as typeof fetch;
      const probe = client({}, fetchImpl, {cacheMs: 60_000});

      await probe.poll();
      await probe.poll();
      expect(vi.mocked(fetchImpl).mock.calls.length).toBe(4);
    });
  });
});
