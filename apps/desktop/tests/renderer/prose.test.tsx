import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it} from 'vitest';

import {Prose} from '../../src/renderer/prose';

const draw = (text: string): string =>
  renderToStaticMarkup(<Prose text={text} />);

/*
 * What is asserted here is the markup, and only the markup: the parsing has its own suite in
 * `markdown.test.ts`, and a render test that re-tested it would fail twice for one bug. The
 * point of this file is that a marker becomes an element — the failure that started it was
 * `**bold**` drawn as asterisks in front of the word.
 */
describe('an answer, drawn', () => {
  it('turns bold into a strong run', () => {
    const html = draw('The **beloved** is king.');
    expect(html).toContain('<strong>beloved</strong>');
    expect(html).not.toContain('**beloved**');
  });

  it('draws a list as a list, not as hyphens', () => {
    const html = draw('- one\n- two');
    expect(html).toContain(
      '<ul class="prose-list"><li>one</li><li>two</li></ul>',
    );
    expect(html).not.toContain('- one');
  });

  it('draws a heading at the level the answer wrote', () => {
    expect(draw('## Key themes')).toContain(
      '<h2 class="prose-heading">Key themes</h2>',
    );
  });

  it('draws a table', () => {
    const html = draw('| a | b |\n| --- | --- |\n| 1 | 2 |');
    expect(html).toContain('class="prose-table"');
    expect(html).toContain('<th>a</th>');
    expect(html).toContain('<td>1</td>');
  });

  it('keeps a fenced block a code block with its copy button', () => {
    const html = draw('```ts\nconst a = 1;\n```');
    expect(html).toContain('class="code-body"');
    expect(html).toContain('<code>const a = 1;</code>');
    expect(html).toContain('Copy the block');
  });

  it('reads a link as a link that will not navigate this window', () => {
    const html = draw('See [the site](https://example.com/x).');
    expect(html).toContain('href="https://example.com/x"');
    expect(html).toContain('class="prose-link"');
  });

  it('draws markup in an answer as text, never as markup of its own', () => {
    const html = draw('<script>alert(1)</script> and <img onerror="x">');
    /*
     * The whole reason there is a parser here instead of `dangerouslySetInnerHTML`: an
     * answer is other people's text, and the window holds no HTML of its own.
     */
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });
});
