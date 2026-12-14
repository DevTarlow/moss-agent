/**
 * First-party `plugin-web`: safe public web fetching (`web_fetch`) and optional
 * user-configured search (`web_search`).
 *
 * Opt-in only (`defaultEnabled: false`). Enforces strict SSRF protection on every
 * request and redirect hop (blocks loopback, RFC1918 private, link-local, metadata
 * IPs, and `.local`/`.internal` hostnames after DNS resolution), pins the vetted
 * IP for the actual connection so a second DNS answer cannot rebind it, strips HTML
 * chrome down to readable plain text, and streams response bodies through a hard
 * byte ceiling.
 */
import {lookup as dnsLookup} from 'node:dns/promises';
import {request as httpRequest} from 'node:http';
import type {IncomingMessage} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {isIP} from 'node:net';
import type {LookupFunction} from 'node:net';
import {z} from 'zod';

import {failed, ok} from '../../tools/contract.js';
import {readLimitBytes} from '../../tools/limits.js';
import type {MossPlugin} from '../kernel.js';

export const WEB_PLUGIN_NAME = 'plugin-web';

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_WEB_BYTES = 32_768;
const MIN_WEB_BYTES = 2_048;
/** Absolute ceiling on anything one request will read, even for search JSON. */
const MAX_RESPONSE_BYTES = 256 * 1024;

/** One request whose hostname was resolved and vetted before connecting. */
export interface PinnedHttpRequest {
  url: URL;
  address: string;
  family: number;
  signal: AbortSignal;
  maxBytes: number;
}

/** Raw response from a pinned transfer, before HTML cleanup or character capping. */
export interface PinnedHttpResponse {
  status: number;
  location?: string;
  contentType?: string;
  body: string;
  truncated: boolean;
}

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
  /** Optional custom pinned-request implementation (used in tests). */
  requestImpl?: (request: PinnedHttpRequest) => Promise<PinnedHttpResponse>;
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

interface ResolvedPublicTarget {
  url: URL;
  /** Hostname without IPv6 brackets, for the socket connection. */
  hostname: string;
  address: string;
  family: number;
}

/**
 * Validates a URL, resolves its hostname once, and returns the single vetted
 * address the connection must use. Every redirect hop goes through this again.
 */
async function resolvePublicTarget(
  rawUrl: string,
  lookupImpl?: (hostname: string) => Promise<Array<{address: string}>>,
): Promise<ResolvedPublicTarget> {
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
  const literalFamily = isIP(host);
  if (literalFamily !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(`Refused private or reserved IP address "${host}".`);
    }
    return {url: parsed, hostname: host, address: host, family: literalFamily};
  }
  const resolver =
    lookupImpl ??
    (async (hostname: string) => dnsLookup(hostname, {all: true, verbatim: true}));
  /*
   * One lookup, one vetted address. The caller passes this address to the socket's
   * lookup hook, so the hostname is never resolved a second time between the check
   * and the connection — the TOCTOU window DNS rebinding needs.
   */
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
  const chosen = records[0];
  if (chosen === undefined) {
    throw new Error(`Could not resolve hostname "${host}".`);
  }
  const family = isIP(chosen.address);
  if (family !== 4 && family !== 6) {
    throw new Error(`Could not resolve hostname "${host}" to an IP address.`);
  }
  return {url: parsed, hostname: host, address: chosen.address, family};
}

/** Validates a URL and all its resolved DNS addresses against SSRF / private ranges. */
export async function assertSafePublicUrl(
  rawUrl: string,
  lookupImpl?: (hostname: string) => Promise<Array<{address: string}>>,
): Promise<URL> {
  return (await resolvePublicTarget(rawUrl, lookupImpl)).url;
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

/** Reads a fetch Response body incrementally and stops at `maxBytes`. */
async function readCappedResponse(
  response: Response,
  maxBytes: number,
): Promise<{body: string; truncated: boolean}> {
  if (response.body === null || response.body === undefined) {
    const text = await response.text();
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > maxBytes) {
      return {
        body: bytes.subarray(0, maxBytes).toString('utf8'),
        truncated: true,
      };
    }
    return {body: text, truncated: false};
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined || value.byteLength === 0) {
        continue;
      }
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      if (value.byteLength <= remaining) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return {
    body: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'),
    truncated,
  };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

/**
 * Performs one HTTP(S) request using the pre-vetted address.
 *
 * `lookup` returns the pinned IP directly, so Node never consults DNS again. The
 * request URL still supplies the Host header and TLS servername, keeping virtual
 * hosting and certificate checks tied to the name the person asked for.
 */
function requestPinned(
  target: ResolvedPublicTarget,
  signal: AbortSignal,
  maxBytes: number,
): Promise<PinnedHttpResponse> {
  return new Promise((resolve, reject) => {
    const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all === true) {
        callback(null, [{address: target.address, family: target.family}]);
      } else {
        callback(null, target.address, target.family);
      }
    };
    const requestFn =
      target.url.protocol === 'https:' ? httpsRequest : httpRequest;
    const options = {
      protocol: target.url.protocol,
      hostname: target.hostname,
      ...(target.url.port.length > 0 ? {port: Number(target.url.port)} : {}),
      path: `${target.url.pathname}${target.url.search}`,
      method: 'GET',
      headers: {
        host: target.url.host,
        'user-agent': 'MossAgent/1.0 (+local)',
        accept:
          'text/markdown, text/plain, text/html, application/json;q=0.9',
      },
      lookup: pinnedLookup,
      signal,
      ...(target.url.protocol === 'https:' && isIP(target.hostname) === 0
        ? {servername: target.hostname}
        : {}),
    };
    let settled = false;
    const req = requestFn(options, (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      const location = headerValue(res.headers.location);
      const contentType = headerValue(res.headers['content-type']);
      if (status >= 300 && status < 400 && location !== undefined) {
        // Redirect bodies are never read; drain and let the next hop re-vet.
        res.resume();
        settled = true;
        resolve({
          status,
          location,
          ...(contentType === undefined ? {} : {contentType}),
          body: '',
          truncated: false,
        });
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve({
          status,
          ...(location === undefined ? {} : {location}),
          ...(contentType === undefined ? {} : {contentType}),
          body: Buffer.concat(chunks).toString('utf8'),
          truncated,
        });
      };
      res.on('data', (chunk: Buffer | string) => {
        if (settled) {
          return;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = maxBytes - total;
        if (remaining <= 0) {
          truncated = true;
          finish();
          res.destroy();
          return;
        }
        if (buf.length <= remaining) {
          chunks.push(buf);
          total += buf.length;
        } else {
          chunks.push(buf.subarray(0, remaining));
          total += remaining;
          truncated = true;
        }
        if (truncated) {
          finish();
          res.destroy();
        }
      });
      res.on('end', finish);
      res.on('error', (error) => {
        if (settled) {
          return;
        }
        if (truncated) {
          finish();
          return;
        }
        settled = true;
        reject(error);
      });
    });
    req.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    });
    req.end();
  });
}

