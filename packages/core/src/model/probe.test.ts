import {afterEach, describe, expect, it, vi} from 'vitest';

import {probeModel} from './probe.js';

const URL_BASE = 'http://127.0.0.1:8080/v1';

/** A server that answers `/models` and `/props` with whatever a test hands it. */
function serveModel(props: unknown, models?: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const address = String(url);
      if (address.endsWith('/models')) {
        return new Response(
          JSON.stringify(
            models ?? {data: [{id: 'MiniCPM5-15B-A2.5B-Q4_K_M.gguf'}]},
          ),
          {status: 200},
        );
      }
      if (address.endsWith('/props')) {
        return new Response(JSON.stringify(props), {status: 200});
      }
      return new Response('no', {status: 404});
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('what the probe reads', () => {
  it('names the model and takes the window from the server', async () => {
    serveModel({default_generation_settings: {n_ctx: 8192}});
    const status = await probeModel(URL_BASE, {fallbackTokens: 32_768});
    expect(status.ok).toBe(true);
    expect(status.model).toBe('MiniCPM5-15B-A2.5B-Q4_K_M.gguf');
    expect(status.contextTokens).toBe(8192);
    expect(status.contextSource).toBe('server');
  });

  it('reads the sampling defaults, which is how the repetition trap is seen', async () => {
    /*
     * llama.cpp's own default is `min_p 0.05`, and for the model this app is tuned
     * for that default makes it repeat itself. The number is only useful if it
     * survives the probe, so it is asserted rather than assumed.
     */
    serveModel({
      default_generation_settings: {
        n_ctx: 32_768,
        params: {temperature: 0.8, top_p: 0.95, min_p: 0.05},
      },
    });
    const status = await probeModel(URL_BASE, {fallbackTokens: 32_768});
    expect(status.sampling).toEqual({
      temperature: 0.8,
      topP: 0.95,
      minP: 0.05,
    });
  });

  it('keeps the sampling it does have when the rest is missing', async () => {
    serveModel({
      default_generation_settings: {n_ctx: 32_768, params: {min_p: 0}},
    });
    const status = await probeModel(URL_BASE, {fallbackTokens: 32_768});
    expect(status.sampling).toEqual({minP: 0});
  });

  it('says nothing about sampling when the server said nothing', async () => {
    serveModel({default_generation_settings: {n_ctx: 32_768}});
    const status = await probeModel(URL_BASE, {fallbackTokens: 32_768});
    expect(status.sampling).toBeUndefined();
  });

  it('reports a template that cannot render tools rather than assuming it can', async () => {
    serveModel({
      default_generation_settings: {n_ctx: 32_768},
      chat_template_caps: {supports_tools: false},
    });
    const status = await probeModel(URL_BASE, {fallbackTokens: 32_768});
    expect(status.tools).toBe(false);
  });

  it('is a failure only when nothing answers at all', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    const status = await probeModel(URL_BASE, {fallbackTokens: 32_768});
    expect(status.ok).toBe(false);
    expect(status.error).toBe('ECONNREFUSED');
  });

  it('names the cause, because fetch keeps the port in one', async () => {
    // `fetch failed` on its own is a sentence with nothing to act on.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw Object.assign(new Error('fetch failed'), {
          cause: new Error('connect ECONNREFUSED 127.0.0.1:9'),
        });
      }),
    );
    const status = await probeModel(URL_BASE, {fallbackTokens: 32_768});
    expect(status.ok).toBe(false);
    // The reason, not the advice: the card and the first-run panel say what to do.
    expect(status.error).toBe(
      'fetch failed: connect ECONNREFUSED 127.0.0.1:9',
    );
  });

  it('falls back to the given window when /props does not answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        if (String(url).endsWith('/models')) {
          return new Response(
            JSON.stringify({data: [{id: 'some-other-model'}]}),
            {
              status: 200,
            },
          );
        }
        return new Response('no', {status: 404});
      }),
    );
    const status = await probeModel(URL_BASE, {fallbackTokens: 32_768});
    expect(status.ok).toBe(true);
    expect(status.contextSource).toBe('settings');
    expect(status.contextTokens).toBe(32_768);
  });
});
