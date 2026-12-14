/**
 * First-party `plugin-discord`: lightweight Discord Bot Gateway & REST bridge.
 *
 * Opt-in only (`defaultEnabled: false`). Built directly on Node's native `WebSocket`
 * and `fetch` — zero external SDK dependencies. Registers through the Cordis-inspired
 * `ChannelAdapter` seam (`ctx.registerChannel`), resolves its bot token strictly via
 * the `secrets` service (`env:DISCORD_BOT_TOKEN` or `keychain:discord`), enforces
 * deny-by-default sender/channel pairing via `ChannelRegistry`, chunks replies cleanly
 * at 2,000 characters without breaking fenced code blocks, and replies only to the
 * originating Discord channel or thread.
 */
import type {ChannelAdapter, ChannelRuntime} from '../channels.js';
import type {MossPlugin} from '../kernel.js';
import type {SecretResolverService} from './mcp-plugin.js';

export const DISCORD_PLUGIN_NAME = 'plugin-discord';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DISCORD_MAX_CHARS = 2000;
/** GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15) */
const DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

export interface DiscordSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: {data?: unknown}) => void): void;
}

export interface DiscordPluginConfig {
  /** Secret reference for the Discord Bot token (defaults to `env:DISCORD_BOT_TOKEN`). */
  authRef?: string;
  /** Optional custom API base URL (for tests). */
  apiBase?: string;
  /** Optional custom fetch (for tests). */
  fetchImpl?: typeof fetch;
  /** Optional custom WebSocket factory (for tests). */
  webSocketFactory?: (url: string) => DiscordSocketLike;
}

/**
 * Splits a Markdown reply into Discord-safe chunks (<= 2,000 characters) at paragraph
 * or line boundaries, closing and reopening triple-backtick code fences across chunks.
 */
export function chunkDiscordMessage(
  text: string,
  maxLen = DISCORD_MAX_CHARS,
): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return [];
  }
  if (trimmed.length <= maxLen) {
    return [trimmed];
  }

  const lines = trimmed.split('\n');
  const chunks: string[] = [];
  let current = '';
  let openFence: string | undefined;

  const flush = (): void => {
    if (current.trim().length === 0) {
      return;
    }
    const closing = openFence !== undefined ? '\n```' : '';
    chunks.push((current + closing).trimEnd());
    current = openFence !== undefined ? `${openFence}\n` : '';
  };

  for (const rawLine of lines) {
    // Handle a single line longer than maxLen gracefully by hard-splitting.
    const lineParts: string[] = [];
    const safeBudget = Math.max(64, maxLen - 16);
    if (rawLine.length > safeBudget) {
      for (let i = 0; i < rawLine.length; i += safeBudget) {
        lineParts.push(rawLine.slice(i, i + safeBudget));
      }
    } else {
      lineParts.push(rawLine);
    }

    for (const line of lineParts) {
      const fenceMatch = /^```([^\s`]*)/.exec(line.trim());
      const reserve = openFence !== undefined ? 4 : 0; // room for closing ```
      const next = current.length === 0 ? line : `${current}\n${line}`;
      if (next.length + reserve > maxLen && current.length > 0) {
        flush();
      }
      current = current.length === 0 ? line : `${current}\n${line}`;

      if (fenceMatch !== null) {
        openFence = openFence === undefined ? line.trim() : undefined;
      }
    }
  }

  if (current.trim().length > 0) {
    const closing = openFence !== undefined ? '\n```' : '';
    chunks.push((current + closing).trimEnd());
  }

  return chunks;
}

interface DiscordMessageCreateData {
  id?: string;
  channel_id?: string;
  content?: string;
  author?: {id?: string; username?: string; bot?: boolean};
}

interface DiscordGatewayPayload {
  op: number;
  t?: string | null;
  s?: number | null;
  d?: unknown;
}