async function fetchOnce(
  target: ResolvedPublicTarget,
  signal: AbortSignal,
  maxBytes: number,
  config: WebPluginConfig,
): Promise<PinnedHttpResponse> {
  if (config.requestImpl !== undefined) {
    const response = await config.requestImpl({
      url: target.url,
      address: target.address,
      family: target.family,
      signal,
      maxBytes,
    });
    let body = response.body;
    let truncated = response.truncated;
    const bytes = Buffer.from(body, 'utf8');
    if (bytes.length > maxBytes) {
      body = bytes.subarray(0, maxBytes).toString('utf8');
      truncated = true;
    }
    return {...response, body, truncated};
  }

  if (config.fetchImpl !== undefined) {
    const response = await config.fetchImpl(target.url.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: {
        'user-agent': 'MossAgent/1.0 (+local)',
        accept:
          'text/markdown, text/plain, text/html, application/json;q=0.9',
      },
    });
    const status = response.status;
    const location = response.headers.get('location') ?? undefined;
    const contentType = response.headers.get('content-type') ?? undefined;
    if (status >= 300 && status < 400 && location !== undefined) {
      await response.body?.cancel().catch(() => undefined);
      return {
        status,
        location,
        ...(contentType === undefined ? {} : {contentType}),
        body: '',
        truncated: false,
      };
    }
    const read = await readCappedResponse(response, maxBytes);
    return {
      status,
      ...(location === undefined ? {} : {location}),
      ...(contentType === undefined ? {} : {contentType}),
      body: read.body,
      truncated: read.truncated,
    };
  }

  return requestPinned(target, signal, maxBytes);
}

async function fetchSafe(
  rawUrl: string,
  signal: AbortSignal,
  config: WebPluginConfig,
  maxBytes: number,
): Promise<{
  url: string;
  contentType: string;
  body: string;
  status: number;
  truncated: boolean;
}> {
  let current = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const target = await resolvePublicTarget(current, config.lookupImpl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    const onParentAbort = (): void => controller.abort();
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onParentAbort, {once: true});
    }

    try {
      const response = await fetchOnce(
        target,
        controller.signal,
        maxBytes,
        config,
      );

      if (
        response.status >= 300 &&
        response.status < 400 &&
        response.location !== undefined
      ) {
        if (hop === MAX_REDIRECTS) {
          throw new Error('Too many redirects.');
        }
        current = new URL(response.location, target.url).toString();
        continue;
      }

      return {
        url: target.url.toString(),
        contentType: response.contentType ?? 'text/plain',
        body: response.body,
        status: response.status,
        truncated: response.truncated,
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
        const cap = Math.max(
          MIN_WEB_BYTES,
          Math.min(MAX_WEB_BYTES, readLimitBytes(context.contextTokens)),
        );
        /*
         * Raw bytes allowed for the output cap. HTML markup and multi-byte UTF-8
         * mean the body can be much larger than the readable text returned, so this
         * leaves headroom while still giving the stream a hard stopping point.
         */
        const maxBytes = Math.min(
          MAX_RESPONSE_BYTES,
          Math.max(4096, cap * 4),
        );
        try {
          const res = await fetchSafe(url, context.signal, cfg, maxBytes);
          if (res.status < 200 || res.status >= 300) {
            return failed(`HTTP ${String(res.status)} from ${res.url}`);
          }
          const cleaned = res.contentType.includes('html')
            ? htmlToReadableText(res.body)
            : res.body.trim();
          const shown = cleaned.slice(0, cap);
          const omitted = cleaned.length - shown.length;
          if (omitted > 0 || res.truncated) {
            const notes: string[] = [];
            if (omitted > 0) {
              notes.push(
                `truncated ${String(omitted)} characters to fit the context window`,
              );
            }
            if (res.truncated) {
              notes.push(
                `response body capped at ${String(maxBytes)} bytes`,
              );
            }
            return ok(`URL: ${res.url}\n\n${shown}\n\n[${notes.join('; ')}]`);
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
            const res = await fetchSafe(
              target,
              context.signal,
              cfg,
              MAX_RESPONSE_BYTES,
            );
            if (res.status < 200 || res.status >= 300) {
              return failed(`Search endpoint returned HTTP ${String(res.status)}.`);
            }
            if (res.truncated) {
              return failed(
                `Search response exceeded ${String(MAX_RESPONSE_BYTES)} bytes.`,
              );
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
