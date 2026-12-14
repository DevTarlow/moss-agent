import {describe, expect, it} from 'vitest';

import {segments} from '../../src/renderer/prose';

const kinds = (source: string) => segments(source).map((part) => part.kind);

describe('segments', () => {
  it('leaves an answer with no code as one piece of prose', () => {
    const parsed = segments('It has two lines.');
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual({kind: 'text', text: 'It has two lines.'});
  });

  it('finds a fenced block and the language it names', () => {
    const parsed = segments('Before\n```ts\nconst a = 1;\n```\nAfter');
    expect(kinds('Before\n```ts\nconst a = 1;\n```\nAfter')).toEqual([
      'text',
      'code',
      'text',
    ]);
    expect(parsed[1]).toEqual({kind: 'code', text: 'const a = 1;', lang: 'ts'});
  });

  it('keeps a block with no language a block', () => {
    const parsed = segments('```\nplain\n```');
    expect(parsed).toEqual([{kind: 'code', text: 'plain'}]);
  });

  it('treats an unclosed fence as code, because that is still streaming', () => {
    expect(segments('Here:\n```py\nprint(1)')).toEqual([
      {kind: 'text', text: 'Here:'},
      {kind: 'code', text: 'print(1)', lang: 'py'},
    ]);
  });

  it('keeps indentation, which is the meaning of code', () => {
    const parsed = segments('```\nif (a) {\n  b();\n}\n```');
    expect(parsed[0]).toEqual({
      kind: 'code',
      text: 'if (a) {\n  b();\n}',
    });
  });

  it('does not treat inline backticks as a block', () => {
    expect(kinds('run `pnpm test` first')).toEqual(['text']);
    expect(segments('run `pnpm test` first')[0]).toEqual({
      kind: 'text',
      text: 'run `pnpm test` first',
    });
  });

  it('handles two blocks in one answer', () => {
    expect(kinds('```\na\n```\nmiddle\n```\nb\n```')).toEqual([
      'code',
      'text',
      'code',
    ]);
  });

  it('says nothing about an empty answer', () => {
    expect(segments('')).toEqual([]);
  });
});
