/**
 * First-party `plugin-web`: safe public web fetching (`web_fetch`) and optional
 * user-configured search (`web_search`).
 *
 * Opt-in only (`defaultEnabled: false`). Enforces strict SSRF protection on every
 * request and redirect hop (blocks loopback, RFC1918 private, link-local, metadata
 * IPs, and `.local`/`.internal` hostnames after DNS resolution), strips HTML chrome
 * down to readable plain text, and caps output proportionally to the context window.
 */
import {lookup as dnsLookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {z} from 'zod';

import {failed, ok} from '../../tools/contract.js';
import {readLimitBytes} from '../../tools/limits.js';
import type {MossPlugin} from '../kernel.js';

export const WEB_PLUGIN_NAME = 'plugin-web';

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_WEB_BYTES = 32_768;
const MIN_WEB_BYTES = 2_048;

export interface WebPluginConfig {
  /**
   * Optional user-configured JSON search endpoint template containing `{query}`
   * (for example a self-hosted SearXNG URL: `https://search.example/search?format=json&q={query}`).
   * When omitted, `web_search` is not offered so the model is never handed an unconfigured tool.
   */
  searchEndpoint?: string;
  /** Optional custom fetch implementation (used in tests). */
  fetchImpl?: typeof fetch;
  /** Optional custom DNS lookup (used in tests). */
  lookupImpl?: (hostname: string) => Promise<Array<{address: string}>>;
}

/** Returns true if an IPv4 or IPv6 address belongs to a private, loopback, or link-local range. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  const family = isIP(normalized);
  if (family === 4) {
    const octets = normalized.split('.').map((n) => Number.parseInt(n, 10));
    const [a, b] = octets;
    if (a === undefined || b === undefined) {
      return true;
    }
    if (a === 0 || a === 10 || a === 127) {
      return true;
    }
    if (a === 169 && b === 254) {
      return true; // Link-local & cloud metadata (169.254.169.254)
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return true;
    }
    if (a === 192 && b === 168) {
      return true;
    }
    if (a === 100 && b >= 64 && b <= 127) {
      return true; // CGNAT / Tailscale
    }
    if (a >= 224) {
      return true; // Multicast / reserved
    }
    return false;
  }

  if (family === 6) {
    if (normalized === '::' || normalized === '::1') {
      return true;
    }
    // IPv4-mapped IPv6 (`::ffff:127.0.0.1` or `::ffff:7f00:1`)
    if (normalized.startsWith('::ffff:')) {
      const tail = normalized.slice('::ffff:'.length);
      if (isIP(tail) === 4) {
        return isPrivateOrReservedIp(tail);
      }
      return true;
    }
    // Unique local (`fc00::/7`) and link-local (`fe80::/10`)
    if (
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb') ||
      normalized.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }

  return true;
}

/** Validates a URL and all its resolved DNS addresses against SSRF / private ranges. */
export async function assertSafePublicUrl(
  rawUrl: string,
  lookupImpl?: (hostname: string) => Promise<Array<{address: string}>>,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Only http and https URLs are allowed (got "${parsed.protocol}").`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Refused private or local host "${parsed.hostname}".`);
  }
  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(`Refused private or reserved IP address "${host}".`);
    }
    return parsed;
  }
  const resolver =
    lookupImpl ??
    (async (hostname: string) => dnsLookup(hostname, {all: true, verbatim: true}));
  const records = await resolver(host);
  if (records.length === 0) {
    throw new Error(`Could not resolve hostname "${host}".`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error(
        `Refused "${host}" because it resolves to a private or reserved IP (${rec.address}).`,
      );
    }
  }
  return parsed;
}

