import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, it, vi} from 'vitest';

import {PluginHost} from '../kernel.js';
import {describeGate} from '../../tools/gate.js';
import {
  DISCORD_PLUGIN_NAME,
  chunkDiscordMessage,
  discordPlugin,
  type DiscordSocketLike,
} from './discord-plugin.js';
import {
  MCP_PLUGIN_NAME,
  mcpPlugin,
  type McpSummaryService,
  type McpTransport,
} from './mcp-plugin.js';
import {
  SCHEDULES_PLUGIN_NAME,
  matchesCron,
  schedulesPlugin,
  type ScheduleRunInput,
  type SchedulesService,
} from './schedules-plugin.js';
import {
  SHELL_PLUGIN_NAME,
  sanitizeShellEnv,
  shellPlugin,
} from './shell-plugin.js';
import {
  WEB_PLUGIN_NAME,
  assertSafePublicUrl,
  htmlToReadableText,
  isPrivateOrReservedIp,
  webPlugin,
  type PinnedHttpRequest,
} from './web-plugin.js';

function toolCtx(workspaceRoot = '', contextTokens = 16_384) {
  return {
    workspaceRoot,
    signal: new AbortController().signal,
    contextTokens,
  };
}

describe('plugin-shell', () => {
  it('strips sensitive environment variables while keeping PATH', () => {
    const clean = sanitizeShellEnv({
      PATH: '/usr/bin',
      HOME: '/home/user',
      OPENAI_API_KEY: 'sk-secret',
      DISCORD_BOT_TOKEN: 'bot-secret',
      CUSTOM_PASSWORD: 'pw',
      SAFE_FLAG: '1',
    });
    expect(clean.PATH).toBe('/usr/bin');
    expect(clean.SAFE_FLAG).toBe('1');
    expect(clean.OPENAI_API_KEY).toBeUndefined();
    expect(clean.DISCORD_BOT_TOKEN).toBeUndefined();
    expect(clean.CUSTOM_PASSWORD).toBeUndefined();
  });

  it('registers an always-gated run_command tool starting in the Space with output caps and timeout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'moss-shell-'));
    const host = new PluginHost();
    try {
      await host.mount(shellPlugin, {});
      const tool = host.registeredTools().find((t) => t.name === 'run_command');
      expect(tool).toBeDefined();
      expect(
        host
          .registeredTools(['plugin-shell'])
          .some((candidate) => candidate.name === 'run_command'),
      ).toBe(true);
      expect(
        host
          .registeredTools(['plugin-team'])
          .some((candidate) => candidate.name === 'run_command'),
      ).toBe(false);
      expect(tool?.needsApproval?.({command: 'pwd'}, toolCtx(dir))).toBe(true);

      const gate = await describeGate(tool!, {command: 'echo hi', timeoutSeconds: 10}, dir);
      expect(gate.hint).toContain('shell command');
      expect(gate.hint).toContain('not confined');
      expect(gate.preview?.after).toContain('echo hi');
      expect(gate.preview?.note).toContain(dir);

      // Refuses with no active Space.
      const noSpace = await tool!.execute({command: 'echo nope'}, toolCtx(''));
      expect(noSpace.ok).toBe(false);

      // Runs inside Space folder.
      const ran = await tool!.execute({command: 'pwd'}, toolCtx(dir));
      expect(ran.ok).toBe(true);
      expect(String(ran.result)).toContain(dir);

      // Truncates oversized output visibly (8K window -> 8 KB cap).
      const noisy = await tool!.execute(
        {command: 'node -e "process.stdout.write(\'x\'.repeat(16000))"'},
        toolCtx(dir, 8192),
      );
      expect(noisy.ok).toBe(true);
      expect(String(noisy.result)).toContain('output truncated');

      // Kills runaway command on timeout.
      const slow = await tool!.execute(
        {command: 'node -e "setTimeout(() => {}, 10000)"', timeoutSeconds: 1},
        toolCtx(dir),
      );
      expect(slow.ok).toBe(false);
      expect(String(slow.result)).toContain('timed out');
    } finally {
      await host.unload(SHELL_PLUGIN_NAME);
      await rm(dir, {recursive: true, force: true});
    }
  });
});

