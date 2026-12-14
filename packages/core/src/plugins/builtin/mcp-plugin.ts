/**
 * First-party `plugin-mcp`: lightweight Model Context Protocol (MCP) client bridge.
 *
 * Opt-in only (`defaultEnabled: false`). Connects to configured `stdio` or Streamable
 * `http` MCP servers using plain JSON-RPC 2.0 (zero external SDK dependencies), discovers
 * each server's tools via `tools/list`, and registers them as first-class Moss tools
 * (`mcp_<server>_<tool>`). Tools run through the standard Permission Policy Engine
 * (gated by default unless the server is marked `readOnly: true`), and the plugin
 * estimates schema token overhead so small local windows stay visible.
 */
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {z} from 'zod';

import {estimateTokens} from '../../context/compact.js';
import {failed, ok} from '../../tools/contract.js';
import {readLimitBytes} from '../../tools/limits.js';
import type {MossPlugin} from '../kernel.js';
import {sanitizeShellEnv} from './shell-plugin.js';

export const MCP_PLUGIN_NAME = 'plugin-mcp';

export interface McpServerConfig {
  id: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  /** Optional secret reference (`env:VAR` or `keychain:<name>`) sent as Bearer token over HTTP. */
  authRef?: string;
  /** If true, tools from this server are treated as read-only (no approval card). Defaults to false. */
  readOnly?: boolean;
  enabled?: boolean;
}

export interface SecretResolverService {
  resolve(ref: string | undefined): Promise<string | undefined>;
}

