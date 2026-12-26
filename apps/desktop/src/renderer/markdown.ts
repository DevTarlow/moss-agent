/**
 * The Markdown a chat transcript understands, parsed into blocks and inline runs.
 *
 * This model writes Markdown on nearly every turn that matters — `**bold**` labels, a
 * bulleted list of findings, a fenced block, a comparison table — and the transcript drew
 * all of it literally: asterisks in front of the important word, `- ` in front of the
 * important line, pipes and dashes where a table should have been. A window whose whole
 * job is to show an answer was showing its source.
 *
 * Studio decisions, and why:
 *
 * **No library, no HTML.** A Markdown package here would be a dependency, a parser and a
 * `dangerouslySetInnerHTML` sink in a window that holds no HTML of its own. This produces
 * data — blocks and inline runs — and `prose.tsx` turns that data into React elements, so
 * the worst a hostile answer can do is say something ugly. Nothing in this file emits
 * markup, and nothing escapes: an answer containing `<script>` was already safe and stays
 * safe.
 *
 * **Total, and streaming-safe.** Every function here answers for any string, including
 * half of one: a fence with no closing run is still a code block, `**bold` with no closing
 * run is still literal asterisks, and a table whose separator row has not arrived yet is
 * still a paragraph. The parser runs on every token of a streaming answer, so a string
 * that is a prefix of a valid answer must not be an error.
 *
 * **A heading the model wrote is a heading.** The renderer uses real `h1`–`h6`, styled as
 * a label inside a bubble rather than a page section; the alternative — a styled
 * paragraph — takes away the one thing a screen reader user gets from a long answer,
 * which is the ability to jump between its sections.
 */
export type Alignment = 'left' | 'center' | 'right';

export type Block =
  | {kind: 'code'; text: string; lang?: string}
  | {kind: 'heading'; level: number; text: string}
  | {kind: 'paragraph'; text: string}
  | {kind: 'list'; ordered: boolean; start: number; items: ListItem[]}
  | {kind: 'quote'; blocks: Block[]}
  | {
      kind: 'table';
      head: string[];
      align: Array<Alignment | undefined>;
      rows: string[][];
    }
  | {kind: 'rule'};

export interface ListItem {
  /** The item's own words, which may run over more than one line. */
  text: string;
  /** Blocks nested under it: a sub-list, usually. */
  blocks: Block[];
}

export type Inline =
  | {kind: 'text'; text: string}
  | {kind: 'code'; text: string}
  | {kind: 'strong'; parts: Inline[]}
  | {kind: 'em'; parts: Inline[]}
  | {kind: 'del'; parts: Inline[]}
  | {kind: 'link'; href: string; parts: Inline[]};

const OPENING_FENCE = /^```([\w#+.-]*)\s*$/;
const CLOSING_FENCE = /^```\s*$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const BULLET = /^(\s*)([-*+])\s+(.*)$/;
const NUMBERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?[\s:|-]+\|?\s*$/;

/** `---`, `***` and `___` are one thing; a table's separator row is another. */
function isRule(line: string): boolean {
  return RULE.test(line) && !line.includes('|');
}

/**
 * The answer, cut into blocks.
 *
 * Line-based rather than one regular expression, because the closing fence of a streamed
 * block has not arrived yet and a regex that requires it swallows the rest of the answer
 * into whichever state it was in when the string ended.
 */
export function parse(source: string): Block[] {
  const blocks: Block[] = [];
  const lines = source.split('\n');
  let paragraph: string[] = [];

  const flush = (): void => {
    const text = paragraph.join('\n');
    paragraph = [];
    if (text.trim().length > 0) {
      blocks.push({kind: 'paragraph', text});
    }
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';

    const opening = OPENING_FENCE.exec(line);
    if (opening !== null) {
      flush();
      const body: string[] = [];
      index += 1;
      while (index < lines.length) {
        const inner = lines[index] ?? '';
        if (CLOSING_FENCE.test(inner)) {
          index += 1;
          break;
        }
        body.push(inner);
        index += 1;
      }
      /*
       * Unclosed: still streaming, or a model that forgot the run. Code on screen beats a
       * paragraph of half a program either way.
       */
      blocks.push({
        kind: 'code',
        text: body.join('\n'),
        ...(opening[1] === undefined || opening[1] === ''
          ? {}
          : {lang: opening[1]}),
      });
      continue;
    }

    if (line.trim().length === 0) {
      flush();
      index += 1;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading !== null) {
      flush();
      blocks.push({
        kind: 'heading',
        level: (heading[1] ?? '#').length,
        text: (heading[2] ?? '').trim(),
      });
      index += 1;
      continue;
    }

    if (isRule(line)) {
      flush();
      blocks.push({kind: 'rule'});
      index += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      flush();
      const quoted: string[] = [];
      while (index < lines.length) {
        const quotedLine = QUOTE.exec(lines[index] ?? '');
        if (quotedLine === null) {
          break;
        }
        quoted.push(quotedLine[1] ?? '');
        index += 1;
      }
      blocks.push({kind: 'quote', blocks: parse(quoted.join('\n'))});
      continue;
    }

    const table = tableAt(lines, index);
    if (table !== undefined) {
      flush();
      blocks.push(table.block);
      index = table.next;
      continue;
    }

    if (BULLET.test(line) || NUMBERED.test(line)) {
      flush();
      const list = listAt(lines, index);
      blocks.push(list.block);
      index = list.next;
      continue;
    }

    paragraph.push(line);
    index += 1;
  }

  flush();
  return blocks;
}

