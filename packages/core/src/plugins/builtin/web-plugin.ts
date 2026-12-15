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
 *
 * The ceiling is on the bytes read, and the context limit is applied to the text
 * afterwards. Reading first and capping second is the order that matters: a real page
 * spends most of its first sixty-four kilobytes on scripts, styles and base64 fonts,
 * so a cap applied to the raw body returns navigation and nothing else — four of five
 * lyric pages in one session came back that way while the words sat past the cut.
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
/** Under this much readable text, a page is reported as script-drawn, not empty. */
const MIN_READABLE_CHARS = 200;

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
   * When omitted, `web_search` reads a public search page instead. A value that is not
   * empty and has no `{query}` is refused at call time rather than swapped for the
   * public page, so a query never leaves for a host nobody configured.
   */
  searchEndpoint?: string;
  /** Optional custom fetch implementation (used in tests). */
  fetchImpl?: typeof fetch;
  /** Optional custom DNS lookup (used in tests). */
  lookupImpl?: (hostname: string) => Promise<Array<{address: string}>>;
  /** Optional custom pinned-request implementation (used in tests). */
  requestImpl?: (request: PinnedHttpRequest) => Promise<PinnedHttpResponse>;
}

function ipv4Octets(text: string): [number, number, number, number] | undefined {
  const parts = text.split('.');
  if (parts.length !== 4) {
    return undefined;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) {
      return undefined;
    }
    const value = Number.parseInt(part, 10);
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      return undefined;
    }
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPrivateOrReservedIpv4(octets: readonly number[]): boolean {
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

/**
 * Expands an IPv6 address into its eight 16-bit groups, including embedded
 * IPv4 tails (`::ffff:127.0.0.1`), zones (`fe80::1%eth0`), and non-canonical
 * compressed forms. Returns undefined for anything that is not IPv6.
 */
function ipv6Groups(input: string): number[] | undefined {
  let text = input.trim().toLowerCase();
  const zone = text.indexOf('%');
  if (zone !== -1) {
    text = text.slice(0, zone);
  }
  if (text.length === 0) {
    return undefined;
  }
  const lastColon = text.lastIndexOf(':');
  if (lastColon !== -1 && text.includes('.', lastColon)) {
    const octets = ipv4Octets(text.slice(lastColon + 1));
    if (octets === undefined) {
      return undefined;
    }
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const marker = text.indexOf('::');
  if (marker !== -1 && text.indexOf('::', marker + 2) !== -1) {
    return undefined;
  }
  const parseGroups = (part: string): number[] | undefined => {
    if (part.length === 0) {
      return [];
    }
    const groups: number[] = [];
    for (const piece of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/u.test(piece)) {
        return undefined;
      }
      groups.push(Number.parseInt(piece, 16));
    }
    return groups;
  };
  if (marker === -1) {
    const groups = parseGroups(text);
    return groups !== undefined && groups.length === 8 ? groups : undefined;
  }
  const head = parseGroups(text.slice(0, marker));
  const tail = parseGroups(text.slice(marker + 2));
  if (head === undefined || tail === undefined) {
    return undefined;
  }
  if (head.length + tail.length > 7) {
    return undefined;
  }
  return [
    ...head,
    ...Array<number>(8 - head.length - tail.length).fill(0),
    ...tail,
  ];
}

function isPrivateOrReservedIpv6(groups: readonly number[]): boolean {
  if (groups.length !== 8) {
    return true;
  }
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (
    g0 === undefined ||
    g1 === undefined ||
    g2 === undefined ||
    g3 === undefined ||
    g4 === undefined ||
    g5 === undefined ||
    g6 === undefined ||
    g7 === undefined
  ) {
    return true;
  }
  const zeroRange = (start: number, end: number): boolean => {
    for (let index = start; index < end; index += 1) {
      if (groups[index] !== 0) {
        return false;
      }
    }
    return true;
  };
  const embedded = (high: number, low: number): boolean =>
    isPrivateOrReservedIpv4([
      high >> 8,
      high & 0xff,
      low >> 8,
      low & 0xff,
    ]);

  // Unspecified (`::`) and loopback (`::1`).
  if (zeroRange(0, 7) && (g7 === 0 || g7 === 1)) {
    return true;
  }
  // IPv4-mapped (`::ffff:0:0/96`) and IPv4-compatible (`::/96`).
  if (zeroRange(0, 5) && (g5 === 0xffff || g5 === 0)) {
    return embedded(g6, g7);
  }
  // IPv4-translated (`::ffff:0:0:0/96`).
  if (zeroRange(0, 4) && g4 === 0xffff && g5 === 0) {
    return embedded(g6, g7);
  }
  // NAT64 (`64:ff9b::/96`) and local-use NAT64 (`64:ff9b:1::/48`).
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return embedded(g6, g7);
    }
    if (g2 === 0x0001) {
      return true;
    }
  }
  // 6to4 (`2002::/16`) embeds an IPv4 address in the next 32 bits.
  if (g0 === 0x2002) {
    return embedded(g1, g2);
  }
  // Teredo (`2001::/32`) obfuscates the client IPv4 address in the last 32 bits.
  if (g0 === 0x2001 && g1 === 0x0000) {
    if (embedded(g6 ^ 0xffff, g7 ^ 0xffff)) {
      return true;
    }
    return embedded(g2, g3);
  }
  // Unique local (`fc00::/7`), link-local (`fe80::/10`), site-local
  // (`fec0::/10`), and multicast (`ff00::/8`).
  if ((g0 & 0xfe00) === 0xfc00) {
    return true;
  }
  if ((g0 & 0xffc0) === 0xfe80) {
    return true;
  }
  if ((g0 & 0xffc0) === 0xfec0) {
    return true;
  }
  if ((g0 & 0xff00) === 0xff00) {
    return true;
  }
  return false;
}

