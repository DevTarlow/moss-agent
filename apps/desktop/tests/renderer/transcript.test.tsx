import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it} from 'vitest';

import type {Live} from '../../src/renderer/useAgent';
import type {PendingGate, SessionEvent} from '@moss/core';
import {Transcript} from '../../src/renderer/Transcript';

const SESSION = 's1';
const AT = '2026-06-01T12:00:00.000Z';
const NOTHING_STREAMING: Live = {text: '', reasoning: ''};
/*
 * The run-again arrow's own name. It is a glyph rather than a word, so the accessible name
 * is what the markup says about it — and the tooltip repeats the old words, which is why a
 * search for "Run again" would answer the wrong question.
 */
const RUN_AGAIN = 'aria-label="Run this message again"';

function render(
  events: SessionEvent[],
  gates: PendingGate[] = [],
  live: Live = NOTHING_STREAMING,
): string {
  return renderToStaticMarkup(
    <Transcript
      events={events}
      gates={gates}
      live={live}
      scripted={false}
      onRetry={() => undefined}
      onOpenSettings={() => undefined}
      onAnswer={() => undefined}
    />,
  );
}

const said = (text: string, extra: Partial<SessionEvent> = {}): SessionEvent =>
  ({
    id: 'm1',
    sessionId: SESSION,
    at: AT,
    turnId: 't1',
    type: 'assistant.message',
    author: 'Moss',
    text,
    ...extra,
  }) as SessionEvent;

const DELETE: SessionEvent = {
  id: 'c1',
  sessionId: SESSION,
  at: AT,
  turnId: 't1',
  type: 'tool.call',
  callId: 'call-1',
  tool: 'delete_file',
  args: {path: 'notes.txt'},
};

const GATE: PendingGate = {
  callId: 'call-1',
  tool: 'delete_file',
  args: {path: 'notes.txt'},
  hint: 'This removes notes.txt for good; there is no bin to get it back from.',
  preview: {
    beforeLabel: 'you have now',
    before: 'line one\nline two',
    note: '18 bytes',
  },
};