/**
 * A GFM pipe table, if this line starts one.
 *
 * The separator row is the test: `a | b` on its own is a sentence with a pipe in it, and
 * only `| --- | :-: |` under it makes the line above a header. That is also what keeps a
 * half-streamed table a paragraph until the row that decides it has arrived.
 */
function tableAt(
  lines: string[],
  index: number,
): {block: Block; next: number} | undefined {
  const head = lines[index] ?? '';
  const separator = lines[index + 1] ?? '';
  if (!head.includes('|') || !separator.includes('-')) {
    return undefined;
  }
  if (!TABLE_SEPARATOR.test(separator)) {
    return undefined;
  }
  const headCells = cellsOf(head);
  const alignCells = cellsOf(separator);
  if (headCells.length === 0 || alignCells.length !== headCells.length) {
    return undefined;
  }

  const align = alignCells.map(cellAlign);
  const rows: string[][] = [];
  let next = index + 2;
  while (next < lines.length) {
    const line = lines[next] ?? '';
    if (line.trim().length === 0 || !line.includes('|')) {
      break;
    }
    const row = cellsOf(line);
    /* A short row is padded rather than dropped: a table is not a reason to lose a line. */
    while (row.length < headCells.length) {
      row.push('');
    }
    rows.push(row.slice(0, headCells.length));
    next += 1;
  }

  return {block: {kind: 'table', head: headCells, align, rows}, next};
}

/** A row's cells, trailing and leading pipes removed. */
function cellsOf(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith('|')) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed
    .split(/(?<!\\)\|/u)
    .map((cell) => cell.trim().replace(/\\\|/gu, '|'));
}

function cellAlign(cell: string): Alignment | undefined {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  if (left && right) {
    return 'center';
  }
  if (right) {
    return 'right';
  }
  return left ? 'left' : undefined;
}

interface RawItem {
  indent: number;
  ordered: boolean;
  start: number;
  text: string;
}

/**
 * A list, with the sub-lists it holds.
 *
 * Indentation is the only nesting signal Markdown has, and a model's list is usually one
 * level deep — but "usually" is not "always", and a sub-list rendered flat loses the
 * relationship that made it a list. Items at a deeper indent become the child list of the
 * item above them.
 */
function listAt(lines: string[], index: number): {block: Block; next: number} {
  const items: RawItem[] = [];
  let next = index;

  while (next < lines.length) {
    const line = lines[next] ?? '';
    const bullet = BULLET.exec(line);
    const numbered = NUMBERED.exec(line);
    const marker = bullet ?? numbered;
    if (marker !== null) {
      const indent = (marker[1] ?? '').length;
      const text = bullet !== null ? (bullet[3] ?? '') : (numbered?.[3] ?? '');
      items.push({
        indent,
        ordered: numbered !== null,
        start: numbered === null ? 1 : Number.parseInt(numbered[2] ?? '1', 10),
        text,
      });
      next += 1;
      continue;
    }
    /*
     * A blank line ends the list unless the next line continues it — a model separating
     * two paragraphs of one item should not split the list in two.
     */
    if (line.trim().length === 0) {
      const after = lines[next + 1] ?? '';
      if (BULLET.test(after) || NUMBERED.test(after)) {
        next += 1;
        continue;
      }
      break;
    }
    /*
     * An indented line under an item is the rest of that item. A line that is not
     * indented is the next paragraph of the answer, and the list is over.
     */
    const current = items.at(-1);
    const indented = /^\s{2,}\S/u.test(line);
    if (current !== undefined && indented) {
      current.text = `${current.text}\n${line.trim()}`;
      next += 1;
      continue;
    }
    break;
  }

  const first = items[0];
  return {
    block: {
      kind: 'list',
      ordered: first?.ordered === true,
      start: first?.start ?? 1,
      items: nest(items, 0, first?.indent ?? 0).items,
    },
    next,
  };
}

