import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';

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
  webPlugin,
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

  it('registers an always-gated run_command tool confined to the Space with output caps and timeout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'moss-shell-'));
    const host = new PluginHost();
    try {
      await host.mount(shellPlugin, {});
      const tool = host.registeredTools().find((t) => t.name === 'run_command');
      expect(tool).toBeDefined();
      expect(tool?.needsApproval?.({command: 'pwd'}, toolCtx(dir))).toBe(true);

      const gate = await describeGate(tool!, {command: 'echo hi', timeoutSeconds: 10}, dir);
      expect(gate.hint).toContain('shell command');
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

  it('strips HTML chrome, blocks redirect to localhost, and only registers web_search when configured', async () => {
    const cleaned = htmlToReadableText(
      '<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Hello</h1><p>World &amp; friends</p></body></html>',
    );
    expect(cleaned).toBe('Hello\nWorld & friends');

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
    expect(toolNames).not.toContain('web_search');

    const fetchTool = host.registeredTools().find((t) => t.name === 'web_fetch')!;
    const good = await fetchTool.execute({url: 'https://docs.example/guide'}, toolCtx());
    expect(good.ok).toBe(true);
    expect(String(good.result)).toContain('Clean body');

    const evil = await fetchTool.execute({url: 'https://docs.example/redirect-evil'}, toolCtx());
    expect(evil.ok).toBe(false);
    expect(String(evil.result)).toContain('Refused');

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
});