describe('plugin-web', () => {
  it('blocks loopback, private, metadata, local hostnames, and private DNS resolutions', async () => {
    const blocked = [
      'http://127.0.0.1:8080/v1',
      'http://localhost:3000',
      'http://[::1]/secret',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/internal',
      'http://192.168.1.1/router',
      'http://172.16.4.2/admin',
      'http://printer.local/status',
      'file:///etc/passwd',
    ];
    for (const url of blocked) {
      await expect(assertSafePublicUrl(url)).rejects.toThrow();
    }

    // DNS rebinding guard: hostname resolving to loopback is rejected.
    await expect(
      assertSafePublicUrl('https://rebind.example/data', async () => [
        {address: '127.0.0.1'},
      ]),
    ).rejects.toThrow(/private or reserved/i);

    // Public address passes.
    const okUrl = await assertSafePublicUrl('https://docs.example/page', async () => [
      {address: '93.184.216.34'},
    ]);
    expect(okUrl.hostname).toBe('docs.example');
  });

  it('covers IPv6 private ranges in literals and DNS answers alongside IPv4', async () => {
    const blockedIps = [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '::1',
      '0:0:0:0:0:0:0:1',
      '::',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%eth0',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::127.0.0.1',
    ];
    for (const ip of blockedIps) {
      expect(isPrivateOrReservedIp(ip), ip).toBe(true);
    }
    const allowedIps = [
      '8.8.8.8',
      '93.184.216.34',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '::ffff:8.8.8.8',
    ];
    for (const ip of allowedIps) {
      expect(isPrivateOrReservedIp(ip), ip).toBe(false);
    }

    for (const url of [
      'http://[::ffff:127.0.0.1]/secret',
      'http://[fc00::1]/secret',
      'http://[fd12:3456::1]/secret',
      'http://[::127.0.0.1]/secret',
    ]) {
      await expect(assertSafePublicUrl(url), url).rejects.toThrow();
    }
    for (const address of ['::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1']) {
      await expect(
        assertSafePublicUrl('https://rebind-v6.example/data', async () => [
          {address},
        ]),
        address,
      ).rejects.toThrow(/private or reserved/i);
    }

    const publicV6 = await assertSafePublicUrl(
      'https://docs6.example/page',
      async () => [{address: '2606:4700:4700::1111'}],
    );
    expect(publicV6.hostname).toBe('docs6.example');
  });

  it('pins the first vetted DNS answer instead of resolving again at connect time', async () => {
    let lookups = 0;
    const seen: Array<{address: string; url: string}> = [];
    const host = new PluginHost();
    await host.mount(webPlugin, {
      lookupImpl: async () => {
        lookups += 1;
        // The second answer would rebind to loopback if the connection resolved again.
        return [
          {
            address:
              lookups === 1 ? '93.184.216.34' : '127.0.0.1',
          },
        ];
      },
      requestImpl: async (request: PinnedHttpRequest) => {
        seen.push({address: request.address, url: request.url.toString()});
        return {
          status: 200,
          contentType: 'text/plain',
          body: 'pinned answer',
          truncated: false,
        };
      },
    });
    try {
      const tool = host
        .registeredTools()
        .find((candidate) => candidate.name === 'web_fetch')!;
      const result = await tool.execute(
        {url: 'https://rebind.example/page'},
        toolCtx(),
      );
      expect(result.ok).toBe(true);
      expect(String(result.result)).toContain('pinned answer');
      expect(lookups).toBe(1);
      expect(seen).toEqual([
        {address: '93.184.216.34', url: 'https://rebind.example/page'},
      ]);
    } finally {
      await host.unload(WEB_PLUGIN_NAME);
    }
  });

  it('pins IPv6 DNS answers and re-vets every redirect hop', async () => {
    const lookups: string[] = [];
    const seen: Array<{address: string; family: number; url: string}> = [];
    const host = new PluginHost();
    await host.mount(webPlugin, {
      lookupImpl: async (hostname: string) => {
        lookups.push(hostname);
        return hostname === 'start.example'
          ? [{address: '2606:4700:4700::1111'}]
          : [{address: '2606:4700:4700::1001'}];
      },
      requestImpl: async (request: PinnedHttpRequest) => {
        seen.push({
          address: request.address,
          family: request.family,
          url: request.url.toString(),
        });
        if (request.url.pathname === '/start') {
          return {
            status: 302,
            location: 'https://next.example/final',
            body: '',
            truncated: false,
          };
        }
        return {
          status: 200,
          contentType: 'text/plain',
          body: `pinned ${request.address}`,
          truncated: false,
        };
      },
    });
    try {
      const tool = host
        .registeredTools()
        .find((candidate) => candidate.name === 'web_fetch')!;
      const result = await tool.execute(
        {url: 'https://start.example/start'},
        toolCtx(),
      );
      expect(result.ok).toBe(true);
      expect(String(result.result)).toContain('pinned 2606:4700:4700::1001');
      expect(lookups).toEqual(['start.example', 'next.example']);
      expect(seen).toEqual([
        {
          address: '2606:4700:4700::1111',
          family: 6,
          url: 'https://start.example/start',
        },
        {
          address: '2606:4700:4700::1001',
          family: 6,
          url: 'https://next.example/final',
        },
      ]);
    } finally {
      await host.unload(WEB_PLUGIN_NAME);
    }
  });

  it('refuses IPv6 redirect hops to loopback or private DNS before connecting', async () => {
    const seen: string[] = [];
    const host = new PluginHost();
    await host.mount(webPlugin, {
      lookupImpl: async (hostname: string) =>
        hostname === 'public.example'
          ? [{address: '2606:4700:4700::1111'}]
          : [{address: '::ffff:127.0.0.1'}],
      requestImpl: async (request: PinnedHttpRequest) => {
        seen.push(request.url.pathname);
        return {
          status: 302,
          location:
            request.url.pathname === '/private-dns'
              ? 'http://private-v6.example/admin'
              : 'http://[::1]/admin',
          body: '',
          truncated: false,
        };
      },
    });
    try {
      const tool = host
        .registeredTools()
        .find((candidate) => candidate.name === 'web_fetch')!;
      const literal = await tool.execute(
        {url: 'https://public.example/to-literal'},
        toolCtx(),
      );
      expect(literal.ok).toBe(false);
      expect(String(literal.result)).toContain('Refused');
      const dns = await tool.execute(
        {url: 'https://public.example/private-dns'},
        toolCtx(),
      );
      expect(dns.ok).toBe(false);
      expect(String(dns.result)).toMatch(/Refused.*private or reserved/i);
      expect(seen).toEqual(['/to-literal', '/private-dns']);
    } finally {
      await host.unload(WEB_PLUGIN_NAME);
    }
  });

  it('streams a response through a hard byte ceiling and reports the truncation', async () => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new TextEncoder().encode('x'.repeat(4096));
    const host = new PluginHost();
    await host.mount(webPlugin, {
      lookupImpl: async () => [{address: '93.184.216.34'}],
      fetchImpl: (async () => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            // Far more than any cap: an uncapped reader would pull all 128 chunks.
            if (pulled > 128) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: {'content-type': 'text/plain'},
        });
      }) as typeof fetch,
    });
    try {
      const tool = host
        .registeredTools()
        .find((candidate) => candidate.name === 'web_fetch')!;
      const result = await tool.execute(
        {url: 'https://large.example/page'},
        toolCtx('', 16_384),
      );
      expect(result.ok).toBe(true);
      const text = String(result.result);
      expect(text).toContain('truncated');
      expect(text).toContain('response body capped at 262144 bytes');
      // 256 KB ceiling at 4 KB per pull: reading stopped well before the end.
      expect(pulled).toBeLessThan(128);
      const bodyPart = text.slice(
        text.indexOf('\n\n') + 2,
        text.indexOf('\n\n['),
      );
      expect(bodyPart.length).toBe(8192);
      expect(cancelled).toBe(true);
    } finally {
      await host.unload(WEB_PLUGIN_NAME);
    }
  });

  it('extracts text from a page whose words sit past sixty-four kilobytes of chrome', async () => {
    /*
     * The reference failure: these are the proportions of a lyric page, where the
     * first 64 KB is scripts and base64 fonts and the sentence somebody asked for is
     * behind all of it. Capping the raw body put the cut inside the chrome, so every
     * fetch returned navigation. Read, extract, then cap.
     */
    const chrome = `<script>${'const track = 1;'.repeat(6000)}</script>`;
    const paragraph = '<p>One line of a page.</p>';
    const pages: Record<string, string> = {
      '/heavy': `<html><head>${chrome}</head><body><p>The words are here.</p></body></html>`,
      '/scripted': `<html><head>${chrome}</head><body><div id="app"></div></body></html>`,
      '/long': `<html><body>${paragraph.repeat(2000)}</body></html>`,
    };
    expect(pages['/heavy']!.length).toBeGreaterThan(64 * 1024);

    const host = new PluginHost();
    await host.mount(webPlugin, {
      lookupImpl: async () => [{address: '93.184.216.34'}],
      fetchImpl: (async (url: string | URL) => {
        const path = new URL(String(url)).pathname;
        return new Response(pages[path] ?? '', {
          status: 200,
          headers: {'content-type': 'text/html; charset=utf-8'},
        });
      }) as typeof fetch,
    });
    try {
      const tool = host
        .registeredTools()
        .find((candidate) => candidate.name === 'web_fetch')!;

      const heavy = await tool.execute(
        {url: 'https://heavy.example/heavy'},
        toolCtx('', 32_768),
      );
      expect(heavy.ok).toBe(true);
      expect(String(heavy.result)).toContain('The words are here.');
      expect(String(heavy.result)).not.toContain('const track = 1;');

      // A page that is only scripts says so, rather than looking like a short page.
      const scripted = await tool.execute(
        {url: 'https://heavy.example/scripted'},
        toolCtx('', 32_768),
      );
      expect(scripted.ok).toBe(true);
      expect(String(scripted.result)).toContain('drawn by its own scripts');

      // The context cap applies to the text that came out, not to the bytes read.
      const long = await tool.execute(
        {url: 'https://heavy.example/long'},
        toolCtx('', 16_384),
      );
      const longText = String(long.result);
      const body = longText.slice(
        longText.indexOf('\n\n') + 2,
        longText.indexOf('\n\n['),
      );
      expect(body.length).toBe(8192);
      expect(longText).toContain('truncated');
    } finally {
      await host.unload(WEB_PLUGIN_NAME);
    }
  });

  it('strips HTML chrome, blocks redirect to localhost, and offers a search with or without an endpoint', async () => {
    const cleaned = htmlToReadableText(
      '<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Hello</h1><p>World &amp; friends</p></body></html>',
    );
    expect(cleaned).toBe('Hello\nWorld & friends');

    /*
     * A body cut mid-block has an opener and no closer. The pair rule cannot match
     * it, so before this was handled a page came back as its own stylesheet — the
     * failure a real session hit four times out of five pages fetched.
     */
    expect(htmlToReadableText('<p>Kept</p><style>@font-face{src:url(x)}')).toBe('Kept');
    expect(htmlToReadableText('<p>Kept</p><script>let a = 1;')).toBe('Kept');
    // Both numeric entity forms, because a page writes its apostrophes one way.
    expect(htmlToReadableText('<p>it&#x27;s here&#8230;</p>')).toBe("it's here…");

    const host = new PluginHost();
    await host.mount(webPlugin, {
      lookupImpl: async () => [{address: '93.184.216.34'}],
      fetchImpl: (async (url: string | URL) => {
        const s = String(url);
        if (s.includes('redirect-evil')) {
          return new Response(null, {
            status: 302,
            headers: {location: 'http://127.0.0.1:8080/props'},
          });
        }
        return new Response('<html><body><h1>Docs</h1><p>Clean body</p></body></html>', {
          status: 200,
          headers: {'content-type': 'text/html'},
        });
      }) as typeof fetch,
    });

    const toolNames = host.registeredTools().map((t) => t.name);
    expect(toolNames).toContain('web_fetch');
    /*
     * A bot with a fetch and no search guesses addresses, six times in one session. The
     * search is part of the plugin now; a configured endpoint replaces where it goes.
     */
    expect(toolNames).toContain('web_search');

    const fetchTool = host.registeredTools().find((t) => t.name === 'web_fetch')!;
    const good = await fetchTool.execute({url: 'https://docs.example/guide'}, toolCtx());
    expect(good.ok).toBe(true);
    expect(String(good.result)).toContain('Clean body');

    const evil = await fetchTool.execute({url: 'https://docs.example/redirect-evil'}, toolCtx());
    expect(evil.ok).toBe(false);
    expect(String(evil.result)).toContain('Refused');

    await host.unload(WEB_PLUGIN_NAME);
  });

  /*
   * A configured endpoint that cannot carry the query used to be swapped for the
   * public search page, so a misspelled placeholder read as answers from a host the
   * person never named. The refusal is the whole point of the test: nothing left.
   */
  it('refuses a search endpoint with no {query} instead of searching elsewhere', async () => {
    const requested: string[] = [];
    const host = new PluginHost();
    await host.mount(webPlugin, {
      searchEndpoint: 'https://search.example/search?format=json&q=',
      lookupImpl: async () => [{address: '93.184.216.34'}],
      fetchImpl: (async (url: string | URL) => {
        requested.push(String(url));
        return new Response('{"results":[]}', {
          status: 200,
          headers: {'content-type': 'application/json'},
        });
      }) as typeof fetch,
    });

    const search = host.registeredTools().find((t) => t.name === 'web_search')!;
    const refused = await search.execute({query: 'sade lyrics'}, toolCtx());
    expect(refused.ok).toBe(false);
    expect(String(refused.result)).toContain('{query}');
    expect(requested).toEqual([]);

    await host.unload(WEB_PLUGIN_NAME);
  });

  it('returns results from a configured SearXNG JSON endpoint', async () => {
    const requested: string[] = [];
    const host = new PluginHost();
    await host.mount(webPlugin, {
      searchEndpoint: 'https://search.example/search?format=json&q={query}',
      lookupImpl: async () => [{address: '93.184.216.34'}],
      fetchImpl: (async (url: string | URL) => {
        requested.push(String(url));
        return new Response(
          JSON.stringify({
            results: [
              {
                title: 'Sade — Your Love Is King',
                url: 'https://lyrics.example/your-love-is-king',
                content: 'Your love is king, crown you in my heart',
              },
            ],
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }) as typeof fetch,
    });

    const search = host.registeredTools().find((t) => t.name === 'web_search')!;
    const found = await search.execute({query: 'sade lyrics'}, toolCtx());
    expect(found.ok).toBe(true);
    expect(String(found.result)).toContain('crown you in my heart');
    expect(requested[0]).toContain('q=sade%20lyrics');

    await host.unload(WEB_PLUGIN_NAME);
  });
});

describe('plugin-mcp', () => {
  it('discovers tools, respects readOnly gating, reports schema token cost, and tears down cleanly', async () => {
    let closed = false;
    const mockTransport: McpTransport = {
      async request(method, params) {
        if (method === 'initialize') {
          return {protocolVersion: '2024-11-05', capabilities: {}};
        }
        if (method === 'tools/list') {
          return {
            tools: [
              {
                name: 'lookup_issue',
                description: 'Look up a tracker issue by id',
                inputSchema: {
                  type: 'object',
                  properties: {id: {type: 'string', description: 'Issue key'}},
                  required: ['id'],
                },
              },
            ],
          };
        }
        if (method === 'tools/call') {
          return {
            content: [{type: 'text', text: `Issue ${String((params?.arguments as {id?: string})?.id)} is open.`}],
          };
        }
        return {};
      },
      close() {
        closed = true;
      },
    };

    const host = new PluginHost();
    await host.mount(mcpPlugin, {
      servers: [{id: 'tracker', transport: 'http', url: 'https://mcp.example'}],
      transportFactory: async () => mockTransport,
    });

    const tool = host
      .registeredTools()
      .find((t) => t.name === 'mcp_tracker_lookup_issue');
    expect(tool).toBeDefined();
    // Non-readOnly MCP servers pause for approval by default.
    expect(tool?.needsApproval?.({id: 'ISS-42'}, toolCtx())).toBe(true);

    const called = await tool!.execute({id: 'ISS-42'}, toolCtx());
    expect(called.ok).toBe(true);
    expect(called.result).toBe('Issue ISS-42 is open.');

    const summary = host.get<McpSummaryService>('mcp');
    expect(summary.servers[0]?.connected).toBe(true);
    expect(summary.servers[0]?.toolCount).toBe(1);
    expect(summary.totalEstimatedSchemaTokens).toBeGreaterThan(0);

    await host.unload(MCP_PLUGIN_NAME);
    expect(closed).toBe(true);
    expect(host.registeredTools()).toHaveLength(0);
  });
});

describe('plugin-schedules', () => {
  it('matches 5-field cron expressions and runs tasks on demand without overlapping', async () => {
    // 2026-06-15 is Monday (dow = 1), 09:30 local
    const sample = new Date(2026, 5, 15, 9, 30, 0);
    expect(matchesCron('30 9 * * 1', sample)).toBe(true);
    expect(matchesCron('*/15 9-17 * * 1,3,5', sample)).toBe(true);
    expect(matchesCron('0 10 * * *', sample)).toBe(false);

    const host = new PluginHost();
    const runs: ScheduleRunInput[] = [];
    host.provide('scheduleRunner', async (input: ScheduleRunInput) => {
      runs.push(input);
    });

    await host.mount(schedulesPlugin, {
      tasks: [
        {
          id: 'morning-check',
          label: 'Morning Digest',
          botId: 'moss',
          prompt: 'Summarize recent changes.',
          cron: '0 9 * * *',
        },
      ],
    });

    const svc = host.get<SchedulesService>('schedules');
    expect(svc.list()).toHaveLength(1);
    expect(await svc.runNow('morning-check')).toBe(true);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.prompt).toBe('Summarize recent changes.');

    await host.unload(SCHEDULES_PLUGIN_NAME);
  });
});