describe('the transcript', () => {
  it('draws an answer as it was said', () => {
    expect(render([said('It has two lines.')])).toContain('It has two lines.');
  });

  /*
   * The time, which the log always had and the window never drew.
   *
   * Asserted through `datetime` rather than through the visible text: the shape of a clock
   * time belongs to the person's locale (12:00 or 12:00 PM for the same instant), so the
   * machine-readable attribute is the only stable claim here. That it is *read* and not
   * merely stored is the point — an `at` on every event that nothing renders is the state
   * this started in.
   */
  it('stamps a message with when it was said', () => {
    const html = render([said('It has two lines.')]);
    expect(html).toContain('class="stamp"');
    /* React writes the attribute as `dateTime`; HTML reads attribute names without case,
       so the DOM's `datetime` is set either way — `verify` reads it off a real window. */
    expect(html.replace(/dateTime=/g, 'datetime=')).toContain(
      `datetime="${AT}"`,
    );
    const shown =
      /<time class="stamp"[^>]*>([^<]*)<\/time>/.exec(html)?.[1] ?? '';
    expect(shown.length).toBeGreaterThan(0);
  });

  it('names the day once, above the first message of it', () => {
    const later = '2026-06-01T14:30:00.000Z';
    const sameDay = render([
      said('first', {id: 'a'}),
      said('second', {id: 'b', at: later}),
    ]);
    expect(sameDay.split('class="day-break"').length - 1).toBe(1);

    const nextDay = render([
      said('first', {id: 'a'}),
      said('second', {id: 'b', at: '2026-06-02T09:00:00.000Z'}),
    ]);
    expect(nextDay.split('class="day-break"').length - 1).toBe(2);
  });

  /* The result is the second half of the call above it, milliseconds later. Two clocks
     under one call is the same fact told twice. */
  it('does not stamp the result of a call', () => {
    const result: SessionEvent = {
      id: 'r4',
      sessionId: SESSION,
      at: AT,
      turnId: 't1',
      type: 'tool.result',
      callId: 'call-4',
      tool: 'read_file',
      ok: true,
      result: 'ok',
    };
    expect(render([result])).not.toContain('class="stamp"');
  });

  it('folds a thought behind the number it cost', () => {
    const html = render([
      said('It has two lines.', {reasoning: 'counting', reasoningMs: 12_000}),
    ]);
    expect(html).toContain('Thought for 12s');
    /* Folded, not shown: the reasoning is inside a <details>, not in front of the answer. */
    expect(html).toContain('<details');
    expect(html.indexOf('Thought for 12s')).toBeLessThan(
      html.indexOf('It has two lines.'),
    );
  });

  it('names the tool and its argument on one row', () => {
    const html = render([DELETE]);
    expect(html).toContain('delete_file');
    expect(html).toContain('path: notes.txt');
  });

  /*
   * One row per call, with what it returned folded underneath.
   *
   * A result used to be a row of its own with a 220-character slice of its text in the
   * open: a web turn of two calls drew four rows and a screen of page text between the
   * question and the answer. The pair is one row now and the output is a disclosure that
   * starts closed, which is what every harness the person has used looks like.
   */
  it('folds a result into the call above it', () => {
    const answered = (
      ok: boolean,
      result: string,
      id: string,
    ): SessionEvent[] => [
      DELETE,
      {
        id,
        sessionId: SESSION,
        at: AT,
        turnId: 't1',
        type: 'tool.result',
        callId: 'call-1',
        tool: 'delete_file',
        ok,
        result,
      },
    ];

    const done = render(answered(true, 'x'.repeat(400), 'r7'));
    expect(done.split('class="row row-tool"').length - 1).toBe(1);
    expect(done).not.toContain('class="row row-result"');
    expect(done).toContain('class="result-more"');
    // Closed: a `<details open>` would put the whole output back on screen.
    expect(done).not.toContain('<details class="result-more" open');
    expect(done).toContain('400 characters');

    /*
     * A refusal is the one result that stays in the open. It is the line that explains why
     * the next call changed tack, and hiding it hides the reason the turn went the way it
     * did.
     */
    const refused = render(answered(false, 'refused: not in this Space', 'r8'));
    expect(refused).toContain('refused: not in this Space');
    expect(refused).not.toContain('class="result-more"');
  });

  /*
   * A finished call is quiet, and everything that is not finished is not.
   *
   * The quietness is CSS, so what a test can hold is the decision that turns it on: a
   * successful call, and only that. A refused call going quiet would hide the one word
   * down the whole transcript worth finding, and a card waiting is the turn standing
   * still waiting for an answer.
   */
  it('keeps a call that went fine quiet, and a refused one loud', () => {
    const answered = (ok: boolean, id: string): SessionEvent[] => [
      DELETE,
      {
        id,
        sessionId: SESSION,
        at: AT,
        turnId: 't1',
        type: 'tool.result',
        callId: 'call-1',
        tool: 'delete_file',
        ok,
        result: ok ? 'gone' : 'refused',
      },
    ];
    expect(render(answered(true, 'r5'))).toContain('tool-quiet');
    expect(render(answered(false, 'r6'))).not.toContain('tool-quiet');
    /* Still running, and parked on a card: both say something the person needs. */
    expect(render([DELETE])).not.toContain('tool-quiet');
    expect(render([DELETE], [GATE])).not.toContain('tool-quiet');
  });

  /*
   * The card is the whole reason the gate exists: a person approving a deletion has to
   * see what is being deleted, and a card that named a file and a verb would be asking
   * them to agree to something they cannot see.
   */
  it('shows the change the card is asking about', () => {
    const html = render([DELETE], [GATE]);
    expect(html).toContain('no bin to get it back from');
    expect(html).toContain('you have now');
    expect(html).toContain('line one');
    expect(html).toContain('line two');
    expect(html).toContain('18 bytes');
    expect(html).toContain('Approve');
    expect(html).toContain('Decline');
  });

  it('says a card is waiting once, outside the stream', () => {
    expect(render([DELETE], [GATE])).toContain('1 approval is waiting');
    expect(render([DELETE], [GATE, {...GATE, callId: 'x'}])).toContain(
      '2 approvals are waiting',
    );
    expect(render([DELETE])).not.toContain('approval is waiting');
  });

  it('marks a tool result that nobody gave', () => {
    const synthetic: SessionEvent = {
      id: 'r1',
      sessionId: SESSION,
      at: AT,
      turnId: 't1',
      type: 'tool.result',
      callId: 'call-9',
      tool: 'read_file',
      ok: true,
      result: 'closed',
      synthetic: true,
    };
    expect(render([synthetic])).toContain('unanswered:');
  });

  /*
   * A result too long for its row is offered rather than truncated. For an agent that
   * works in files the result is usually the part worth reading, and the 220-character
   * ellipsis used to be the app deciding that on the person's behalf.
   */
  it('offers the whole of a long result, and says how much there is', () => {
    const body = 'x'.repeat(400);
    const result: SessionEvent = {
      id: 'r2',
      sessionId: SESSION,
      at: AT,
      turnId: 't1',
      type: 'tool.result',
      callId: 'call-2',
      tool: 'read_file',
      ok: true,
      result: body,
    };
    const html = render([result]);
    expect(html).toContain('<details');
    expect(html).toContain('400 characters');
    /* The whole thing is in the markup, behind the summary, not cut out of it. */
    expect(html).toContain(body);
  });

  it('leaves a short result as one line with no disclosure', () => {
    const result: SessionEvent = {
      id: 'r3',
      sessionId: SESSION,
      at: AT,
      turnId: 't1',
      type: 'tool.result',
      callId: 'call-3',
      tool: 'read_file',
      ok: true,
      result: 'ok',
    };
    const html = render([result]);
    expect(html).not.toContain('result-more');
    expect(html).toContain('ok');
  });

  it('offers the command and the way out when nothing is listening', () => {
    const html = renderToStaticMarkup(
      <Transcript
        events={[]}
        gates={[]}
        live={NOTHING_STREAMING}
        scripted={false}
        model={{
          ok: false,
          url: 'http://127.0.0.1:8080/v1',
          error: 'fetch failed',
          checkedAt: AT,
        }}
        start={{
          label: 'llama.cpp',
          command: 'llama-server -m model.gguf',
          notes: [],
        }}
        onRetry={() => undefined}
        onOpenSettings={() => undefined}
        onAnswer={() => undefined}
      />,
    );
    /* The address it tried, the reason, and the line to run. */
    expect(html).toContain('http://127.0.0.1:8080/v1');
    expect(html).toContain('fetch failed');
    expect(html).toContain('llama-server -m model.gguf');
    expect(html).toContain('Test again');
  });

  it('draws Undo for a checkpointed tool call and Undone once reverted', () => {
    const ckpt: SessionEvent = {
      id: 'ck1',
      sessionId: SESSION,
      at: AT,
      turnId: 't1',
      type: 'checkpoint.created',
      checkpointId: 'ckpt-1',
      callId: 'call-1',
      tool: 'delete_file',
      paths: ['notes.txt'],
    };
    const withUndo = renderToStaticMarkup(
      <Transcript
        events={[DELETE, ckpt]}
        gates={[]}
        live={NOTHING_STREAMING}
        scripted={false}
        onRetry={() => undefined}
        onOpenSettings={() => undefined}
        onAnswer={() => undefined}
        onUndo={async () => ({ok: true})}
      />,
    );
    expect(withUndo).toContain('Undo delete_file on notes.txt');

    const reverted: SessionEvent = {
      id: 'rv1',
      sessionId: SESSION,
      at: AT,
      type: 'checkpoint.reverted',
      checkpointId: 'ckpt-1',
      paths: ['notes.txt'],
    };
    const afterUndo = renderToStaticMarkup(
      <Transcript
        events={[DELETE, ckpt, reverted]}
        gates={[]}
        live={NOTHING_STREAMING}
        scripted={false}
        onRetry={() => undefined}
        onOpenSettings={() => undefined}
        onAnswer={() => undefined}
        onUndo={async () => ({ok: true})}
      />,
    );
    expect(afterUndo).toContain('undone');
    expect(afterUndo).not.toContain('Undo delete_file');
  });

  it('draws a recovery card when an interrupted turn is open', () => {
    const html = renderToStaticMarkup(
      <Transcript
        events={[said('partial')]}
        gates={[]}
        interrupted
        live={NOTHING_STREAMING}
        scripted={false}
        onRetry={() => undefined}
        onOpenSettings={() => undefined}
        onAnswer={() => undefined}
        onResumeInterrupted={() => undefined}
        onDismissInterrupted={() => undefined}
      />,
    );
    expect(html).toContain('stopped unexpectedly');
    expect(html).toContain('Resume');
    expect(html).toContain('Dismiss');
  });

  it('draws a collapsible delegation handoff card with trace button', () => {
    const handoff: SessionEvent = {
      id: 'h1',
      sessionId: SESSION,
      at: AT,
      turnId: 't1',
      type: 'bot.handoff',
      callId: 'c-handoff',
      fromBotId: 'moss',
      toBotId: 'ada',
      toBotName: 'Ada',
      task: 'Refactor the parser module',
      childSessionId: 'child-1',
      status: 'completed',
      summary: 'Refactored parse() and updated unit tests.',
    };
    const html = renderToStaticMarkup(
      <Transcript
        events={[handoff]}
        gates={[]}
        live={NOTHING_STREAMING}
        scripted={false}
        onRetry={() => undefined}
        onOpenSettings={() => undefined}
        onAnswer={() => undefined}
        onOpenSession={() => undefined}
      />,
    );
    expect(html).toContain('Ada');
    expect(html).toContain('Refactor the parser module');
    expect(html).toContain('Refactored parse() and updated unit tests.');
    expect(html).toContain('View delegated trace');
  });

  it('draws a structured question card when a bot asks the user', () => {
    const question: Extract<SessionEvent, {type: 'question.requested'}> = {
      id: 'qe1',
      sessionId: SESSION,
      at: AT,
      turnId: 't1',
      type: 'question.requested',
      callId: 'q1',
      question: 'Which target format should I emit?',
      options: ['JSON', 'YAML'],
      allowFreeform: true,
    };
    const html = renderToStaticMarkup(
      <Transcript
        events={[question]}
        gates={[]}
        questions={[question]}
        live={NOTHING_STREAMING}
        scripted={false}
        onRetry={() => undefined}
        onOpenSettings={() => undefined}
        onAnswer={() => undefined}
        onAnswerQuestion={() => undefined}
      />,
    );
    expect(html).toContain('Which target format should I emit?');
    expect(html).toContain('JSON');
    expect(html).toContain('YAML');
  });
});

