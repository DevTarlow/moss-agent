/**
 * The model endpoint block: where a turn goes, and the rules about it.
 *
 * The address is the one place a conversation is sent, so most of this file is
 * about what is refused. There are two readers now, and the difference between
 * them is the whole privacy story: the local endpoint accepts only `localhost`,
 * a `127.*` literal or `[::1]`, while a hosted provider accepts https anywhere
 * and plain http only on this computer.
 */
import {describe, expect, it} from 'vitest';

import {
  activeModelEndpoint,
  DEFAULT_MODEL_SERVER_CONTEXT,
  DEFAULT_MODEL_SERVER_URL,
  defaultModelServerSettings,
  LEFT_OVER_MODEL_IDS,
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDERS,
  modelAddressIsLoopback,
  modelServerPatchSchema,
  modelServerSettingsSchema,
  readHostedModelServerUrl,
  readModelEndpointUrl,
  readModelServerUrl,
  RETIRED_MODEL_IDS,
  workContextTokens,
} from './index.js';

function local(value: string) {
  return readModelServerUrl(value);
}

function hosted(value: string) {
  return readHostedModelServerUrl(value);
}

describe('the local model server address', () => {
  it('answers llama.cpp’s own address as it was written', () => {
    expect(local('http://127.0.0.1:8080/v1')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:8080/v1',
    });
  });

  it('adds the scheme a person leaves out, and the /v1 a server needs', () => {
    expect(local('localhost:8080')).toEqual({
      ok: true,
      url: 'http://localhost:8080/v1',
    });
    expect(local('http://127.0.0.1:8080/')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:8080/v1',
    });
  });

  it('keeps a path the server actually uses', () => {
    expect(local('http://localhost:8080/openai/v1')).toEqual({
      ok: true,
      url: 'http://localhost:8080/openai/v1',
    });
  });

  it('reads the IPv6 loopback, bracketed or written out', () => {
    expect(local('http://[::1]:8080')).toEqual({
      ok: true,
      url: 'http://[::1]:8080/v1',
    });
    // The parser compresses the expanded form; both name the same host.
    expect(local('http://[0:0:0:0:0:0:0:1]:8080')).toEqual({
      ok: true,
      url: 'http://[::1]:8080/v1',
    });
  });

  it('accepts a localhost subdomain', () => {
    expect(local('http://llama.localhost:8080/v1').ok).toBe(true);
  });

  it('refuses every address that is not on this computer', () => {
    for (const address of [
      'https://api.deepseek.com/v1',
      'http://example.com:8080/v1',
      'http://192.168.1.5:8080/v1',
      'http://10.0.0.2:8080/v1',
      'http://0.0.0.0:8080/v1',
      'http://[::]:8080/v1',
    ]) {
      const result = local(address);
      expect(result.ok, address).toBe(false);
      if (!result.ok) {
        expect(result.problem).toMatch(/this computer/u);
      }
    }
  });

  it('answers a bind address with its own sentence, not the loopback one', () => {
    const result = local('0.0.0.0:8080');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problem).toMatch(/every interface/u);
    }
  });

  /*
   * `::1` is this computer and `::` is every interface. The pair is the reason
   * the loopback check and the bind check are separate: a bracket in the wrong
   * place must not turn the first into the second, or the second into an
   * "invalid address" the person cannot act on.
   */
  it('refuses the unspecified IPv6 address, bracketed or bare', () => {
    for (const address of [
      '::',
      '[::]:8080',
      'http://[::]:8080/v1',
      'http://[0:0:0:0:0:0:0:0]:8080/v1',
    ]) {
      const result = local(address);
      expect(result.ok, address).toBe(false);
      if (!result.ok) {
        expect(result.problem, address).toMatch(/every interface/u);
        expect(result.problem, address).toMatch(/::1/u);
      }
    }
  });

  it('refuses credentials, a query, a fragment and the wrong scheme', () => {
    expect(local('http://user:key@localhost:8080/v1').ok).toBe(false);
    expect(local('http://localhost:8080/v1?key=1').ok).toBe(false);
    expect(local('http://localhost:8080/v1#top').ok).toBe(false);
    expect(local('ftp://localhost:8080/v1').ok).toBe(false);
  });

  it('refuses the completions path rather than appending to it twice', () => {
    const result = local('http://localhost:8080/v1/chat/completions');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problem).toMatch(/ending at \/v1/u);
    }
  });

  it('refuses an empty address and something that is not an address', () => {
    expect(local('   ').ok).toBe(false);
    expect(local('http://').ok).toBe(false);
  });
});

