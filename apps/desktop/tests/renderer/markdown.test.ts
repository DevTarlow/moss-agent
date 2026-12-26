import {describe, expect, it} from 'vitest';

import {parse, parseInline} from '../../src/renderer/markdown';

const kinds = (source: string): string[] =>
  parse(source).map((block) => block.kind);

describe('blocks', () => {
  it('leaves an answer with no markup as one paragraph', () => {
    expect(parse('It has two lines.')).toEqual([
      {kind: 'paragraph', text: 'It has two lines.'},
    ]);
  });

  it('keeps a blank line between paragraphs', () => {
    expect(parse('One.\n\nTwo.')).toEqual([
      {kind: 'paragraph', text: 'One.'},
      {kind: 'paragraph', text: 'Two.'},
    ]);
  });

  it('keeps a soft line break inside a paragraph, because the model wrote it', () => {
    expect(parse('Your love is king\nCrown you with my heart')).toEqual([
      {kind: 'paragraph', text: 'Your love is king\nCrown you with my heart'},
    ]);
  });

  it('finds a fenced block and the language it names', () => {
    const parsed = parse('Before\n```ts\nconst a = 1;\n```\nAfter');
    expect(parsed.map((block) => block.kind)).toEqual([
      'paragraph',
      'code',
      'paragraph',
    ]);
    expect(parsed[1]).toEqual({kind: 'code', text: 'const a = 1;', lang: 'ts'});
  });

  it('keeps a block with no language a block', () => {
    expect(parse('```\nplain\n```')).toEqual([{kind: 'code', text: 'plain'}]);
  });

  it('treats an unclosed fence as code, because that is still streaming', () => {
    expect(parse('Here:\n```py\nprint(1)')).toEqual([
      {kind: 'paragraph', text: 'Here:'},
      {kind: 'code', text: 'print(1)', lang: 'py'},
    ]);
  });

  it('keeps indentation, which is the meaning of code', () => {
    const parsed = parse('```\nif (a) {\n  b();\n}\n```');
    expect(parsed[0]).toEqual({kind: 'code', text: 'if (a) {\n  b();\n}'});
  });

  it('does not treat an inline backtick as a block', () => {
    expect(kinds('run `pnpm test` first')).toEqual(['paragraph']);
  });

  it('handles two blocks in one answer', () => {
    expect(kinds('```\na\n```\nmiddle\n```\nb\n```')).toEqual([
      'code',
      'paragraph',
      'code',
    ]);
  });

  it('reads a heading and its level', () => {
    expect(parse('## Key themes')).toEqual([
      {kind: 'heading', level: 2, text: 'Key themes'},
    ]);
  });

  it('reads a bulleted list', () => {
    const parsed = parse('- one\n- two\n- three');
    const list = parsed[0];
    expect(list?.kind).toBe('list');
    expect(
      list?.kind === 'list' ? list.items.map((item) => item.text) : [],
    ).toEqual(['one', 'two', 'three']);
    expect(list?.kind === 'list' ? list.ordered : true).toBe(false);
  });

  it('reads a numbered list and the number it starts on', () => {
    const parsed = parse('3. three\n4. four');
    const list = parsed[0];
    expect(list?.kind === 'list' ? list.ordered : false).toBe(true);
    expect(list?.kind === 'list' ? list.start : 0).toBe(3);
    expect(list?.kind === 'list' ? list.items.length : 0).toBe(2);
  });

  it('nests a sub-list under the item above it', () => {
    const parsed = parse('- first\n  - child\n- second');
    const list = parsed[0];
    if (list?.kind !== 'list') {
      throw new Error('not a list');
    }
    expect(list.items).toHaveLength(2);
    expect(list.items[0]?.blocks[0]?.kind).toBe('list');
  });

  it('keeps an indented line as the rest of its item', () => {
    const parsed = parse('- a line\n  and its continuation\n- next');
    const list = parsed[0];
    if (list?.kind !== 'list') {
      throw new Error('not a list');
    }
    expect(list.items[0]?.text).toBe('a line\nand its continuation');
  });

  it('reads a table, its alignment and its rows', () => {
    const parsed = parse(
      '| Tool | Needs approval |\n| --- | ---: |\n| `read_file` | No |\n| `write_file` | When overwriting |',
    );
    expect(parsed[0]).toEqual({
      kind: 'table',
      head: ['Tool', 'Needs approval'],
      align: [undefined, 'right'],
      rows: [
        ['`read_file`', 'No'],
        ['`write_file`', 'When overwriting'],
      ],
    });
  });

  it('leaves a pipe in a sentence as a sentence', () => {
    expect(kinds('Use a pipe | like this')).toEqual(['paragraph']);
  });

  it('reads a quote and a rule', () => {
    expect(kinds('> quoted words\n\n---')).toEqual(['quote', 'rule']);
    const quote = parse('> quoted words')[0];
    expect(quote?.kind === 'quote' ? quote.blocks : []).toEqual([
      {kind: 'paragraph', text: 'quoted words'},
    ]);
  });

  it('says nothing about an empty answer', () => {
    expect(parse('')).toEqual([]);
  });
});

describe('inline runs', () => {
  it('sets bold, italic and code', () => {
    expect(parseInline('a **b** c')).toEqual([
      {kind: 'text', text: 'a '},
      {kind: 'strong', parts: [{kind: 'text', text: 'b'}]},
      {kind: 'text', text: ' c'},
    ]);
    expect(parseInline('a *b* c')).toEqual([
      {kind: 'text', text: 'a '},
      {kind: 'em', parts: [{kind: 'text', text: 'b'}]},
      {kind: 'text', text: ' c'},
    ]);
    expect(parseInline('a `b` c')).toEqual([
      {kind: 'text', text: 'a '},
      {kind: 'code', text: 'b'},
      {kind: 'text', text: ' c'},
    ]);
    expect(parseInline('a ~~b~~ c')).toEqual([
      {kind: 'text', text: 'a '},
      {kind: 'del', parts: [{kind: 'text', text: 'b'}]},
      {kind: 'text', text: ' c'},
    ]);
  });

  it('reads triple stars as bold italic', () => {
    expect(parseInline('***x***')).toEqual([
      {
        kind: 'strong',
        parts: [{kind: 'em', parts: [{kind: 'text', text: 'x'}]}],
      },
    ]);
  });

  it('leaves arithmetic and snake_case alone', () => {
    expect(parseInline('2 * 3 * 4')).toEqual([
      {kind: 'text', text: '2 * 3 * 4'},
    ]);
    expect(parseInline('snake_case_name')).toEqual([
      {kind: 'text', text: 'snake_case_name'},
    ]);
  });

  it('leaves a half-typed delimiter as words, because the answer is still arriving', () => {
    expect(parseInline('**bold')).toEqual([{kind: 'text', text: '**bold'}]);
  });

  it('reads a link and refuses a scheme the window will not open', () => {
    expect(parseInline('[the site](https://example.com/x)')).toEqual([
      {
        kind: 'link',
        href: 'https://example.com/x',
        parts: [{kind: 'text', text: 'the site'}],
      },
    ]);
    expect(parseInline('[run](file:///etc/passwd)')).toEqual([
      {kind: 'text', text: '[run](file:///etc/passwd)'},
    ]);
  });

  it('keeps code spans literal, so a marker inside one stays a marker', () => {
    expect(parseInline('`**not bold**`')).toEqual([
      {kind: 'code', text: '**not bold**'},
    ]);
  });
});
