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
import type {
  ChannelAdapter,
  ChannelAdapterStatus,
  ChannelRuntime,
} from '../channels.js';
import type {MossPlugin} from '../kernel.js';
import type {SecretResolverService} from './mcp-plugin.js';

export const DISCORD_PLUGIN_NAME = 'plugin-discord';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DISCORD_MAX_CHARS = 2000;
/** GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15) */
const DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

export interface DiscordSocketEvent {
  data?: unknown;
  code?: number;
  reason?: string;
}

export interface DiscordSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: string,
    listener: (event: DiscordSocketEvent) => void,
  ): void;
  removeEventListener?(
    type: string,
    listener: (event: DiscordSocketEvent) => void,
  ): void;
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
  /** First reconnect delay; doubles per failed attempt (tests use a small value). */
  reconnectBaseDelayMs?: number;
  /** Ceiling on reconnect delay (default 30 seconds). */
  reconnectMaxDelayMs?: number;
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
  const reconnectBase = Math.max(
    1,
    input.config.reconnectBaseDelayMs ?? 1_000,
  );
  const reconnectMax = Math.max(
    reconnectBase,
    input.config.reconnectMaxDelayMs ?? 30_000,
  );
  let status: ChannelAdapterStatus = {state: 'stopped'};

  const setStatus = (next: ChannelAdapterStatus): void => {
    status = next;
  };

  const gatewayUrlFor = (base: string): string =>
    `${base.replace(/\/+$/, '')}/?v=10&encoding=json`;

  return {
    type: 'discord',
    label: 'Discord',
    status: () => status,

    async start(runtime: ChannelRuntime) {
      const token = await input.resolveToken();
      if (token === undefined || token.trim().length === 0) {
        throw new Error(
          `Discord bot token is not configured (checked "${input.config.authRef ?? 'env:DISCORD_BOT_TOKEN'}").`,
        );
      }

      const fetchGatewayBase = async (): Promise<string> => {
        const gwRes = await fetchImpl(`${apiBase}/gateway/bot`, {
          headers: {authorization: `Bot ${token}`},
        });
        if (!gwRes.ok) {
          throw new Error(
            `Discord gateway lookup failed (HTTP ${String(gwRes.status)}).`,
          );
        }
        const gwData = (await gwRes.json()) as {url?: string};
        return gwData.url ?? 'wss://gateway.discord.gg';
      };

      let gatewayBase: string;
      try {
        gatewayBase = await fetchGatewayBase();
      } catch (error) {
        setStatus({
          state: 'error',
          lastError: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }

      let resumeGatewayBase: string | undefined;
      let sessionId: string | undefined;
      let lastSeq: number | null = null;
      let currentSocket: DiscordSocketLike | undefined;
      let socketListeners: Array<{
        type: string;
        listener: (event: DiscordSocketEvent) => void;
      }> = [];
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let awaitingAck = false;
      let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
      let reconnectAttempts = 0;
      let closed = false;

      const clearHeartbeat = (): void => {
        if (heartbeatTimer !== undefined) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        awaitingAck = false;
      };

      const detachSocket = (socket: DiscordSocketLike): void => {
        clearHeartbeat();
        for (const entry of socketListeners) {
          socket.removeEventListener?.(entry.type, entry.listener);
        }
        socketListeners = [];
        if (currentSocket === socket) {
          currentSocket = undefined;
        }
      };

      const scheduleReconnect = (reason: string): void => {
        if (closed || reconnectTimer !== undefined) {
          return;
        }
        reconnectAttempts += 1;
        const delay = Math.min(
          reconnectMax,
          reconnectBase * 2 ** (reconnectAttempts - 1),
        );
        setStatus({
          state: 'reconnecting',
          attempts: reconnectAttempts,
          lastError: reason,
        });
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          void connect().catch((error: unknown) => {
            const message =
              error instanceof Error ? error.message : String(error);
            setStatus({
              state: 'reconnecting',
              attempts: reconnectAttempts,
              lastError: message,
            });
            scheduleReconnect(message);
          });
        }, delay);
        reconnectTimer.unref?.();
      };

      const dropSocket = (
        socket: DiscordSocketLike,
        reason: string,
        closeReason: string,
      ): void => {
        if (closed || socket !== currentSocket) {
          return;
        }
        detachSocket(socket);
        try {
          socket.close(4000, closeReason);
        } catch {
          // Socket already gone.
        }
        scheduleReconnect(reason);
      };

      const sendHeartbeat = (): void => {
        const socket = currentSocket;
        if (closed || socket === undefined) {
          return;
        }
        if (awaitingAck) {
          dropSocket(
            socket,
            'Heartbeat ACK was not received from the Discord gateway.',
            'Heartbeat ACK timeout',
          );
          return;
        }
        awaitingAck = true;
        try {
          socket.send(JSON.stringify({op: 1, d: lastSeq}));
        } catch (error) {
          dropSocket(
            socket,
            `Could not send heartbeat: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'Heartbeat send failed',
          );
        }
      };

      const handleMessageCreate = async (
        msg: DiscordMessageCreateData,
      ): Promise<void> => {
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

      const handlePayload = (
        socket: DiscordSocketLike,
        payload: DiscordGatewayPayload,
      ): void => {
        if (typeof payload.s === 'number') {
          lastSeq = payload.s;
        }

        // OP 10 Hello: start heartbeat + Identify or RESUME.
        if (payload.op === 10) {
          const interval =
            (payload.d as {heartbeat_interval?: number} | undefined)
              ?.heartbeat_interval ?? 41_250;
          clearHeartbeat();
          heartbeatTimer = setInterval(sendHeartbeat, Math.max(1, interval));
          heartbeatTimer.unref?.();
          if (sessionId !== undefined && lastSeq !== null) {
            socket.send(
              JSON.stringify({
                op: 6,
                d: {token, session_id: sessionId, seq: lastSeq},
              }),
            );
          } else {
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
          }
          return;
        }

        // OP 11 Heartbeat ACK.
        if (payload.op === 11) {
          awaitingAck = false;
          return;
        }

        // OP 1 Heartbeat request: reply immediately.
        if (payload.op === 1) {
          sendHeartbeat();
          return;
        }

        // OP 7 Reconnect: drop and reconnect, resuming the session when possible.
        if (payload.op === 7) {
          dropSocket(
            socket,
            'Discord gateway requested a reconnect.',
            'Reconnect requested',
          );
          return;
        }

        // OP 9 Invalid Session: re-identify (or resume if the gateway allows it).
        if (payload.op === 9) {
          const resumable = payload.d === true;
          if (!resumable) {
            sessionId = undefined;
            lastSeq = null;
            resumeGatewayBase = undefined;
          }
          dropSocket(
            socket,
            resumable
              ? 'Discord gateway rejected the resume; retrying.'
              : 'Discord gateway reported an invalid session; starting a new one.',
            'Invalid session',
          );
          return;
        }

        // OP 0 Dispatch.
        if (payload.op === 0) {
          if (payload.t === 'READY') {
            const data = payload.d as
              | {session_id?: string; resume_gateway_url?: string}
              | undefined;
            if (typeof data?.session_id === 'string') {
              sessionId = data.session_id;
            }
            if (
              typeof data?.resume_gateway_url === 'string' &&
              data.resume_gateway_url.length > 0
            ) {
              resumeGatewayBase = data.resume_gateway_url;
            }
            reconnectAttempts = 0;
            setStatus({state: 'connected', attempts: 0});
            return;
          }
          if (payload.t === 'RESUMED') {
            reconnectAttempts = 0;
            setStatus({state: 'connected', attempts: 0});
            return;
          }
          if (payload.t === 'MESSAGE_CREATE') {
            void handleMessageCreate(
              (payload.d ?? {}) as DiscordMessageCreateData,
            ).catch(() => undefined);
          }
        }
      };

      const connect = async (): Promise<void> => {
        if (closed) {
          return;
        }
        if (currentSocket !== undefined) {
          return;
        }
        const base =
          sessionId !== undefined && lastSeq !== null
            ? (resumeGatewayBase ?? gatewayBase)
            : gatewayBase;
        if (closed) {
          return;
        }
        setStatus({
          state: 'connecting',
          ...(reconnectAttempts > 0 ? {attempts: reconnectAttempts} : {}),
        });
        const wsUrl = gatewayUrlFor(base);
        const socket: DiscordSocketLike =
          input.config.webSocketFactory !== undefined
            ? input.config.webSocketFactory(wsUrl)
            : (new WebSocket(wsUrl) as unknown as DiscordSocketLike);
        currentSocket = socket;
        socketListeners = [];

        const onMessage = (event: DiscordSocketEvent): void => {
          if (closed || socket !== currentSocket) {
            return;
          }
          let payload: DiscordGatewayPayload;
          try {
            payload = JSON.parse(String(event.data ?? '')) as DiscordGatewayPayload;
          } catch {
            return;
          }
          handlePayload(socket, payload);
        };
        const onClose = (event: DiscordSocketEvent): void => {
          if (closed || socket !== currentSocket) {
            return;
          }
          detachSocket(socket);
          scheduleReconnect(
            `Discord gateway closed (${String(event.code ?? 'no code')}${
              event.reason === undefined || event.reason.length === 0
                ? ''
                : `: ${event.reason}`
            }).`,
          );
        };
        const onError = (event: DiscordSocketEvent): void => {
          if (closed || socket !== currentSocket) {
            return;
          }
          const message =
            typeof event.data === 'string'
              ? event.data
              : event.reason ?? 'WebSocket error';
          dropSocket(socket, `Discord gateway error: ${message}`, 'Gateway error');
        };
        socketListeners = [
          {type: 'message', listener: onMessage},
          {type: 'close', listener: onClose},
          {type: 'error', listener: onError},
        ];
        for (const entry of socketListeners) {
          socket.addEventListener(entry.type, entry.listener);
        }
      };

      setStatus({state: 'connecting'});
      await connect();

      return () => {
        if (closed) {
          return;
        }
        closed = true;
        if (reconnectTimer !== undefined) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
        clearHeartbeat();
        const socket = currentSocket;
        if (socket !== undefined) {
          detachSocket(socket);
          try {
            socket.close(1000, 'Moss Agent shutting down');
          } catch {
            // Ignore already closed socket.
          }
        }
        currentSocket = undefined;
        setStatus({state: 'stopped'});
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