/** Converts an HTML document into clean, compact readable text. */
export function htmlToReadableText(html: string): string {
  const withoutChrome = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|template)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?(?:p|div|section|article|main|header|footer|aside|nav|h[1-6]|li|tr|blockquote|pre|br|hr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const decoded = withoutChrome
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => {
      const n = Number.parseInt(code, 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    });

  return decoded
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

async function fetchSafe(
  rawUrl: string,
  signal: AbortSignal,
  config: WebPluginConfig,
): Promise<{url: string; contentType: string; body: string; status: number}> {
  const fetchImpl = config.fetchImpl ?? fetch;
  let current = await assertSafePublicUrl(rawUrl, config.lookupImpl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    const onParentAbort = (): void => controller.abort();
    signal.addEventListener('abort', onParentAbort, {once: true});

    try {
      const response = await fetchImpl(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': 'MossAgent/1.0 (+local)',
          accept: 'text/markdown, text/plain, text/html, application/json;q=0.9',
        },
      });

      if (
        response.status >= 300 &&
        response.status < 400 &&
        response.headers.get('location') !== null
      ) {
        if (hop === MAX_REDIRECTS) {
          throw new Error('Too many redirects.');
        }
        const nextRaw = new URL(
          response.headers.get('location') ?? '',
          current,
        ).toString();
        current = await assertSafePublicUrl(nextRaw, config.lookupImpl);
        continue;
      }

      const contentType = response.headers.get('content-type') ?? 'text/plain';
      const body = await response.text();
      return {
        url: current.toString(),
        contentType,
        body,
        status: response.status,
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onParentAbort);
    }
  }
  throw new Error('Too many redirects.');
}

export const webPlugin: MossPlugin<WebPluginConfig> = {
  name: WEB_PLUGIN_NAME,
  version: '1.0.0',
  description:
    'Adds SSRF-guarded public URL reading (`web_fetch`) with clean HTML-to-text extraction, plus optional `web_search` when a search endpoint is configured.',

  apply(ctx, config) {
    const cfg: WebPluginConfig = config ?? {};

    ctx.registerTool({
      name: 'web_fetch',
      description:
        'Fetch a public http(s) web page or text/JSON document and return clean readable text. ' +
        'Private networks, localhost, and cloud metadata addresses are blocked.',
      parameters: z.object({
        url: z.string().url().describe('The public http:// or https:// URL to fetch.'),
      }),
      execute: async (args, context) => {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        if (url.length === 0) {
          return failed('web_fetch requires a URL.');
        }
        try {
          const res = await fetchSafe(url, context.signal, cfg);
          if (res.status < 200 || res.status >= 300) {
            return failed(`HTTP ${String(res.status)} from ${res.url}`);
          }
          const cleaned = res.contentType.includes('html')
            ? htmlToReadableText(res.body)
            : res.body.trim();
          const cap = Math.max(
            MIN_WEB_BYTES,
            Math.min(MAX_WEB_BYTES, readLimitBytes(context.contextTokens)),
          );
          if (cleaned.length > cap) {
            return ok(
              `URL: ${res.url}\n\n${cleaned.slice(0, cap)}\n\n[truncated ${String(cleaned.length - cap)} characters to fit the context window]`,
            );
          }
          return ok(`URL: ${res.url}\n\n${cleaned || '(empty response)'}`);
        } catch (err) {
          return failed(
            `web_fetch refused or failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    });

    const searchEndpoint =
      typeof cfg.searchEndpoint === 'string' ? cfg.searchEndpoint.trim() : '';
    if (searchEndpoint.length > 0 && searchEndpoint.includes('{query}')) {
      ctx.registerTool({
        name: 'web_search',
        description:
          'Search the web using the configured search endpoint and return titles, URLs, and snippets.',
        parameters: z.object({
          query: z.string().min(1).max(400).describe('Search query.'),
        }),
        execute: async (args, context) => {
          const query = typeof args.query === 'string' ? args.query.trim() : '';
          if (query.length === 0) {
            return failed('web_search requires a query.');
          }
          const target = searchEndpoint.replace(
            '{query}',
            encodeURIComponent(query),
          );
          try {
            const res = await fetchSafe(target, context.signal, cfg);
            if (res.status < 200 || res.status >= 300) {
              return failed(`Search endpoint returned HTTP ${String(res.status)}.`);
            }
            const parsed = JSON.parse(res.body) as {
              results?: Array<{title?: string; url?: string; content?: string; snippet?: string}>;
            };
            const items = (parsed.results ?? []).slice(0, 6);
            if (items.length === 0) {
              return ok('No search results.');
            }
            return ok(
              items
                .map(
                  (item, idx) =>
                    `${String(idx + 1)}. ${item.title ?? '(untitled)'}\n   ${item.url ?? ''}\n   ${(item.content ?? item.snippet ?? '').slice(0, 240)}`,
                )
                .join('\n\n'),
            );
          } catch (err) {
            return failed(
              `web_search failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        },
      });
    }
  },
};
