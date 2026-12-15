/**
 * A driver with no model behind it.
 *
 * It exists so the turn machine can be finished, tested and looked at before a
 * model server is part of the picture: the log, the streaming, the tool lines and
 * the approval round trip are all exercised by canned events, so a failure in
 * them is never a failure of the model. It also stays useful as a fixture — a
 * test that wants a parked card should not need a server to produce one.
 *
 * The script is chosen by words in the person's message, which is a demo rig's
 * privilege and nothing else's. Nothing in the shipped path reads it that way
 * once the real client replaces it.
 */
import type {
  DriverEvent,
  DriverResume,
  DriverRun,
  TurnDriver,
} from './driver.js';

/** Long enough that the window draws a stream rather than a jump. */
const CHUNK_MS = 6;

const sleep = (ms: number): Promise<void> =>
  new Promise((ready) => setTimeout(ready, ms));

/** Splits an answer into chunks a real token stream would be mistaken for. */
function chunks(text: string): string[] {
  const size = 6;
  const out: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    out.push(text.slice(index, index + size));
  }
  return out;
}

/**
 * What a scripted response thought before it spoke.
 *
 * The model this app is built for fills `reasoning_content` on ordinary turns, so
 * the window folds a thinking bubble and then says how long it took. A scripted turn
 * with no thinking in it would be the one shape that never shows that, so it has
 * some — canned, like everything else here.
 */
const THOUGHT =
  'They asked about the file. Read it first, then say what the second line is ' +
  'rather than guessing at it.';

async function* thought(): AsyncGenerator<DriverEvent> {
  for (const chunk of chunks(THOUGHT)) {
    yield {type: 'reasoning', text: chunk, partial: true};
    await sleep(CHUNK_MS);
  }
}

/**
 * A canned answer with an example of everything the transcript draws.
 *
 * It exists for `verify`, which types "show me the markdown" at a real window and reads the
 * elements back: a heading, a nested list, a strong run, a table with a right-aligned
 * column, a link and a fenced block. Words rather than a fixture file, because the thing
 * being proved is what the window does with an answer — not what an answer should say.
 */
const MARKDOWN_ANSWER = [
  '## What the file holds',
  'The **lyrics** are on the band\u2019s own site, saved to `your-love-is-king-lyrics.txt`.',
  '',
  '- the song is by **Sade**',
  '- it appears on *Diamond Life*',
  '  - released in January 1984',
  '- the words are *not* on a lyrics farm',
  '',
  '| Item | Value |',
  '| --- | ---: |',
  '| Lines | 34 |',
  '| Source | [sade.com](https://www.sade.com/lyrics/your-love-is-king) |',
  '',
  '```ts',
  'const lines = 34;',
  '```',
].join('\n');

export function createScriptedDriver(): TurnDriver {
  return {
    async *run(input: DriverRun): AsyncGenerator<DriverEvent> {
      yield {type: 'step'};
      yield* thought();

      const opening = 'Let me look at that.';
      for (const chunk of chunks(opening)) {
        yield {type: 'text', text: chunk, partial: true};
        await sleep(CHUNK_MS);
      }
      yield {type: 'message', text: opening, reasoning: THOUGHT};

      /* Markdown in an answer, so a booted window can be asked what it drew. */
      if (/markdown/i.test(input.text)) {
        yield {type: 'message', text: MARKDOWN_ANSWER, reasoning: THOUGHT};
        yield {type: 'done'};
        return;
      }

      if (/fail/i.test(input.text)) {
        yield {
          type: 'error',
          message: 'The model server stopped answering halfway through.',
          code: 'model',
        };
        return;
      }

      /*
       * A delete is gated, so this parks: the engine records the card and the turn
       * ends with no terminal event, which is exactly the shape a reload has to
       * rebuild from the log alone.
       */
      if (/delete/i.test(input.text)) {
        const callId = 'call_delete_1';
        yield {
          type: 'tool.call',
          callId,
          tool: 'delete_file',
          args: {path: 'notes.txt'},
        };
        yield {
          type: 'approval.request',
          callId,
          tool: 'delete_file',
          args: {path: 'notes.txt'},
          hint: 'This removes notes.txt for good; there is no bin to get it back from.',
          // The real card reads this from the file; the scripted one has no file.
          preview: {
            beforeLabel: 'you have now',
            before: 'line one\nline two',
            note: '18 bytes',
          },
        };
        return;
      }

      yield {
        type: 'tool.call',
        callId: 'call_read_1',
        tool: 'read_file',
        args: {path: 'notes.txt'},
      };
      yield {
        type: 'tool.result',
        callId: 'call_read_1',
        tool: 'read_file',
        ok: true,
        result: 'line one\nline two',
      };

      yield* thought();
      const answer = 'It has two lines; the second one says "line two".';
      for (const chunk of chunks(answer)) {
        yield {type: 'text', text: chunk, partial: true};
        await sleep(CHUNK_MS);
      }
      yield {type: 'message', text: answer, reasoning: THOUGHT};
      yield {type: 'done'};
    },

    async *resume(input: DriverResume): AsyncGenerator<DriverEvent> {
      yield {type: 'step'};

      for (const decision of input.decisions) {
        yield {
          type: 'tool.result',
          callId: decision.callId,
          tool: 'delete_file',
          ok: decision.confirmed,
          result: decision.confirmed
            ? 'Deleted notes.txt.'
            : 'The person declined. The file is still there.',
        };
      }

      const declined = input.decisions.some((decision) => !decision.confirmed);
      const answer = declined
        ? 'Fair enough — I left the file alone.'
        : 'Done: it is gone.';
      yield* thought();
      for (const chunk of chunks(answer)) {
        yield {type: 'text', text: chunk, partial: true};
        await sleep(CHUNK_MS);
      }
      yield {type: 'message', text: answer, reasoning: THOUGHT};
      yield {type: 'done'};
    },
  };
}