/*
 * The predicate itself, rather than a whole address's verdict: the Settings
 * card uses it to decide whether the generic OpenAI-compatible entry is still
 * free to point at a second loopback server, and a second pattern for the same
 * question is exactly how one of the two would start accepting a public host.
 */
describe('modelAddressIsLoopback', () => {
  it('recognises the addresses the local rule accepts', () => {
    for (const value of [
      'http://127.0.0.1:8081/v1',
      'http://localhost:8081/v1',
      'http://[::1]:8081/v1',
      'http://127.4.5.6:9000',
    ]) {
      expect(modelAddressIsLoopback(value)).toBe(true);
    }
  });

  it('refuses a public host, a blank string and a non-address', () => {
    expect(modelAddressIsLoopback('https://api.openai.com/v1')).toBe(false);
    expect(modelAddressIsLoopback('')).toBe(false);
    expect(modelAddressIsLoopback('not a url')).toBe(false);
  });
});

describe('a hosted provider address', () => {
  it('accepts https anywhere', () => {
    expect(hosted('https://api.openai.com/v1')).toEqual({
      ok: true,
      url: 'https://api.openai.com/v1',
    });
  });

  it('adds https when the scheme is missing, and /v1 when the path is', () => {
    expect(hosted('api.openai.com/v1')).toEqual({
      ok: true,
      url: 'https://api.openai.com/v1',
    });
    expect(hosted('https://api.example.com/')).toEqual({
      ok: true,
      url: 'https://api.example.com/v1',
    });
  });

  it('reads a pasted loopback address as http, not as a TLS failure', () => {
    expect(hosted('127.0.0.1:11434/v1')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:11434/v1',
    });
    expect(hosted('localhost:9000')).toEqual({
      ok: true,
      url: 'http://localhost:9000/v1',
    });
    expect(hosted('[::1]:11434')).toEqual({
      ok: true,
      url: 'http://[::1]:11434/v1',
    });
  });

  /*
   * The scheme default and the plain-http rule have to agree about which hosts
   * are on this computer. When they were two patterns, `llama.localhost` was
   * loopback to one and a public host to the other: the explicit `http://` was
   * accepted, and the same address without a scheme became an https TLS failure.
   */
  it('reads a localhost subdomain as http with no scheme', () => {
    expect(hosted('llama.localhost:8080')).toEqual({
      ok: true,
      url: 'http://llama.localhost:8080/v1',
    });
  });

  /*
   * A bind address names every interface rather than a destination. Accepting
   * it as https (which is what a scheme-less `0.0.0.0` used to become) turned
   * the refusal into a TLS failure the person could not read the cause of.
   */
  it('refuses a bind address instead of dialling it', () => {
    for (const address of [
      '0.0.0.0:8080',
      'http://0.0.0.0:8080/v1',
      'https://0.0.0.0:8080/v1',
      '[::]:8080',
    ]) {
      const result = hosted(address);
      expect(result.ok, address).toBe(false);
      if (!result.ok) {
        expect(result.problem).toMatch(/every interface/u);
        expect(result.problem).toMatch(/this computer/u);
      }
    }
  });

  it('keeps the path a provider documents', () => {
    expect(
      hosted('https://generativelanguage.googleapis.com/v1beta/openai/'),
    ).toEqual({
      ok: true,
      url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    });
  });

  it('accepts plain http on this computer', () => {
    expect(hosted('http://127.0.0.1:11434/v1')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:11434/v1',
    });
  });

  it('refuses plain http off this computer', () => {
    for (const address of [
      'http://192.168.1.5:8080/v1',
      'http://example.com/v1',
      'http://10.0.0.2:8080/v1',
    ]) {
      const result = hosted(address);
      expect(result.ok, address).toBe(false);
      if (!result.ok) {
        expect(result.problem).toMatch(/https:\/\//u);
      }
    }
  });

  it('refuses an empty address and a query string', () => {
    expect(hosted('   ').ok).toBe(false);
    expect(hosted('https://api.example.com/v1?version=2').ok).toBe(false);
  });

  it('names the key field rather than the address for credentials', () => {
    const result = hosted('https://user:key@api.example.com/v1');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problem).toMatch(/API key field/u);
    }
  });
});

