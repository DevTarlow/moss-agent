/**
 * An answer, as the window draws it.
 *
 * This model writes fenced code on nearly every turn that matters, and the transcript
 * used to render it as literal backticks inside a `pre-wrap` bubble — so a coding agent
 * showed code that could not be read, could not be copied and, at a glance, was not
 * distinguishable from prose. What is supported here is deliberately small: fenced
 * blocks, inline code, and everything else exactly as it was written. A markdown library
 * would be a dependency, a parser and an HTML sink in a window that has none of the
 * three, to render bold text in a chat transcript.
 *
 * The parser is separate from the rendering so that it can be tested without a DOM, and
 * so that a half-written answer parses the same way a finished one does: a fence with no
 * closing run yet is still a code block, because that is what the person is watching.
 */
import {Fragment} from 'react';

import {CopyButton} from './CopyButton';

export type Segment =
  | {kind: 'text'; text: string}
  | {kind: 'code'; text: string; lang?: string};

const OPENING_FENCE = /^```([\w#+.-]*)\s*$/;
const CLOSING_FENCE = /^```\s*$/;

/**
 * The answer, cut into prose and code.
 *
 * Line-based rather than one regular expression, because the closing fence of a streamed
 * block has not arrived yet and a regex that requires it swallows the rest of the answer
 * into whichever state it was in when the string ended.
 */
export function segments(source: string): Segment[] {
  const out: Segment[] = [];
  let prose: string[] = [];
  let code: string[] | undefined;
  let lang: string | undefined;

  const flushProse = (): void => {
    const text = prose.join('\n');
    prose = [];
    if (text.length === 0) {
      /* An empty answer, or the blank line between two blocks, is not a paragraph. */
      return;
    }
    out.push({kind: 'text', text});
  };

  for (const line of source.split('\n')) {
    if (code === undefined) {
      const opening = OPENING_FENCE.exec(line);
      if (opening === null) {
        prose.push(line);
        continue;
      }
      flushProse();
      code = [];
      lang = opening[1] === '' ? undefined : opening[1];
      continue;
    }
    if (CLOSING_FENCE.test(line)) {
      out.push({
        kind: 'code',
        text: code.join('\n'),
        ...(lang === undefined ? {} : {lang}),
      });
      code = undefined;
      lang = undefined;
      continue;
    }
    code.push(line);
  }

  if (code === undefined) {
    flushProse();
  } else {
    /* Unclosed: still streaming. Code on screen beats a paragraph of half a program. */
    out.push({
      kind: 'code',
      text: code.join('\n'),
      ...(lang === undefined ? {} : {lang}),
    });
  }
  return out;
}

/** Inline code inside a paragraph, and everything else left alone. */
function inline(text: string): Array<string | {code: string}> {
  return text
    .split(/(`[^`\n]+`)/g)
    .filter((part) => part.length > 0)
    .map((part) =>
      part.length > 2 && part.startsWith('`') && part.endsWith('`')
        ? {code: part.slice(1, -1)}
        : part,
    );
}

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

export function Prose({text}: {text: string}) {
  return (
    <>
      {segments(text).map((segment, index) =>
        segment.kind === 'code' ? (
          <CodeBlock
            key={index}
            text={segment.text}
            {...(segment.lang === undefined ? {} : {lang: segment.lang})}
          />
        ) : (
          <Fragment key={index}>
            {inline(segment.text).map((part, at) =>
              typeof part === 'string' ? (
                <Fragment key={at}>{part}</Fragment>
              ) : (
                <code className="inline-code" key={at}>
                  {part.code}
                </code>
              ),
            )}
          </Fragment>
        ),
      )}
    </>
  );
}