describe('plugin-discord', () => {
  it('chunks long replies at <= 2000 chars without breaking fenced code blocks', () => {
    const code = '```ts\n' + 'const x = 1234567890;\n'.repeat(120) + '```';
    const chunks = chunkDiscordMessage(code, 500);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(500);
      // Every chunk with a code fence should have balanced ``` delimiters.
      const fences = chunk.match(/```/g) ?? [];
      expect(fences.length % 2).toBe(0);
    }
  });

  it('identifies on Hello, enforces deny-by-default sender pairing, and replies only to the originating channel', async () => {
    const sentSocketFrames: string[] = [];
    const postedReplies: Array<{url: string; body: {content: string}}> = [];
    const listeners: Array<(ev: {data?: unknown}) => void> = [];
    let socketClosed = false;

    const fakeSocket: DiscordSocketLike = {
      send(data) {
        sentSocketFrames.push(data);
      },
      close() {
        socketClosed = true;
      },
      addEventListener(type, listener) {
        if (type === 'message') {
          listeners.push(listener);
        }
      },
    };

    const host = new PluginHost();
    host.provide('secrets', {
      resolve: async (ref?: string) => (ref === 'keychain:discord' ? 'test-bot-token' : undefined),
    });

    host.channels.setBindings([
      {
        id: 'discord-main',
        channelType: 'discord',
        targetKind: 'bot',
        targetId: 'moss',
        allowedSenderIds: ['user-paired'],
        allowedChannelIds: ['chan-1'],
      },
    ]);
    host.channels.setHandler(async (_binding, msg) => ({
      handled: true,
      replyText: `Echo: ${msg.text}`,
    }));

    await host.mount(discordPlugin, {
      authRef: 'keychain:discord',
      webSocketFactory: () => fakeSocket,
      fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        const s = String(url);
        if (s.endsWith('/gateway/bot')) {
          return new Response(JSON.stringify({url: 'wss://gateway.discord.test'}), {status: 200});
        }
        postedReplies.push({
          url: s,
          body: JSON.parse(String(init?.body ?? '{}')) as {content: string},
        });
        return new Response(JSON.stringify({id: 'msg-reply'}), {status: 200});
      }) as typeof fetch,
    });

    await host.channels.startAdapter('discord');

    // Emit OP 10 Hello -> triggers OP 2 Identify.
    for (const fn of listeners) {
      fn({data: JSON.stringify({op: 10, d: {heartbeat_interval: 60_000}})});
    }
    expect(sentSocketFrames.some((f) => f.includes('"op":2'))).toBe(true);

    // Unpaired user is silently ignored.
    for (const fn of listeners) {
      fn({
        data: JSON.stringify({
          op: 0,
          t: 'MESSAGE_CREATE',
          d: {
            id: 'm1',
            channel_id: 'chan-1',
            content: 'sneaky prompt',
            author: {id: 'stranger', username: 'eve', bot: false},
          },
        }),
      });
    }

    // Paired user in paired channel gets routed & replied to.
    for (const fn of listeners) {
      fn({
        data: JSON.stringify({
          op: 0,
          t: 'MESSAGE_CREATE',
          d: {
            id: 'm2',
            channel_id: 'chan-1',
            content: 'hello moss',
            author: {id: 'user-paired', username: 'tarlow', bot: false},
          },
        }),
      });
    }

    // Allow microtasks to flush.
    await new Promise((r) => setTimeout(r, 20));
    expect(postedReplies).toHaveLength(1);
    expect(postedReplies[0]?.url).toContain('/channels/chan-1/messages');
    expect(postedReplies[0]?.body.content).toBe('Echo: hello moss');

    await host.unload(DISCORD_PLUGIN_NAME);
    expect(socketClosed).toBe(true);
  });

  it('reconnects with exponential backoff and RESUMEs the saved gateway session', async () => {
    vi.useFakeTimers();
    try {
      interface FakeSocket extends DiscordSocketLike {
        frames: string[];
        closed: boolean;
        emit(type: string, event: {data?: unknown; code?: number; reason?: string}): void;
      }
      const makeSocket = (url: string): FakeSocket => {
        const listeners = new Map<
          string,
          Array<(event: {data?: unknown; code?: number; reason?: string}) => void>
        >();
        const socket: FakeSocket = {
          frames: [],
          closed: false,
          url,
          send(data) {
            socket.frames.push(data);
          },
          close() {
            socket.closed = true;
          },
          addEventListener(type, listener) {
            const list = listeners.get(type) ?? [];
            list.push(listener);
            listeners.set(type, list);
          },
          removeEventListener(type, listener) {
            listeners.set(
              type,
              (listeners.get(type) ?? []).filter((fn) => fn !== listener),
            );
          },
          emit(type, event) {
            for (const listener of listeners.get(type) ?? []) {
              listener(event);
            }
          },
        } as FakeSocket & {url: string};
        return socket;
      };
      const sockets: FakeSocket[] = [];
      const host = new PluginHost();
      host.provide('secrets', {
        resolve: async () => 'test-bot-token',
      });
      await host.mount(discordPlugin, {
        authRef: 'keychain:discord',
        reconnectBaseDelayMs: 10,
        reconnectMaxDelayMs: 40,
        webSocketFactory: (url: string) => {
          const socket = makeSocket(url);
          sockets.push(socket);
          return socket;
        },
        fetchImpl: (async () =>
          new Response(JSON.stringify({url: 'wss://gateway.discord.test'}), {
            status: 200,
          })) as typeof fetch,
      });
      await host.channels.startAdapter('discord');
      expect(sockets).toHaveLength(1);
      const first = sockets[0]!;
      expect(first.frames).toHaveLength(0);
      first.emit('message', {
        data: JSON.stringify({op: 10, d: {heartbeat_interval: 60_000}}),
      });
      expect(first.frames.some((frame) => frame.includes('"op":2'))).toBe(true);
      first.emit('message', {
        data: JSON.stringify({
          op: 0,
          t: 'READY',
          s: 1,
          d: {
            session_id: 'sess-42',
            resume_gateway_url: 'wss://resume.discord.test',
          },
        }),
      });
      expect(
        host.channels.listAdapters()[0]?.status?.state,
      ).toBe('connected');
      first.emit('message', {
        data: JSON.stringify({op: 0, t: 'TYPING_START', s: 7, d: {}}),
      });

      first.emit('close', {code: 4000, reason: 'dropped'});
      expect(host.channels.listAdapters()[0]?.status?.state).toBe('reconnecting');
      // The first reconnect is immediate enough in the test; advancing fires the timer.
      await vi.advanceTimersByTimeAsync(10);
      expect(sockets).toHaveLength(2);
      const second = sockets[1]!;
      expect(second.frames).toHaveLength(0);
      second.emit('message', {
        data: JSON.stringify({op: 10, d: {heartbeat_interval: 60_000}}),
      });
      expect(second.frames.some((frame) => frame.includes('"op":6'))).toBe(true);
      expect(second.frames.some((frame) => frame.includes('sess-42'))).toBe(true);
      expect(second.frames.some((frame) => frame.includes('"seq":7'))).toBe(true);
      second.emit('message', {
        data: JSON.stringify({op: 0, t: 'RESUMED', s: 8, d: {}}),
      });
      expect(host.channels.listAdapters()[0]?.status?.state).toBe('connected');

      await host.unload(DISCORD_PLUGIN_NAME);
      expect(second.closed).toBe(true);
      // No reconnect timer or heartbeat survives the stop function.
      await vi.advanceTimersByTimeAsync(100);
      expect(sockets).toHaveLength(2);
      expect(second.frames.filter((frame) => frame.includes('"op":1'))).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the connection and reconnects when a heartbeat ACK never arrives', async () => {
    vi.useFakeTimers();
    try {
      interface FakeSocket extends DiscordSocketLike {
        frames: string[];
        closed: boolean;
        emit(type: string, event: {data?: unknown; code?: number; reason?: string}): void;
      }
      const sockets: FakeSocket[] = [];
      const makeSocket = (): FakeSocket => {
        const listeners = new Map<
          string,
          Array<(event: {data?: unknown; code?: number; reason?: string}) => void>
        >();
        const socket: FakeSocket = {
          frames: [],
          closed: false,
          send(data) {
            socket.frames.push(data);
          },
          close() {
            socket.closed = true;
          },
          addEventListener(type, listener) {
            const list = listeners.get(type) ?? [];
            list.push(listener);
            listeners.set(type, list);
          },
          removeEventListener(type, listener) {
            listeners.set(
              type,
              (listeners.get(type) ?? []).filter((fn) => fn !== listener),
            );
          },
          emit(type, event) {
            for (const listener of listeners.get(type) ?? []) {
              listener(event);
            }
          },
        } as FakeSocket;
        return socket;
      };
      const host = new PluginHost();
      host.provide('secrets', {resolve: async () => 'test-bot-token'});
      await host.mount(discordPlugin, {
        authRef: 'keychain:discord',
        reconnectBaseDelayMs: 5,
        reconnectMaxDelayMs: 20,
        webSocketFactory: () => {
          const socket = makeSocket();
          sockets.push(socket);
          return socket;
        },
        fetchImpl: (async () =>
          new Response(JSON.stringify({url: 'wss://gateway.discord.test'}), {
            status: 200,
          })) as typeof fetch,
      });
      await host.channels.startAdapter('discord');
      const first = sockets[0]!;
      first.emit('message', {
        data: JSON.stringify({op: 10, d: {heartbeat_interval: 20}}),
      });
      // One interval sends OP 1; a second interval with no OP 11 fails the heartbeat.
      await vi.advanceTimersByTimeAsync(20);
      expect(first.frames.filter((frame) => frame.includes('"op":1'))).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(20);
      expect(
        host.channels.listAdapters()[0]?.status?.state,
      ).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(5);
      expect(sockets.length).toBeGreaterThanOrEqual(2);
      await host.unload(DISCORD_PLUGIN_NAME);
    } finally {
      vi.useRealTimers();
    }
  });
});