/** Returns true if an IPv4 or IPv6 address belongs to a private, loopback, or link-local range. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  const family = isIP(normalized);
  if (family === 4) {
    const octets = ipv4Octets(normalized);
    return octets === undefined || isPrivateOrReservedIpv4(octets);
  }
  if (family === 6) {
    const groups = ipv6Groups(normalized);
    return groups === undefined || isPrivateOrReservedIpv6(groups);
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

/** Decodes the entities a page writes, so text read from it is the page's own. */
function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&[lr]squo;/gi, "'")
    .replace(/&[lr]dquo;/gi, '"')
    /*
     * Both numeric forms, because a page that writes an apostrophe the long way
     * usually writes it as `&#x27;` — the decimal-only version left `&#x27;` in the
     * text, and a model that copies a quote out of a result gets a literal entity.
     */
    .replace(/&#(\d+);/g, (_m, code: string) => {
      const n = Number.parseInt(code, 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, code: string) => {
      const n = Number.parseInt(code, 16);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    });
}

/** Converts an HTML document into clean, compact readable text. */
export function htmlToReadableText(html: string): string {
  const withoutChrome = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|template)[^>]*>[\s\S]*?<\/\1>/gi, '')
    /*
     * A body cut mid-block leaves the opener with no closer, so the pair rule above
     * cannot match it and a kilobyte of CSS or minified JavaScript comes out as the
     * page's own text — in one real session the visible answer was `@font-face` rules
     * while the words sat past the cut. Nothing tells a reader which block was closed,
     * so an unclosed one is dropped to the end of the document: chrome is never why
     * somebody fetched a page.
     */
    .replace(/<(script|style|noscript|svg|iframe|template)\b[^>]*>[\s\S]*$/i, '')
    .replace(/<\/?(?:p|div|section|article|main|header|footer|aside|nav|h[1-6]|li|tr|blockquote|pre|br|hr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const decoded = decodeEntities(withoutChrome);

  return decoded
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

/**
 * Where a search goes when nobody configured one.
 *
 * The plugin used to offer `web_search` only when a person pasted a JSON endpoint, so a
 * bot with the web plugin had a fetch and no way to find an address — and a model with a
 * fetch and no search guesses slugs. Six guesses in a row, every one a 404, was one
 * turn's whole budget. This page is public HTML with a stable result shape, and it is
 * read through the same pinned, vetted transfer as any other page.
 */
const DEFAULT_SEARCH_ENDPOINT = 'https://html.duckduckgo.com/html/?q={query}';

/** How many results a search reports. More than six is a page of links to skim. */
const SEARCH_RESULTS = 6;

/** Reads the address a result points at, unwrapping the search engine's redirect. */
function resultTarget(href: string): string {
  const wrapped = /[?&]uddg=([^&]+)/u.exec(href);
  if (wrapped?.[1] !== undefined) {
    try {
      return decodeURIComponent(wrapped[1]);
    } catch {
      // A redirect wrapper that will not decode is not a link worth following.
    }
  }
  return href.startsWith('//') ? `https:${href}` : href;
}

/** The text of a fragment of markup, without its tags and entities. */
function textOf(fragment: string): string {
  return decodeEntities(fragment.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Reads titles, links and snippets out of a search engine's HTML results page.
 *
 * The snippet is the part that matters: it is the only place a model can see what a link
 * says without fetching it, and the run that made this app fix its extractor quoted a
 * snippet correctly while inventing the line from the page it fetched next.
 */
export function parseSearchResults(
  html: string,
): Array<{title: string; url: string; snippet: string}> {
  const snippets: Array<{at: number; text: string}> = [];
  for (const match of html.matchAll(
    /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi,
  )) {
    snippets.push({at: match.index ?? 0, text: textOf(match[1] ?? '')});
  }

  const found: Array<{title: string; url: string; snippet: string}> = [];
  for (const match of html.matchAll(
    /<a\b([^>]*\bclass="[^"]*result__a[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi,
  )) {
    const at = match.index ?? 0;
    const href = /href="([^"]*)"/iu.exec(match[1] ?? '')?.[1];
    const title = textOf(match[2] ?? '');
    if (href === undefined || title.length === 0) {
      continue;
    }
    const snippet = snippets.find((entry) => entry.at > at)?.text ?? '';
    found.push({title, url: resultTarget(decodeEntities(href)), snippet});
    if (found.length === SEARCH_RESULTS) {
      break;
    }
  }
  return found;
}

/**
 * Reads a configured JSON search endpoint's answer, in the same shape as the page.
 *
 * Kept because a person who pointed this app at their own SearXNG should keep getting
 * their own results; what changed is that not configuring one no longer means having no
 * search at all.
 */
function readJsonResults(
  body: string,
): Array<{title: string; url: string; snippet: string}> {
  const parsed = JSON.parse(body) as {
    results?: Array<{title?: string; url?: string; content?: string; snippet?: string}>;
  };
  return (parsed.results ?? []).slice(0, SEARCH_RESULTS).map((item) => ({
    title: item.title ?? '(untitled)',
    url: item.url ?? '',
    snippet: item.content ?? item.snippet ?? '',
  }));
}

/**
 * What to say instead of the address the model guessed.
 *
 * A 404 is the one failure a model answers by trying the next URL it imagines, which is
 * how one real turn spent all eight steps on six lyric sites and answered nothing. So a
 * 404 names the alternative that exists — a search — rather than repeating that guessing
 * is discouraged, which was already in the tool's description and was not what it read.
 */
function notFoundOrFailure(status: number, url: string): string {
  if (status === 404 || status === 410) {
    return `No page exists at ${url} (HTTP ${String(status)}). Search for the address with web_search rather than guessing another one.`;
  }
  return `HTTP ${String(status)} from ${url}. Do not guess alternative URLs unless you have an exact link.`;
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
    'Adds SSRF-guarded public URL reading (`web_fetch`) with clean HTML-to-text extraction, and `web_search` — a configured JSON endpoint when one is set, a public search page otherwise.',

  apply(ctx, config) {
    const cfg: WebPluginConfig = config ?? {};

    const configuredSearch =
      typeof cfg.searchEndpoint === 'string' ? cfg.searchEndpoint.trim() : '';
    /* A configured endpoint is read as JSON; the default page is read as results. */
    const jsonSearch = configuredSearch.length > 0;
    const searchEndpoint = jsonSearch ? configuredSearch : DEFAULT_SEARCH_ENDPOINT;
    /*
     * An endpoint with no `{query}` in it is refused rather than replaced with the
     * default page. A person who pastes their own SearXNG URL and misspells the
     * placeholder has named a destination, and sending the query to DuckDuckGo
     * instead is traffic nowhere in Settings asks for — the substitution was silent,
     * the only sign of it being answers from a search engine that was not configured.
     * The template has nowhere to put the query, so every search would have fetched
     * the same URL anyway.
     */
    const searchEndpointProblem = searchEndpoint.includes('{query}')
      ? undefined
      : 'web_search cannot run: the configured search endpoint has no {query} in it, ' +
        'so there is nowhere to put the query. Add the placeholder, for example ' +
        'https://search.example/search?format=json&q={query} — or clear the endpoint to ' +
        'use the public search page.';

    ctx.registerTool({
      name: 'web_fetch',
      description:
        'Fetch a public http(s) web page or text/JSON document and return clean readable text. ' +
        'Find an address with web_search rather than guessing one. ' +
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
        try {
          const res = await fetchSafe(
            url,
            context.signal,
            cfg,
            MAX_RESPONSE_BYTES,
          );
          if (res.status < 200 || res.status >= 300) {
            return failed(notFoundOrFailure(res.status, res.url));
          }
          const cleaned = res.contentType.includes('html')
            ? htmlToReadableText(res.body)
            : res.body.trim();
          const shown = cleaned.slice(0, cap);
          const omitted = cleaned.length - shown.length;
          const notes: string[] = [];
          if (omitted > 0) {
            notes.push(
              `truncated ${String(omitted)} characters to fit the context window`,
            );
          }
          if (res.truncated) {
            notes.push(
              `response body capped at ${String(MAX_RESPONSE_BYTES)} bytes, so the end of this page was never read`,
            );
          }
          /*
           * A page whose text is drawn by its own scripts cleans down to its
           * navigation, and 112 characters of menu reads like a page that had no
           * content rather than like one that was never going to have any. Saying
           * which is the difference between the next call being a different page and
           * the same page again.
           */
          if (cleaned.length < MIN_READABLE_CHARS && res.body.length >= 8192) {
            notes.push(
              'almost nothing readable came out of this page: its content is drawn by its own scripts, and fetching it again will not change that',
            );
          }
          if (notes.length > 0) {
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

    ctx.registerTool({
      name: 'web_search',
      description:
        'Search the public web and return titles, links and snippets. Read a page with web_fetch once a link looks right.',
      parameters: z.object({
        query: z.string().min(1).max(400).describe('Search query.'),
      }),
      execute: async (args, context) => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (query.length === 0) {
          return failed('web_search requires a query.');
        }
        if (searchEndpointProblem !== undefined) {
          return failed(searchEndpointProblem);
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
          const items = jsonSearch
            ? readJsonResults(res.body)
            : parseSearchResults(res.body);
          if (items.length === 0) {
            /*
             * Not "no results": a page that could not be read and a search that found
             * nothing are the same sentence otherwise, and one of them means try a
             * different query while the other means the search page changed shape.
             */
            return failed(
              'The search page returned no results this app could read. Fetch a page directly if you have an address.',
            );
          }
          return ok(
            items
              .map(
                (item, idx) =>
                  `${String(idx + 1)}. ${item.title}\n   ${item.url}\n   ${item.snippet.slice(0, 240)}`,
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
  },
};