/*
 * Copying and re-running, which are the two things a person wants from a message they
 * can already read.
 *
 * The names are asserted rather than the markup because the buttons carry no visible
 * word: an icon-only button whose accessible name is "Copy" on forty rows is forty
 * buttons a screen reader cannot tell apart.
 */
describe('what a message offers', () => {
  const asked = (
    text: string,
    extra: Partial<SessionEvent> = {},
  ): SessionEvent =>
    ({
      id: 'u1',
      sessionId: SESSION,
      at: AT,
      turnId: 't1',
      type: 'user.message',
      text,
      ...extra,
    }) as SessionEvent;

  const askAndAnswer = (again?: {running?: boolean}): string =>
    renderToStaticMarkup(
      <Transcript
        events={[
          asked('what is that song about?', {id: 'u1'}),
          said('It is a love song.'),
        ]}
        gates={[]}
        live={NOTHING_STREAMING}
        scripted={false}
        running={again?.running ?? false}
        onRetry={() => undefined}
        onOpenSettings={() => undefined}
        onAnswer={() => undefined}
        onRunAgain={() => undefined}
      />,
    );

  it('names each copy button by what it copies', () => {
    const html = askAndAnswer();
    expect(html).toContain('aria-label="Copy your message"');
    expect(html).toContain('aria-label="Copy the answer"');
    /*
     * The confirmation is a live region outside the button: a button's children are
     * presentational, so a `role="status"` inside one is not reliably announced.
     */
    expect(html).toContain('class="sr-only" role="status"');
  });

  it('offers to run the newest message again, and only that one', () => {
    const html = renderToStaticMarkup(
      <Transcript
        events={[
          asked('first question', {id: 'u1'}),
          said('first answer'),
          asked('second question', {id: 'u2'}),
          said('second answer', {id: 'm2'}),
        ]}
        gates={[]}
        live={NOTHING_STREAMING}
        scripted={false}
        onRetry={() => undefined}
        onOpenSettings={() => undefined}
        onAnswer={() => undefined}
        onRunAgain={() => undefined}
      />,
    );
    /*
     * Counted by the name the arrow carries rather than by its word: the button is a glyph
     * now, so a search for the text "Run again" would find the tooltip and pass whether or
     * not the button was drawn.
     */
    expect(html.split(RUN_AGAIN).length - 1).toBe(1);
  });

  it('withholds it while a turn runs', () => {
    expect(askAndAnswer({running: true})).not.toContain(RUN_AGAIN);
  });

  it('withholds it while a card or a question is waiting', () => {
    const waiting = renderToStaticMarkup(
      <Transcript
        events={[asked('delete it'), DELETE]}
        gates={[GATE]}
        live={NOTHING_STREAMING}
        scripted={false}
        onRetry={() => undefined}
        onOpenSettings={() => undefined}
        onAnswer={() => undefined}
        onRunAgain={() => undefined}
      />,
    );
    // The card is the answer to a turn that is still standing still; sending a new
    // message would abandon it, so the button that would is not drawn.
    expect(waiting).toContain('This removes notes.txt for good');
    expect(waiting).not.toContain(RUN_AGAIN);
  });
});
