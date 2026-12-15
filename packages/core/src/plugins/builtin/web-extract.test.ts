/*
 * What a real page looks like to a reader, and whether the words survive it.
 *
 * Every shape here is transcribed from a page that was fetched for real and came back
 * useless: one session asked for a lyric, and six pages later the answer was still
 * nothing, because the first sixty-four kilobytes of a page is scripts, styles, base64
 * fonts and the state blob the framework hydrates from — and the cap was applied to the
 * raw bytes before any of that was removed. So the sizes below are measurements rather
 * than convenient numbers, and the words sit where they actually sat: past the chrome,
 * in the middle, after a menu, or nowhere at all.
 *
 * None of the pages are here. Only their shape is, with placeholder prose, because the
 * thing being tested is the extractor's arithmetic — how much markup it is willing to
 * read before it decides what the page says — and not anybody's page.
 */
import {describe, expect, it} from 'vitest';

import {PluginHost} from '../kernel.js';
import {
  WEB_PLUGIN_NAME,
  htmlToReadableText,
  parseSearchResults,
  webPlugin,
} from './web-plugin.js';

/** The words a fixture is asked to deliver, distinct from anything in the chrome. */
const WORDS = 'the lighthouse duty: nobody wanted it';

/** Chrome that is never page text: styles, scripts, and a base64 face. */
const CSS = '@font-face{font-family:Programme;src:url(data:font/woff2;base64,' +
  'd09GMgABAAAAAGIkAA8AAAABbawAAGHBAAEAAAAAAAAAAAAAAAAAAAA'.repeat(80) +
  ')}@keyframes pulse{0%{box-shadow:0 0 0 0 var(--c)}}';
const JS = `(window.NREUM||(NREUM={})).init(${'{"privacy":{"cookies_enabled":true}}'.repeat(200)});`;

/** The document head a content site really serves: nothing readable, all boilerplate. */
function chromeOnly(scriptBytes: number, styleBytes: number): string {
  const script = JS.repeat(Math.ceil(scriptBytes / JS.length));
  const style = CSS.repeat(Math.ceil(styleBytes / CSS.length));
  return `<style>${style}</style><script>${script}</script>`;
}

describe('htmlToReadableText on the shapes that broke it', () => {
  it('finds words that sit past sixty-four kilobytes of head chrome', () => {
    /*
     * 62 KB of scripts before the first readable byte: the measured head of a lyric
     * page. Capping the read at 64 KB put the cut inside the head, so the extraction
     * ran on markup with no content in it and the answer was navigation.
     */
    const page =
      `<html><head>${chromeOnly(62 * 1024, 4 * 1024)}</head>` +
      `<body><nav><a href="/a">A</a><a href="/b">B</a></nav><p>${WORDS}</p></body></html>`;
    expect(page.length).toBeGreaterThan(64 * 1024);

    const text = htmlToReadableText(page);
    expect(text).toContain(WORDS);
    expect(text).not.toContain('@font-face');
    expect(text).not.toContain('NREUM');
  });

  it('drops a style block the read cut in half', () => {
    /*
     * A body that ends mid-`<style>` has an opener and no closer, so the pair rule
     * cannot match it. This is the failure that returned a stylesheet as the page: the
     * reader cannot tell an unclosed block from a closed one, so it is dropped whole.
     */
    const cut = `<html><body><p>${WORDS}</p><style>${CSS}${'x'.repeat(8000)}`;
    expect(htmlToReadableText(cut)).toBe(WORDS);
    expect(htmlToReadableText(`<p>${WORDS}</p><script>${JS}`)).toBe(WORDS);
  });

  it('keeps the prose when the same sentences also appear inside a state blob', () => {
    /*
     * A framework page ships its content twice: once as prose, and once as JSON inside
     * a script, with the markup escaped. Taking the script out has to be enough — if
     * the escaped copy leaked it would arrive as `\u003cp\u003e`, which reads like
     * content and is not.
     */
    const escaped = JSON.stringify({body: `<p>${WORDS}</p>`}).replace(
      /</g,
      '\\u003c',
    );
    const page =
      `<html><head>${chromeOnly(40 * 1024, 8 * 1024)}` +
      `<script>window.__PRELOADED_STATE__ = JSON.parse('${escaped}');</script>` +
      `</head><body><p>${WORDS}</p></body></html>`;
    const text = htmlToReadableText(page);
    expect(text).toContain(WORDS);
    expect(text).not.toContain('u003c');
    expect(text).not.toContain('PRELOADED_STATE');
  });

  it('decodes the entities a page writes, so copied text is the page text', () => {
    expect(htmlToReadableText(`<p>it&#x27;s here&#8230; and&nbsp;there&mdash;yes</p>`)).toBe(
      "it's here… and there—yes",
    );
  });

  it('reads the whole page through the tool before capping the text', async () => {
    /*
     * The order, end to end: 80 KB of head chrome, the words after it, and a window
     * whose text cap is 8 KB. The text that arrives is the words, not the chrome, and
     * the context cost of the fetch is still the window's share.
     */
    const page =
      `<html><head>${chromeOnly(76 * 1024, 4 * 1024)}</head>` +
      `<body><p>${WORDS}</p></body></html>`;
    const host = new PluginHost();
    await host.mount(webPlugin, {
      lookupImpl: async () => [{address: '93.184.216.34'}],
      fetchImpl: (async () =>
        new Response(page, {
          status: 200,
          headers: {'content-type': 'text/html; charset=utf-8'},
        })) as typeof fetch,
    });
    try {
      const tool = host
        .registeredTools()
        .find((candidate) => candidate.name === 'web_fetch')!;
      const result = await tool.execute(
        {url: 'https://heavy.example/lyrics'},
        {workspaceRoot: '', signal: new AbortController().signal, contextTokens: 16_384},
      );
      expect(result.ok).toBe(true);
      expect(String(result.result)).toContain(WORDS);
      expect(String(result.result)).not.toContain('@font-face');
    } finally {
      await host.unload(WEB_PLUGIN_NAME);
    }
  });

  it('says a page is drawn by its scripts instead of returning its menu', async () => {
    /*
     * 112 characters of A–Z navigation was what one page returned, and nothing in the
     * result said the content was drawn later by JavaScript. A reader who cannot tell
     * that from "this page is short" fetches the same page again, which is precisely
     * what happened for six calls in one session.
     */
    const shell =
      `<html><head>${chromeOnly(20 * 1024, 2 * 1024)}</head>` +
      `<body><div id="app"></div><nav>${'<a href="/x">A</a>'.repeat(20)}</nav></body></html>`;
    const host = new PluginHost();
    await host.mount(webPlugin, {
      lookupImpl: async () => [{address: '93.184.216.34'}],
      fetchImpl: (async () =>
        new Response(shell, {
          status: 200,
          headers: {'content-type': 'text/html; charset=utf-8'},
        })) as typeof fetch,
    });
    try {
      const tool = host
        .registeredTools()
        .find((candidate) => candidate.name === 'web_fetch')!;
      const result = await tool.execute(
        {url: 'https://shell.example/page'},
        {workspaceRoot: '', signal: new AbortController().signal, contextTokens: 32_768},
      );
      expect(String(result.result)).toContain('drawn by its own scripts');
    } finally {
      await host.unload(WEB_PLUGIN_NAME);
    }
  });
});