async function sendDiscordReply(input: {
  apiBase: string;
  token: string;
  channelId: string;
  replyToMessageId?: string;
  text: string;
  fetchImpl: typeof fetch;
}): Promise<void> {
  const chunks = chunkDiscordMessage(input.text);
  for (let i = 0; i < chunks.length; i += 1) {
    const body: Record<string, unknown> = {
      content: chunks[i],
      allowed_mentions: {parse: []},
    };
    if (i === 0 && input.replyToMessageId !== undefined) {
      body.message_reference = {
        message_id: input.replyToMessageId,
        fail_if_not_exists: false,
      };
    }
    const res = await input.fetchImpl(
      `${input.apiBase}/channels/${encodeURIComponent(input.channelId)}/messages`,
      {
        method: 'POST',
        headers: {
          authorization: `Bot ${input.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) {
      throw new Error(`Discord send failed (${String(res.status)}).`);
    }
  }
}

export function createDiscordAdapter(input: {
  resolveToken: () => Promise<string | undefined>;
  config: DiscordPluginConfig;
}): ChannelAdapter {
  const apiBase = (input.config.apiBase ?? DISCORD_API_BASE).replace(/\/+$/, '');
  const fetchImpl = input.config.fetchImpl ?? fetch;

  return {
    type: 'discord',
    label: 'Discord',

    async start(runtime: ChannelRuntime) {
      const token = await input.resolveToken();
      if (token === undefined || token.trim().length === 0) {
        throw new Error(
          `Discord bot token is not configured (checked "${input.config.authRef ?? 'env:DISCORD_BOT_TOKEN'}").`,
        );
      }

      const gwRes = await fetchImpl(`${apiBase}/gateway/bot`, {
        headers: {authorization: `Bot ${token}`},
      });
      if (!gwRes.ok) {
        throw new Error(`Discord gateway lookup failed (HTTP ${String(gwRes.status)}).`);
      }
      const gwData = (await gwRes.json()) as {url?: string};
      const wsBase = gwData.url ?? 'wss://gateway.discord.gg';
      const wsUrl = `${wsBase.replace(/\/+$/, '')}/?v=10&encoding=json`;

      const socket: DiscordSocketLike =
        input.config.webSocketFactory !== undefined
          ? input.config.webSocketFactory(wsUrl)
          : (new WebSocket(wsUrl) as unknown as DiscordSocketLike);

      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let lastSeq: number | null = null;
      let closed = false;

      const handleMessageCreate = async (msg: DiscordMessageCreateData): Promise<void> => {
        if (msg.author?.bot === true) {
          return;
        }
        const channelId = msg.channel_id;
        const senderId = msg.author?.id;
        const content = msg.content?.trim() ?? '';
        if (
          channelId === undefined ||
          senderId === undefined ||
          content.length === 0
        ) {
          return;
        }
        const bindings = runtime.bindingsFor('discord');
        for (const binding of bindings) {
          const result = await runtime.dispatchInbound(binding.id, {
            channelId,
            senderId,
            ...(msg.author?.username === undefined
              ? {}
              : {senderName: msg.author.username}),
            text: content,
            ...(msg.id === undefined ? {} : {messageId: msg.id}),
          });
          if (!result.handled) {
            continue;
          }
          const reply =
            result.waitingForApproval === true
              ? 'Action paused for approval: open Moss Agent on your computer to review and approve it.'
              : result.replyText;
          if (reply !== undefined && reply.trim().length > 0) {
            await sendDiscordReply({
              apiBase,
              token,
              channelId,
              ...(msg.id === undefined ? {} : {replyToMessageId: msg.id}),
              text: reply,
              fetchImpl,
            });
          }
          break;
        }
      };

      socket.addEventListener('message', (event) => {
        if (closed) {
          return;
        }
        let payload: DiscordGatewayPayload;
        try {
          payload = JSON.parse(String(event.data ?? '')) as DiscordGatewayPayload;
        } catch {
          return;
        }
        if (typeof payload.s === 'number') {
          lastSeq = payload.s;
        }

        // OP 10 Hello: start heartbeat + send OP 2 Identify.
        if (payload.op === 10) {
          const interval =
            (payload.d as {heartbeat_interval?: number} | undefined)
              ?.heartbeat_interval ?? 41_250;
          if (heartbeatTimer !== undefined) {
            clearInterval(heartbeatTimer);
          }
          heartbeatTimer = setInterval(() => {
            if (!closed) {
              socket.send(JSON.stringify({op: 1, d: lastSeq}));
            }
          }, interval);
          heartbeatTimer.unref?.();

          socket.send(
            JSON.stringify({
              op: 2,
              d: {
                token,
                intents: DISCORD_INTENTS,
                properties: {
                  os: process.platform,
                  browser: 'moss-agent',
                  device: 'moss-agent',
                },
              },
            }),
          );
          return;
        }

        // OP 1 Heartbeat request: reply immediately.
        if (payload.op === 1) {
          socket.send(JSON.stringify({op: 1, d: lastSeq}));
          return;
        }

        // OP 0 Dispatch: MESSAGE_CREATE
        if (payload.op === 0 && payload.t === 'MESSAGE_CREATE') {
          void handleMessageCreate((payload.d ?? {}) as DiscordMessageCreateData).catch(
            () => undefined,
          );
        }
      });

      return () => {
        closed = true;
        if (heartbeatTimer !== undefined) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        try {
          socket.close(1000, 'Moss Agent shutting down');
        } catch {
          // Ignore already closed socket.
        }
      };
    },
  };
}

export const discordPlugin: MossPlugin<DiscordPluginConfig> = {
  name: DISCORD_PLUGIN_NAME,
  version: '1.0.0',
  description:
    'Bridges paired Discord DMs or channels to a Moss Bot or Team Room via native WebSocket and Secret Vault token resolution (deny-by-default sender allowlist).',

  apply(ctx, config) {
    const cfg: DiscordPluginConfig = config ?? {};
    const authRef = cfg.authRef ?? 'env:DISCORD_BOT_TOKEN';
    const secrets = ctx.has('secrets')
      ? ctx.get<SecretResolverService>('secrets')
      : undefined;

    const adapter = createDiscordAdapter({
      resolveToken: async () => {
        if (secrets !== undefined) {
          return secrets.resolve(authRef);
        }
        if (authRef.startsWith('env:')) {
          return process.env[authRef.slice('env:'.length)];
        }
        return undefined;
      },
      config: cfg,
    });

    ctx.registerChannel(adapter);
  },
};
