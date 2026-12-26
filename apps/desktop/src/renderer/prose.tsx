/**
 * An answer, as the window draws it.
 *
 * The parsing lives in `markdown.ts`; this file only turns what it returns into elements,
 * which is why the two are separate. Nothing here writes HTML: a run of text is a React
 * text node, a strong run is a `<strong>`, and a link is an `<a>` whose address the main
 * process agreed to open. The window holds no HTML of its own, and an answer cannot add
 * any — `<script>` in a model's reply is characters on the screen, which is what it was
 * before Markdown support and what it stays.
 *
 * One behaviour is worth knowing rather than discovering. A link does not navigate: this
 * window *is* the app, and a page in its place would be the end of the conversation. The
 * address goes to the main process, which holds the one copy of the rule about which
 * schemes a desktop should hand to the operating system.
 */
import {Fragment, createElement, memo} from 'react';

import {CopyButton} from './CopyButton';
import {parse, parseInline} from './markdown';
import type {Alignment, Block, Inline, ListItem} from './markdown';
import {callTauri} from './tauri';

function CodeBlock({text, lang}: {text: string; lang?: string}) {
  return (
    <div className="code">
      <div className="code-head">
        <span className="code-lang">{lang ?? 'code'}</span>
        <CopyButton text={text} label="Copy the block" />
      </div>
      <pre className="code-body">
        <code>{text}</code>
      </pre>
    </div>
  );
}

/**
 * A public address, handed to the desktop rather than followed.
 *
 * `href` is kept so the pointer, the status bar and the keyboard all treat it as a link,
 * and the click is cancelled because following it here would replace the app. The address
 * itself was validated when it was parsed — only `http` and `https` reach this component
 * — and the main process checks the scheme again, because a renderer is the part of an
 * app that runs other people's text.
 */
function LinkRun({href, parts}: {href: string; parts: readonly Inline[]}) {
  return (
    <a
      className="prose-link"
      href={href}
      rel="noreferrer"
      onClick={(event) => {
        event.preventDefault();
        void callTauri('app.openExternal', {url: href}).then(
          (res) => {
            if (!res.ok) {
              console.warn(
                'Could not open external link:',
                res.message ?? href,
              );
            }
          },
          (error: unknown) => {
            console.warn('Could not open external link:', error);
          },
        );
      }}
    >
      <Runs parts={parts} />
    </a>
  );
}

/** Inline runs: the words, and the four things Markdown sets them in. */
function Runs({parts}: {parts: readonly Inline[]}) {
  return (
    <>
      {parts.map((part, at) => {
        switch (part.kind) {
          case 'text':
            return <Fragment key={at}>{part.text}</Fragment>;
          case 'code':
            return (
              <code className="inline-code" key={at}>
                {part.text}
              </code>
            );
          case 'strong':
            return (
              <strong key={at}>
                <Runs parts={part.parts} />
              </strong>
            );
          case 'em':
            return (
              <em key={at}>
                <Runs parts={part.parts} />
              </em>
            );
          case 'del':
            return (
              <del key={at}>
                <Runs parts={part.parts} />
              </del>
            );
          case 'link':
            return <LinkRun key={at} href={part.href} parts={part.parts} />;
        }
      })}
    </>
  );
}

function Item({item}: {item: ListItem}) {
  return (
    <li>
      <Runs parts={parseInline(item.text)} />
      {item.blocks.length === 0 ? null : <Blocks blocks={item.blocks} />}
    </li>
  );
}

/**
 * A list, drawn as a list.
 *
 * The marker is the browser's rather than a character this file writes: `- ` in front of
 * an item was the bug, and a `<ul>` is what a screen reader announces as "list of three
 * items" instead of reading three lines that happen to start with a hyphen.
 */
function ListBlock({block}: {block: Extract<Block, {kind: 'list'}>}) {
  const item = (entry: ListItem, at: number) => <Item key={at} item={entry} />;
  if (block.ordered) {
    return (
      <ol
        className="prose-list"
        {...(block.start === 1 ? {} : {start: block.start})}
      >
        {block.items.map(item)}
      </ol>
    );
  }
  return <ul className="prose-list">{block.items.map(item)}</ul>;
}

function alignOf(align: Alignment | undefined): {textAlign?: Alignment} {
  /* Alignment is data from the answer, so it is a style rather than a class. */
  return align === undefined ? {} : {textAlign: align};
}

function TableBlock({block}: {block: Extract<Block, {kind: 'table'}>}) {
  return (
    /*
     * Scrolls sideways rather than squeezing: a four-column comparison in a 66ch bubble
     * has nowhere to put its columns, and a table whose columns are 12 characters wide is
     * the same unreadable text with borders.
     */
    <div className="prose-table-wrap">
      <table className="prose-table">
        <thead>
          <tr>
            {block.head.map((cell, at) => (
              <th key={at} style={alignOf(block.align[at])}>
                <Runs parts={parseInline(cell)} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, at) => (
            <tr key={at}>
              {row.map((cell, column) => (
                <td key={column} style={alignOf(block.align[column])}>
                  <Runs parts={parseInline(cell)} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The element for a heading level, capped at the six HTML has.
 *
 * Written as a tag name rather than a chain of `h1`…`h6` branches: the level is data from
 * the answer, and six copies of the same element is six places to forget a class.
 */
function Heading({level, text}: {level: number; text: string}) {
  const tag = `h${String(Math.min(Math.max(level, 1), 6))}`;
  return createElement(
    tag,
    {className: 'prose-heading'},
    <Runs parts={parseInline(text)} />,
  );
}

function BlockView({block}: {block: Block}) {
  switch (block.kind) {
    case 'code':
      return (
        <CodeBlock
          text={block.text}
          {...(block.lang === undefined ? {} : {lang: block.lang})}
        />
      );
    case 'heading':
      /*
       * A real heading at the level the answer wrote. The stylesheet keeps it the size of
       * a label, because inside a bubble it is one — but the level is what lets a screen
       * reader jump between the sections of a long answer instead of hearing every word.
       */
      return <Heading level={block.level} text={block.text} />;
    case 'paragraph':
      return (
        <p className="prose-p">
          <Runs parts={parseInline(block.text)} />
        </p>
      );
    case 'list':
      return <ListBlock block={block} />;
    case 'quote':
      return (
        <blockquote className="prose-quote">
          <Blocks blocks={block.blocks} />
        </blockquote>
      );
    case 'table':
      return <TableBlock block={block} />;
    case 'rule':
      return <hr className="prose-rule" />;
  }
}

function Blocks({blocks}: {blocks: readonly Block[]}) {
  return (
    <>
      {blocks.map((block, at) => (
        <BlockView key={at} block={block} />
      ))}
    </>
  );
}

export const Prose = memo(function Prose({text}: {text: string}) {
  return (
    <div className="prose">
      <Blocks blocks={parse(text)} />
    </div>
  );
});