describe('the endpoint reader', () => {
  it('uses the local rule for the local endpoint', () => {
    expect(readModelEndpointUrl('http://127.0.0.1:8080/', 'local')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:8080/v1',
    });
    expect(readModelEndpointUrl('https://api.example.com/v1', 'local').ok).toBe(
      false,
    );
  });

  it('allows the custom entry to be blank until it is configured', () => {
    expect(readModelEndpointUrl('', 'openai_completions')).toEqual({
      ok: true,
      url: '',
    });
    expect(readModelEndpointUrl('  ', 'openai_completions').ok).toBe(true);
  });

  it('still refuses blanks for a provider with a known address', () => {
    expect(readModelEndpointUrl('', 'openai').ok).toBe(false);
    expect(readModelEndpointUrl('', 'local').ok).toBe(false);
  });
});

describe('the settings block', () => {
  it('starts a fresh install on the local endpoint', () => {
    const settings = defaultModelServerSettings();
    expect(settings.active).toBe('local');
    expect(settings.configs.local.url).toBe(DEFAULT_MODEL_SERVER_URL);
    expect(settings.configs.local.model).toBe('');
    expect(settings.configs.local.contextTokens).toBe(
      DEFAULT_MODEL_SERVER_CONTEXT,
    );
    expect(settings.configs.local.keyStorage).toBe('keychain');
    expect(settings.configs.openai_completions.url).toBe('');
  });

  it('has an entry for every endpoint the picker can choose', () => {
    expect(Object.keys(defaultModelServerSettings().configs)).toEqual([
      ...MODEL_PROVIDER_IDS,
    ]);
    for (const provider of MODEL_PROVIDER_IDS) {
      expect(MODEL_PROVIDERS[provider].label.length).toBeGreaterThan(0);
    }
  });

  it('normalises the local address when it is stored', () => {
    const defaults = defaultModelServerSettings();
    const parsed = modelServerSettingsSchema.safeParse({
      ...defaults,
      configs: {
        ...defaults.configs,
        local: {...defaults.configs.local, url: 'localhost:8080/'},
      },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.configs.local.url).toBe(
      'http://localhost:8080/v1',
    );
  });

  it('refuses a local address off this computer', () => {
    const defaults = defaultModelServerSettings();
    const parsed = modelServerSettingsSchema.safeParse({
      ...defaults,
      configs: {
        ...defaults.configs,
        local: {...defaults.configs.local, url: 'https://api.example.com/v1'},
      },
    });
    expect(parsed.success).toBe(false);
  });

  it('accepts a hosted https address and stores its normal form', () => {
    const defaults = defaultModelServerSettings();
    const parsed = modelServerSettingsSchema.safeParse({
      ...defaults,
      active: 'openai',
      configs: {
        ...defaults.configs,
        openai: {...defaults.configs.openai, url: 'https://api.openai.com/v1/'},
      },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.active).toBe('openai');
    expect(parsed.success && parsed.data.configs.openai.url).toBe(
      'https://api.openai.com/v1',
    );
  });

  it('refuses a hosted address over plain http off this computer', () => {
    const defaults = defaultModelServerSettings();
    const parsed = modelServerSettingsSchema.safeParse({
      ...defaults,
      active: 'openai_completions',
      configs: {
        ...defaults.configs,
        openai_completions: {
          ...defaults.configs.openai_completions,
          url: 'http://192.168.1.5:8080/v1',
        },
      },
    });
    expect(parsed.success).toBe(false);
  });

  it('accepts a blank custom address and a loopback http one', () => {
    const defaults = defaultModelServerSettings();
    expect(modelServerSettingsSchema.safeParse(defaults).success).toBe(true);
    const parsed = modelServerSettingsSchema.safeParse({
      ...defaults,
      active: 'openai_completions',
      configs: {
        ...defaults.configs,
        openai_completions: {
          ...defaults.configs.openai_completions,
          url: 'http://127.0.0.1:11434/v1',
        },
      },
    });
    expect(parsed.success).toBe(true);
  });

  it('refuses a window below the smallest a harness can use', () => {
    const defaults = defaultModelServerSettings();
    expect(
      modelServerSettingsSchema.safeParse({
        ...defaults,
        configs: {
          ...defaults.configs,
          local: {...defaults.configs.local, contextTokens: 512},
        },
      }).success,
    ).toBe(false);
  });

  it('names the endpoint a turn will use', () => {
    const settings = {
      ...defaultModelServerSettings(),
      active: 'groq' as const,
    };
    settings.configs.groq = {
      ...settings.configs.groq,
      model: 'llama-3.3-70b-versatile',
    };
    expect(activeModelEndpoint(settings)).toMatchObject({
      provider: 'groq',
      url: 'https://api.groq.com/openai/v1',
      model: 'llama-3.3-70b-versatile',
      keyStorage: 'keychain',
    });
  });
});

describe('a patch of the block', () => {
  it('takes one endpoint’s field without the others', () => {
    const parsed = modelServerPatchSchema.safeParse({
      configs: {openai: {model: 'gpt-5-mini'}},
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual({
      configs: {openai: {model: 'gpt-5-mini'}},
    });
  });

  it('takes a change of endpoint', () => {
    const parsed = modelServerPatchSchema.safeParse({active: 'openrouter'});
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.active).toBe('openrouter');
  });

  it('refuses a local address off this computer', () => {
    expect(
      modelServerPatchSchema.safeParse({
        configs: {local: {url: 'https://api.example.com/v1'}},
      }).success,
    ).toBe(false);
  });

  it('refuses a hosted address over plain http off this computer', () => {
    expect(
      modelServerPatchSchema.safeParse({
        configs: {openai: {url: 'http://192.168.1.5:8080/v1'}},
      }).success,
    ).toBe(false);
  });

  it('allows the custom address to be blank', () => {
    expect(
      modelServerPatchSchema.safeParse({
        configs: {openai_completions: {url: ''}},
      }).success,
    ).toBe(true);
  });
});

describe('the prompt budget', () => {
  it('keeps the reserve whole on a 32K server', () => {
    expect(workContextTokens(32_768)).toBe(24_576);
  });

  it('shrinks the reserve on a small window instead of going negative', () => {
    expect(workContextTokens(8192)).toBe(6144);
    expect(workContextTokens(4096)).toBe(3072);
  });

  it('never returns less than a short conversation', () => {
    expect(workContextTokens(2048)).toBe(1536);
  });
});

describe('the leftovers', () => {
  it('names the chat engine and the old Qwen copy', () => {
    expect(LEFT_OVER_MODEL_IDS).toContain('engine');
    expect(LEFT_OVER_MODEL_IDS).toContain('qwen2.5-vl-7b');
  });

  it('keeps every retired model in the cleanup list', () => {
    for (const id of RETIRED_MODEL_IDS) {
      expect(LEFT_OVER_MODEL_IDS).toContain(id);
    }
  });

  it('never names recall’s own engine', () => {
    // Results are joined under the model root, so a name that was not in this
    // list is a path a window could not ask for.
    expect(LEFT_OVER_MODEL_IDS).not.toContain('recall');
  });
});