/** Items from `index` at `indent`, with anything deeper becoming a child list. */
function nest(
  items: RawItem[],
  index: number,
  indent: number,
): {items: ListItem[]; next: number} {
  const out: ListItem[] = [];
  let at = index;
  while (at < items.length) {
    const item = items[at];
    if (item === undefined || item.indent < indent) {
      break;
    }
    if (item.indent > indent) {
      const parent = out.at(-1);
      if (parent === undefined) {
        break;
      }
      const child = nest(items, at, item.indent);
      parent.blocks.push({
        kind: 'list',
        ordered: item.ordered,
        start: item.start,
        items: child.items,
      });
      at = child.next;
      continue;
    }
    out.push({text: item.text, blocks: []});
    at += 1;
  }
  return {items: out, next: at};
}

/** `[text](url)`, where the URL is one this window is willing to hand to a browser. */
function isPublicLink(href: string): boolean {
  return /^https?:\/\/\S+$/iu.test(href);
}

const INLINE_RULES: ReadonlyArray<{
  pattern: RegExp;
  build: (match: RegExpExecArray) => Inline | undefined;
  /** Only where the character before the delimiter makes it an opener. */
  wordBoundary?: boolean;
}> = [
  /*
   * Order is precedence. Triple before double before single, and a fenced run before all
   * of them: `` `**a**` `` is code, not bold.
   */
  {
    pattern: /^`([^`\n]+)`/u,
    build: (match) => ({kind: 'code', text: match[1] ?? ''}),
  },
  {
    pattern: /^\[([^\][\n]+)\]\(([^()\s]+)\)/u,
    build: (match) => {
      const href = match[2] ?? '';
      if (!isPublicLink(href)) {
        return undefined;
      }
      return {kind: 'link', href, parts: parseInline(match[1] ?? '')};
    },
  },
  {
    pattern: /^\*\*\*(?!\s)([^\n]+?)(?<!\s)\*\*\*/u,
    build: (match) => ({
      kind: 'strong',
      parts: [{kind: 'em', parts: parseInline(match[1] ?? '')}],
    }),
  },
  {
    pattern: /^\*\*(?!\s)([^\n]+?)(?<!\s)\*\*/u,
    build: (match) => ({kind: 'strong', parts: parseInline(match[1] ?? '')}),
  },
  {
    pattern: /^__(?!\s)([^\n]+?)(?<!\s)__/u,
    build: (match) => ({kind: 'strong', parts: parseInline(match[1] ?? '')}),
    wordBoundary: true,
  },
  {
    pattern: /^~~(?!\s)([^\n]+?)(?<!\s)~~/u,
    build: (match) => ({kind: 'del', parts: parseInline(match[1] ?? '')}),
  },
  {
    pattern: /^\*(?!\s)([^*\n]+?)(?<!\s)\*/u,
    build: (match) => ({kind: 'em', parts: parseInline(match[1] ?? '')}),
  },
  {
    pattern: /^_(?!\s)([^_\n]+?)(?<!\s)_(?!\w)/u,
    build: (match) => ({kind: 'em', parts: parseInline(match[1] ?? '')}),
    wordBoundary: true,
  },
];

/**
 * A paragraph or a label, cut into the runs it is made of.
 *
 * The two-word rule that keeps this from mangling code and arithmetic: a delimiter needs
 * **something after it and something before it that is not a space**. `2 * 3 * 4` is not
 * italics, and neither is a `*` left alone in a sentence — and `_` is only a delimiter at
 * the start of a word, so `snake_case_name` survives, which is the case a model writing
 * about code hits constantly.
 */
export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let run = '';
  let at = 0;

  const flush = (): void => {
    if (run.length > 0) {
      out.push({kind: 'text', text: run});
      run = '';
    }
  };

  while (at < text.length) {
    const rest = text.slice(at);
    let matched = false;
    for (const rule of INLINE_RULES) {
      const match = rule.pattern.exec(rest);
      if (match === null) {
        continue;
      }
      if (
        rule.wordBoundary === true &&
        at > 0 &&
        /\w/u.test(text[at - 1] ?? '')
      ) {
        continue;
      }
      const built = rule.build(match);
      if (built === undefined) {
        continue;
      }
      flush();
      out.push(built);
      at += match[0].length;
      matched = true;
      break;
    }
    if (matched) {
      continue;
    }
    run += text[at] ?? '';
    at += 1;
  }

  flush();
  return out;
}