export interface McpPluginConfig {
  servers?: McpServerConfig[];
  /** Injectable transport factory for unit testing without spawning external servers. */
  transportFactory?: (server: McpServerConfig) => Promise<McpTransport>;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpTransport {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  notify?(method: string, params?: Record<string, unknown>): Promise<void> | void;
  close(): Promise<void> | void;
}

export interface McpSummaryService {
  servers: Array<{
    id: string;
    connected: boolean;
    toolCount: number;
    estimatedSchemaTokens: number;
    error?: string;
  }>;
  totalEstimatedSchemaTokens: number;
}

const REQUEST_TIMEOUT_MS = 15_000;

/** Lightweight newline-delimited JSON-RPC 2.0 over stdio transport. */
export function createStdioMcpTransport(server: McpServerConfig): McpTransport {
  if (server.command === undefined || server.command.trim().length === 0) {
    throw new Error(`MCP stdio server "${server.id}" is missing a command.`);
  }
  const child: ChildProcessWithoutNullStreams = spawn(
    server.command,
    server.args ?? [],
    {
      env: sanitizeShellEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let nextId = 1;
  let buffer = '';
  const pending = new Map<
    number,
    {resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>}
  >();

  const failAll = (err: Error): void => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line.length > 0) {
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            result?: unknown;
            error?: {message?: string; code?: number};
          };
          if (typeof msg.id === 'number') {
            const entry = pending.get(msg.id);
            if (entry !== undefined) {
              clearTimeout(entry.timer);
              pending.delete(msg.id);
              if (msg.error !== undefined) {
                entry.reject(new Error(msg.error.message ?? `JSON-RPC error ${String(msg.error.code ?? '')}`));
              } else {
                entry.resolve(msg.result);
              }
            }
          }
        } catch {
          // Ignore non-JSON log lines emitted by noisy MCP servers.
        }
      }
      nl = buffer.indexOf('\n');
    }
  });

  child.on('error', (err) => failAll(err));
  child.on('close', (code) =>
    failAll(new Error(`MCP server "${server.id}" exited (${String(code ?? 'closed')}).`)),
  );

  return {
    request(method, params) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP request "${method}" timed out.`));
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, {resolve, reject, timer});
        const payload = JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          ...(params === undefined ? {} : {params}),
        });
        child.stdin.write(`${payload}\n`);
      });
    },
    notify(method, params) {
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        method,
        ...(params === undefined ? {} : {params}),
      });
      child.stdin.write(`${payload}\n`);
    },
    close() {
      failAll(new Error(`MCP server "${server.id}" closed.`));
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already closed process.
      }
    },
  };
}

/** Lightweight Streamable HTTP JSON-RPC 2.0 MCP transport. */
export function createHttpMcpTransport(
  server: McpServerConfig,
  bearerToken?: string,
  fetchImpl: typeof fetch = fetch,
): McpTransport {
  if (server.url === undefined || server.url.trim().length === 0) {
    throw new Error(`MCP http server "${server.id}" is missing a url.`);
  }
  const endpoint = server.url.trim();
  let nextId = 1;
  let sessionHeader: string | undefined;

  return {
    async request(method, params) {
      const id = nextId++;
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      if (bearerToken !== undefined && bearerToken.length > 0) {
        headers.authorization = `Bearer ${bearerToken}`;
      }
      if (sessionHeader !== undefined) {
        headers['mcp-session-id'] = sessionHeader;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            ...(params === undefined ? {} : {params}),
          }),
        });
        const sid = response.headers.get('mcp-session-id');
        if (sid !== null && sid.length > 0) {
          sessionHeader = sid;
        }
        if (!response.ok) {
          throw new Error(`MCP HTTP ${String(response.status)} from ${endpoint}`);
        }
        const text = await response.text();
        // Handle plain JSON or minimal SSE `data: {...}` single-event response.
        const jsonText = text.startsWith('data:')
          ? text
              .split('\n')
              .find((l) => l.startsWith('data:'))
              ?.slice('data:'.length)
              .trim() ?? '{}'
          : text;
        const parsed = JSON.parse(jsonText) as {
          result?: unknown;
          error?: {message?: string; code?: number};
        };
        if (parsed.error !== undefined) {
          throw new Error(
            parsed.error.message ?? `MCP JSON-RPC error ${String(parsed.error.code ?? '')}`,
          );
        }
        return parsed.result;
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      // Stateless HTTP transport; nothing persistent to tear down.
    },
  };
}

function safeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_');
}

/** Builds a lightweight Zod schema from a flat MCP JSON Schema `properties` block. */
function zodFromInputSchema(
  schema: Record<string, unknown> | undefined,
): z.ZodObject<z.ZodRawShape> {
  const properties =
    schema !== undefined &&
    typeof schema.properties === 'object' &&
    schema.properties !== null
      ? (schema.properties as Record<string, {type?: string; description?: string}>)
      : undefined;
  const required = new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((x): x is string => typeof x === 'string')
      : [],
  );
  if (properties === undefined || Object.keys(properties).length === 0) {
    return z.object({}).passthrough();
  }
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, prop] of Object.entries(properties)) {
    let field: z.ZodTypeAny;
    switch (prop?.type) {
      case 'string':
        field = z.string();
        break;
      case 'number':
      case 'integer':
        field = z.number();
        break;
      case 'boolean':
        field = z.boolean();
        break;
      case 'array':
        field = z.array(z.unknown());
        break;
      case 'object':
        field = z.record(z.string(), z.unknown());
        break;
      default:
        field = z.unknown();
        break;
    }
    if (typeof prop?.description === 'string' && prop.description.length > 0) {
      field = field.describe(prop.description);
    }
    shape[key] = required.has(key) ? field : field.optional();
  }
  return z.object(shape).passthrough();
}

function formatMcpCallResult(result: unknown): {ok: boolean; text: string} {
  if (typeof result !== 'object' || result === null) {
    return {ok: true, text: String(result ?? '(empty)')};
  }
  const obj = result as {
    isError?: boolean;
    content?: Array<{type?: string; text?: string}>;
  };
  const parts = Array.isArray(obj.content)
    ? obj.content
        .map((c) => (typeof c.text === 'string' ? c.text : JSON.stringify(c)))
        .filter((s) => s.length > 0)
    : [JSON.stringify(result)];
  const text = parts.join('\n').trim() || '(no output)';
  return {ok: obj.isError !== true, text};
}

export const mcpPlugin: MossPlugin<McpPluginConfig> = {
  name: MCP_PLUGIN_NAME,
  version: '1.0.0',
  description:
    'Connects optional stdio or Streamable HTTP MCP servers as Moss tools, gated by default and reporting estimated schema token cost.',

  async apply(ctx, config) {
    const servers = (config?.servers ?? []).filter((s) => s.enabled !== false);
    const secrets = ctx.has('secrets')
      ? ctx.get<SecretResolverService>('secrets')
      : undefined;

    const summary: McpSummaryService = {
      servers: [],
      totalEstimatedSchemaTokens: 0,
    };

    for (const server of servers) {
      try {
        let transport: McpTransport;
        if (config?.transportFactory !== undefined) {
          transport = await config.transportFactory(server);
        } else if (server.transport === 'stdio') {
          transport = createStdioMcpTransport(server);
        } else {
          const token =
            server.authRef !== undefined && secrets !== undefined
              ? await secrets.resolve(server.authRef)
              : undefined;
          transport = createHttpMcpTransport(server, token);
        }

        ctx.effect(() => transport.close());

        await transport.request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: {name: 'moss-agent', version: '1.0.0'},
        });
        await transport.notify?.('notifications/initialized');

        const listRes = (await transport.request('tools/list')) as {
          tools?: McpToolDescriptor[];
        };
        const discovered = Array.isArray(listRes?.tools) ? listRes.tools : [];
        let serverTokens = 0;

        for (const remote of discovered) {
          if (typeof remote.name !== 'string' || remote.name.length === 0) {
            continue;
          }
          const toolName = `mcp_${safeId(server.id)}_${safeId(remote.name)}`;
          const description =
            `[MCP ${server.id}] ${remote.description ?? remote.name}`;
          serverTokens += estimateTokens(
            toolName + description + JSON.stringify(remote.inputSchema ?? {}),
          );

          ctx.registerTool({
            name: toolName,
            description,
            parameters: zodFromInputSchema(remote.inputSchema),
            ...(server.readOnly === true ? {} : {needsApproval: () => true}),
            execute: async (args, context) => {
              try {
                const raw = await transport.request('tools/call', {
                  name: remote.name,
                  arguments: args,
                });
                const formatted = formatMcpCallResult(raw);
                const cap = Math.max(
                  2048,
                  Math.min(32_768, readLimitBytes(context.contextTokens)),
                );
                const text =
                  formatted.text.length > cap
                    ? `${formatted.text.slice(0, cap)}\n[truncated ${String(formatted.text.length - cap)} characters]`
                    : formatted.text;
                return formatted.ok ? ok(text) : failed(text);
              } catch (err) {
                return failed(
                  `MCP call "${toolName}" failed: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            },
          });
        }

        summary.servers.push({
          id: server.id,
          connected: true,
          toolCount: discovered.length,
          estimatedSchemaTokens: serverTokens,
        });
        summary.totalEstimatedSchemaTokens += serverTokens;
      } catch (err) {
        summary.servers.push({
          id: server.id,
          connected: false,
          toolCount: 0,
          estimatedSchemaTokens: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    ctx.provide('mcp', summary);
  },
};