describe('parseSearchResults', () => {
  /*
   * The markup is transcribed from the search page this app reads by default. Three
   * things in it are load-bearing and each one failed a first version of this parser: the
   * link is wrapped in a redirect so the address has to be unwrapped and decoded, the
   * title is marked up as `<b>` around terms, and the snippet is a separate anchor whose
   * text is the only place a model can see what a link says without fetching it.
   */
  const page = `
    <div class="result results_links results_links_deep web-result">
      <h2 class="result__title">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgenius.com%2FSade%2Dyour%2Dlove%2Dis%2Dking%2Dlyrics&amp;rut=abc">Sade - <b>Your</b> <b>Love</b> Is King Lyrics | Genius</a>
      </h2>
      <a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">Your love is king, crown you in my heart &amp; more&#x27;s here</a>
    </div>
    <div class="result results_links results_links_deep web-result">
      <h2 class="result__title">
        <a rel="nofollow" class="result__a" href="/lyrics/plain">Plain page</a>
      </h2>
      <a class="result__snippet" href="/lyrics/plain">A snippet without entities.</a>
    </div>`;

  it('unwraps the redirect, decodes the address and flattens the markup', () => {
    const found = parseSearchResults(page);
    expect(found).toHaveLength(2);
    expect(found[0]?.url).toBe('https://genius.com/Sade-your-love-is-king-lyrics');
    expect(found[0]?.title).toBe('Sade - Your Love Is King Lyrics | Genius');
    expect(found[0]?.snippet).toBe(
      "Your love is king, crown you in my heart & more's here",
    );
    // A relative link is left as it is rather than invented into an absolute one.
    expect(found[1]?.url).toBe('/lyrics/plain');
  });

  it('reports nothing rather than a page of chrome when the results cannot be read', () => {
    expect(parseSearchResults('<html><body>no results markup</body></html>')).toEqual([]);
  });

  it('is the tool a bot gets without configuring anything', async () => {
    const host = new PluginHost();
    await host.mount(webPlugin, {
      lookupImpl: async () => [{address: '93.184.216.34'}],
      fetchImpl: (async () =>
        new Response(page, {
          status: 200,
          headers: {'content-type': 'text/html; charset=utf-8'},
        })) as typeof fetch,
    });
    try {
      const search = host
        .registeredTools()
        .find((candidate) => candidate.name === 'web_search')!;
      const result = await search.execute(
        {query: 'Your Love Is King lyrics'},
        {workspaceRoot: '', signal: new AbortController().signal, contextTokens: 32_768},
      );
      expect(result.ok).toBe(true);
      expect(String(result.result)).toContain(
        'https://genius.com/Sade-your-love-is-king-lyrics',
      );
      expect(String(result.result)).toContain('crown you in my heart');
    } finally {
      await host.unload(WEB_PLUGIN_NAME);
    }
  });
});
