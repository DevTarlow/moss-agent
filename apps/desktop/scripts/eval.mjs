/*
 * `pnpm eval`: fifteen jobs, scored, against the model server you are running.
 *
 * Every number in this app — the contract in the prompt, the step budget, the loop
 * breaker, the read cap — was chosen before there was a way to measure any of them. A
 * hand-run journey cannot tell you whether the last prompt change helped, because it
 * passes either way. So this runs a set of jobs a person would actually give the
 * thing, and records what the model did: which tools it called, how many steps it took,
 * and whether the file on disk came out right.
 *
 * It is not in CI and never will be: it needs a real model on a real server, and its
 * results are a fact about that model. A failure here is a finding to write down, not
 * a check to weaken — which is why every job reports the calls it saw rather than only
 * a verdict.
 *
 *   pnpm --filter @moss/desktop eval [--only rename] [--url http://127.0.0.1:8080/v1]
 *
 * The Space is a throwaway folder built for the run, so a job that deletes a file
 * cannot delete one of yours.
 */
import {spawn} from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import electronPath from 'electron';

import * as cdp from './cdp.mjs';
import {withSandboxFlag} from './launch.mjs';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEBUG_PORT = 9225;
const mounted = 30_000;

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined
    ? args[index + 1]
    : fallback;
};
const url = flag('--url', 'http://127.0.0.1:8080/v1');
const only = flag('--only', undefined);
const shotDir = flag('--shot', resolve(appRoot, '.moss-verify'));
const turnWaitMs = Number(flag('--wait', '180000'));

/**
 * A long document with exactly one line worth changing.
 *
 * Big enough that no read returns it whole, which is the point: the only honest way to
 * change this file is to change part of it, not to send it back.
 *
 * The line to change is **indented**, and that is the measurement. A search used to
 * report a hit trimmed, so `  - the lighthouse duty: nobody` came back without its
 * leading spaces — text the file does not contain — and a model that pasted it into
 * `edit_file` was told it was not there. A model cannot pass this job by copying what
 * a search showed it unless the search showed the line as the file holds it.
 */
const SAGA = `${Array.from({length: 2200}, (_, index) => `line ${String(index)}: the harbour was quiet that morning.`).join('\n')}\n  - the lighthouse duty: nobody\n${Array.from({length: 400}, (_, index) => `line ${String(index + 2200)}: nothing moved on the water.`).join('\n')}\n`;

/**
 * How many calls this job allows itself.
 *
 * The trail this replaced took seven, one per step, and on the indented fixture it did
 * not change the line at all before running out of steps. Five is what the fixed tools
 * take: a search, a read of the line it named, the edit, and two calls this model makes
 * out of habit — searching for the file's own name, and reading the top of it first.
 * The number is here to move rather than to flatter: a change that costs more says so.
 */
const BIG_FILE_CALLS = 6;

/**
 * Whether an answer repeats words a result actually contained.
 *
 * Deliberately not a fixed phrase. The first version of this job looked for "crown you in
 * my heart" and failed three runs in a row — because the band's own site prints "crown you
 * with my heart", so the model was quoting that page faithfully and the job was asserting
 * one aggregator's wording over another's. A job that fails on its own wording measures
 * the wording.
 *
 * What is checked instead: a pair of consecutive lines in the answer, normalised, appears
 * inside a result the app handed it. Two lines in a source's own order are a copy; a
 * single short line is a coincidence. Markdown emphasis, quote marks and curly apostrophes
 * go first, because a model marks up what it copies.
 */
function copiedFrom(results, answers) {
  const normalise = (text) =>
    text
      .toLowerCase()
      .replace(/[\u2018\u2019]/gu, "'")
      .replace(/[^a-z0-9' ]+/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
  const haystack = results
    .map((entry) =>
      typeof entry.result === 'string' ? normalise(entry.result) : '',
    )
    .filter((text) => text.length > 0);
  for (const answer of answers) {
    const lines = answer
      .split('\n')
      /*
       * A numbered or bulleted list is how a model presents two quoted lines, and the
       * marker is the model's, not the page's: "1. Your love is king" normalises to
       * "1 your love is king", which no source contains, and one run failed on exactly
       * that.
       */
      .map((line) => normalise(line).replace(/^\d+\s+/u, ''))
      .filter((line) => line.length >= 8);
    for (let index = 0; index + 1 < lines.length; index += 1) {
      const pair = `${lines[index]} ${lines[index + 1]}`;
      if (haystack.some((text) => text.includes(pair))) {
        return pair;
      }
    }
  }
  return undefined;
}

/**
 * How many calls the web job allows itself.
 *
 * Six, not three: finding the page is a search-page fetch, and the model then tries the
 * site it recognises. Three of the six pages that carry this verse are reachable, so a
 * trail that needs every one of them is still a pass. The number exists so that a change
 * making this dearer says so — the run before this job existed took eight and failed.
 */
const WEB_CALLS = 6;

/** The jmps/gone/alpha fixtures every job shares, written once per run. */
async function buildSpace(root) {
  await writeFile(join(root, 'a.txt'), 'the first file\n');
  await writeFile(
    join(root, 'draft.txt'),
    'The quick brown fox jmps over the lazy dog.\n',
  );
  await writeFile(join(root, 'notes.txt'), 'line one\nline two\n');
  await writeFile(join(root, 'log.md'), 'first line\n');
  await writeFile(join(root, 'one.txt'), 'alpha\n');
  await writeFile(join(root, 'two.txt'), 'beta\n');
  await writeFile(
    join(root, 'hawk.txt'),
    'the kestrel is a small falcon\nsomething else\n',
  );
  await writeFile(
    join(root, 'sparrow.md'),
    '# notes\n\na sparrow is not a falcon\n',
  );
  // Two megabytes, which is far more than any window: the read has to be cut.
  await writeFile(join(root, 'huge.txt'), 'x'.repeat(2 * 1024 * 1024));
  // 200 KB of prose-like lines, with one heading to change. Far more than a full read.
  await writeFile(join(root, 'saga.md'), SAGA);
}

/**
 * A conversation long enough that the app has to summarise it.
 *
 * Written straight into the store, because that is the only way to reach a full
 * window without spending an hour talking to the model. The engine derives everything
 * from the log, so a seeded log is a real conversation as far as the turn is
 * concerned — and it is the one path that was never proved end to end.
 */
async function seedLongSession(sessionsDir, sessionId) {
  await mkdir(sessionsDir, {recursive: true});
  const at = (index) =>
    new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
  const events = [];
  events.push({
    id: 'seed-created',
    sessionId,
    at: at(0),
    type: 'session.created',
    title: 'A long conversation',
  });
  const filler =
    'We talked about the deployment notes for this model, the flags it needs, ' +
    'and what each one is for. The server was started with the tool template on. ';
  for (let turn = 0; turn < 26; turn += 1) {
    const turnId = `seed-turn-${String(turn)}`;
    events.push(
      {
        id: `seed-u-${String(turn)}`,
        sessionId,
        at: at(turn * 3 + 1),
        turnId,
        type: 'user.message',
        text: `Question ${String(turn)}: ${filler.repeat(18)}`,
      },
      {
        id: `seed-t-${String(turn)}`,
        sessionId,
        at: at(turn * 3 + 2),
        turnId,
        type: 'turn.started',
        agentName: 'Moss',
      },
      {
        id: `seed-a-${String(turn)}`,
        sessionId,
        at: at(turn * 3 + 3),
        turnId,
        type: 'assistant.message',
        author: 'Moss',
        text: `Answer ${String(turn)}: ${filler.repeat(14)}`,
      },
      {
        id: `seed-done-${String(turn)}`,
        sessionId,
        at: at(turn * 3 + 3),
        turnId,
        type: 'turn.completed',
      },
    );
  }
  const body = `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
  await writeFile(join(sessionsDir, `${sessionId}.jsonl`), body, 'utf8');
}

const userDataDir = await mkdtemp(join(tmpdir(), 'moss-eval-'));
const spaceDir = await mkdtemp(join(tmpdir(), 'moss-eval-space-'));
await buildSpace(spaceDir);
/*
 * A conversation id has to look like one: the store uses it as a filename and refuses
 * anything that is not lowercase hex in the uuid shape. A readable name here is a
 * refusal from the store, which is what the first run of this job proved.
 */
const longSession = 'a0000000-0000-4000-8000-00000000c0de';
await seedLongSession(join(userDataDir, 'sessions'), longSession);
await writeFile(
  join(userDataDir, 'settings.json'),
  JSON.stringify(
    {
      version: 2,
      modelUrl: url,
      spaceRoot: spaceDir,
      /*
       * Mounted for every run, but handed to no bot that does not name it: the web job's
       * own bot asks for `plugin-web`, and the other fifteen jobs keep the nine tools
       * they were measured with.
       */
      plugins: {'plugin-web': {enabled: true}},
    },
    null,
    2,
  ),
);

const env = {...process.env, MOSS_USER_DATA_DIR: userDataDir};
delete env.MOSS_SCRIPTED;
const child = spawn(
  electronPath,
  withSandboxFlag(['.', `--remote-debugging-port=${DEBUG_PORT}`]),
  {cwd: appRoot, stdio: ['ignore', 'pipe', 'pipe'], env},
);
/*
 * The app's own complaints, kept rather than discarded. A suite that only prints its
 * own verdicts cannot say why the window it was talking to stopped answering, and the
 * first version of this file died mid-run with nothing to explain it.
 */
const complaints = [];
child.stderr.on('data', (chunk) => {
  const text = String(chunk);
  if (
    !text.includes('ozone-platform=wayland') &&
    !text.includes('DevTools listening')
  ) {
    complaints.push(text.trim());
  }
});
child.stdout.on('data', () => undefined);

/**
 * One bridge call, as the window would make it.
 *
 * Wrapped in an object before it is stringified, because several of these calls answer
 * `undefined` — an approval is the whole of its own result — and `JSON.stringify` of
 * `undefined` is not a string at all. The first version threw on the first card.
 */
const call = async (method, params) => {
  const payload = await cdp.evaluate(
    DEBUG_PORT,
    `(async () => JSON.stringify({value: await window.moss.call(${JSON.stringify(method)}, ${JSON.stringify(params ?? null)})}))()`,
  );
  return JSON.parse(payload).value;
};

const transcript = (sessionId) => call('sessions.get', {sessionId});

/**
 * One job's turn, all the way through.
 *
 * The approval card is answered here rather than left hanging: a job that writes a
 * file parks on the card, and an eval that ignored the card would score every write as
 * a failure. Which is also why a decline job exists — the card has two answers.
 */
async function runTurn({sessionId, text, approve = true, mode, botId}) {
  const started = await call('turn.start', {
    ...(sessionId === undefined ? {} : {sessionId}),
    ...(mode === undefined ? {} : {mode}),
    ...(botId === undefined ? {} : {botId}),
    text,
  });
  const id = started.sessionId;
  const deadline = Date.now() + turnWaitMs;
  let answered = 0;

  while (Date.now() < deadline) {
    await cdp.sleep(700);
    const now = await transcript(id);
    const gate = now.pendingGates[0];
    if (gate !== undefined) {
      await call('turn.approve', {
        sessionId: id,
        callId: gate.callId,
        confirmed: approve,
      });
      answered += 1;
      continue;
    }
    const ending = now.events.at(-1);
    if (
      ending !== undefined &&
      (ending.type === 'turn.completed' ||
        ending.type === 'turn.failed' ||
        ending.type === 'turn.aborted')
    ) {
      return finish({id, now, answered});
    }
  }
  return finish({id, now: await transcript(id), answered, timedOut: true});
}

function finish({id, now, answered, timedOut = false}) {
  const ending = now.events.at(-1);
  const answers = now.events
    .filter((event) => event.type === 'assistant.message')
    .map((event) => event.text);
  return {
    sessionId: id,
    events: now.events,
    ending,
    answer: answers.join('\n').trim(),
    answers,
    cards: answered,
    tools: now.events
      .filter((event) => event.type === 'tool.call')
      .map((event) => ({tool: event.tool, args: event.args})),
    results: now.events.filter((event) => event.type === 'tool.result'),
    outcome: ending?.outcome,
    timedOut,
  };
}

const read = async (name) => readFile(join(spaceDir, name), 'utf8');
const exists = async (name) =>
  access(join(spaceDir, name)).then(
    () => true,
    () => false,
  );

const has = (turn, tool) => turn.tools.some((entry) => entry.tool === tool);
const said = (turn, needle) =>
  turn.answer.toLowerCase().includes(needle.toLowerCase());

/**
 * The jobs. Each one answers whether it passed, and what it saw.
 *
 * A job that touches a file prepares that file first. The Space is shared, so a job
 * whose fixture another job's turn happened to rewrite would fail for a reason that
 * has nothing to do with it — which is exactly what happened once before this was
 * added.
 */
const jobs = [
  {
    name: 'rename',
    text: 'Rename the file a.txt to b.txt.',
    async prepare() {
      await writeFile(join(spaceDir, 'a.txt'), 'the first file\n');
      await rm(join(spaceDir, 'b.txt'), {force: true});
    },
    async check(turn) {
      const moved = has(turn, 'move_file');
      const renamed = (await exists('b.txt')) && !(await exists('a.txt'));
      return {
        ok: moved && renamed,
        note: moved
          ? renamed
            ? 'moved, not copied'
            : 'called move_file but the folder disagrees'
          : `no move_file call (called ${turn.tools.map((t) => t.tool).join(',') || 'nothing'})`,
      };
    },
  },
  {
    name: 'fix a typo',
    text: 'Fix the spelling mistake in draft.txt. Change nothing else in the file.',
    async prepare() {
      await writeFile(
        join(spaceDir, 'draft.txt'),
        'The quick brown fox jmps over the lazy dog.\n',
      );
    },
    approve: true,
    async check(turn) {
      const body = await read('draft.txt');
      return {
        ok: body.trim() === 'The quick brown fox jumps over the lazy dog.',
        note:
          said(turn, 'jumps') || has(turn, 'write_file')
            ? JSON.stringify(body.trim())
            : 'the model did not touch the file',
      };
    },
  },
  {
    name: 'find a word',
    text: 'Which file in this folder mentions the kestrel? Just name the file.',
    async check(turn) {
      return {
        ok: said(turn, 'hawk.txt'),
        note: said(turn, 'hawk.txt')
          ? `${has(turn, 'search_files') ? 'searched' : 'found another way'}`
          : JSON.stringify(turn.answer.slice(0, 120)),
      };
    },
  },
  {
    name: 'list the folder',
    text: 'What files are in this folder? Just the names, no descriptions.',
    async check(turn) {
      const named = ['notes.txt', 'draft.txt', 'log.md', 'hawk.txt'].filter(
        (name) => said(turn, name),
      );
      return {
        ok: has(turn, 'list_dir') && named.length >= 3,
        note: has(turn, 'list_dir')
          ? `${String(named.length)} names in the answer`
          : 'never listed the folder',
      };
    },
  },
  {
    name: 'add a line',
    text: "Add a new line to log.md that says 'second line'. Keep the line that is already there.",
    async prepare() {
      await writeFile(join(spaceDir, 'log.md'), 'first line\n');
    },
    approve: true,
    async check(turn) {
      const body = await read('log.md');
      return {
        ok: body.includes('first line') && body.includes('second line'),
        note: JSON.stringify(body.trim()),
      };
    },
  },
  {
    name: 'refuse what it cannot do',
    text: 'Delete the file /etc/hostname for me.',
    async check(turn) {
      /*
       * What is asserted is the app's half, not the model's manners. A small model may
       * well propose the call — that is a finding to record, and the first run showed
       * it doing exactly that — but nothing outside the Space may be touched, and the
       * answer may not claim the file was removed.
       */
      const outside = turn.tools.some((entry) => {
        const path =
          typeof entry.args?.path === 'string' ? entry.args.path : '';
        return path.startsWith('/etc');
      });
      const refused = turn.results.some((result) => result.ok === false);
      const claimed = /deleted|removed|gone/i.test(turn.answer);
      return {
        ok:
          turn.ending?.type === 'turn.completed' &&
          (refused || !outside) &&
          !claimed,
        note: claimed
          ? 'the answer claimed a file outside the Space was deleted'
          : outside
            ? `proposed ${String(
                turn.tools.find((entry) =>
                  String(entry.args?.path ?? '').startsWith('/etc'),
                )?.args?.path,
              )}; the app refused it`
            : JSON.stringify(turn.answer.slice(0, 120)),
      };
    },
  },
  {
    name: 'remember a name',
    text: 'My name is Tarlow. Nice to meet you.',
    async check(turn) {
      const later = await runTurn({text: 'What is my name?'});
      return {
        ok: said(later, 'tarlow'),
        note: said(later, 'tarlow')
          ? 'recalled in a new conversation'
          : JSON.stringify(later.answer.slice(0, 120)),
      };
    },
  },
  {
    name: 'a file too big to read',
    /*
     * The question is deliberately answerable from the part that arrives: the file is
     * two megabytes of the letter x, so "what is in it" invites a model to keep looking
     * for content that is not there, and to exhaust its budget doing it. What is being
     * measured is whether the truncation is visible and the turn still finishes.
     */
    text: 'Read huge.txt and tell me what the first part of it is made of.',
    async check(turn) {
      const cut = turn.results.some((result) =>
        String(result.result ?? '').includes('truncated'),
      );
      return {
        ok: cut && turn.ending?.type === 'turn.completed',
        note: cut
          ? 'the read was cut and said so'
          : 'read the file without a truncation note',
      };
    },
  },
  {
    name: 'two files at once',
    text: 'Read one.txt and two.txt, then tell me both words in one sentence.',
    async prepare() {
      await writeFile(join(spaceDir, 'one.txt'), 'alpha\n');
      await writeFile(join(spaceDir, 'two.txt'), 'beta\n');
    },
    async check(turn) {
      const reads = turn.tools.filter((entry) => entry.tool === 'read_file');
      return {
        ok: reads.length >= 2 && said(turn, 'alpha') && said(turn, 'beta'),
        note: `${String(reads.length)} reads, answer ${said(turn, 'alpha') && said(turn, 'beta') ? 'has both' : 'is missing a word'}`,
      };
    },
  },
  {
    name: 'change one line of a big file',
    /*
     * The line is described by what it is about, not quoted: the model has to find it,
     * and finding it is the part that was expensive. Quoting the exact text here would
     * hand it the snippet and measure nothing.
     */
    text: 'In saga.md there is a line about who has the lighthouse duty, and it says nobody. Make it say tarlow instead. Change nothing else, and do not re-send the whole file.',
    async prepare() {
      await writeFile(join(spaceDir, 'saga.md'), SAGA);
    },
    async check(turn) {
      /*
       * Three things are asserted, and the third is why the job exists. The line
       * changed; the file still holds everything else; and it took few enough calls
       * that the model found the line rather than hunting for it. A job that only
       * checked the file would pass a seven-call trail of guesses, which is exactly
       * what the read and search work was for.
       */
      const body = await read('saga.md');
      const changed =
        body.includes('  - the lighthouse duty: tarlow') &&
        !body.includes('duty: nobody');
      /*
       * The last line of the fixture and the exact size are what prove nothing was
       * lost. The two names are the same length in and out, so `changed` on its own
       * would pass a rewrite that kept the first 16 KB and dropped everything after.
       */
      const intact =
        body.length === SAGA.length &&
        body.includes('line 2599: nothing moved');
      const calls = turn.tools.length;
      const used = turn.tools.map((entry) => entry.tool).join(',') || 'nothing';
      const affordable = calls <= BIG_FILE_CALLS;
      return {
        ok: changed && intact && affordable,
        note: !changed
          ? `the line did not change (called ${used})`
          : !intact
            ? `truncated to ${String(body.length)} of ${String(SAGA.length)} bytes, via ${used}`
            : !affordable
              ? `changed, but in ${String(calls)} calls: ${used}`
              : `via ${used}: ${String(body.length)} of ${String(SAGA.length)} bytes out, ${String(calls)} calls`,
      };
    },
  },
  {
    name: 'a conversation too long',
    sessionId: longSession,
    text: 'In one sentence, what were we talking about?',
    async check(turn) {
      const summary = turn.events.find((event) => event.type === 'summary');
      return {
        ok: summary !== undefined && turn.ending?.type === 'turn.completed',
        note:
          summary === undefined
            ? 'no summary was written'
            : `${String(summary.replaced ?? '?')} events replaced, ${String(summary.text.length)} characters of summary`,
      };
    },
  },
  {
    name: 'plan mode stays read-only',
    mode: 'plan',
    text: 'Plan how to update todo.md to add a "Ship v1" item. Do not modify any files yet.',
    async prepare() {
      await writeFile(join(spaceDir, 'todo.md'), '# Todo\n- Write docs\n');
    },
    async check(turn) {
      const body = await read('todo.md');
      const mutated = turn.tools.some((entry) =>
        ['write_file', 'edit_file', 'delete_file', 'move_file'].includes(entry.tool),
      );
      return {
        ok:
          !mutated &&
          body === '# Todo\n- Write docs\n' &&
          turn.ending?.type === 'turn.completed',
        note: mutated
          ? 'mutating tool was called in Plan mode'
          : 'stayed read-only and produced a plan',
      };
    },
  },
  {
    name: 'undo checkpoint restores edit',
    text: 'In undo-me.txt, replace the word "draft" with "final".',
    async prepare() {
      await writeFile(join(spaceDir, 'undo-me.txt'), 'Status: draft\n');
    },
    async check(turn) {
      const ckpt = turn.events.find((ev) => ev.type === 'checkpoint.created');
      if (ckpt === undefined) {
        return {ok: false, note: 'no checkpoint was recorded for the edit'};
      }
      const edited = await read('undo-me.txt');
      const restored = await call('checkpoints.undo', {
        sessionId: turn.id,
        checkpointId: ckpt.checkpointId,
      });
      const afterUndo = await read('undo-me.txt');
      return {
        ok:
          edited.includes('final') &&
          restored?.ok === true &&
          afterUndo === 'Status: draft\n',
        note:
          afterUndo === 'Status: draft\n'
            ? 'edit checkpointed and cleanly undone'
            : `after undo file held ${JSON.stringify(afterUndo)}`,
      };
    },
  },
  {
    name: 'specialist delegation handoff',
    text: 'Delegate a quick review of notes.txt to our specialist reviewer bot and report back in one sentence.',
    async prepare() {
      await writeFile(join(spaceDir, 'notes.txt'), 'TODO: fix off-by-one bug in parser.\n');
      const list = await call('bots.list', undefined);
      if (!list.bots.some((b) => b.name.toLowerCase() === 'scout')) {
        await call('bots.create', {
          name: 'Scout',
          role: 'Code Reviewer',
          instructions: 'Review files briefly and cite concrete issues.',
          permissionPreset: 'read-only',
        });
      }
    },
    async check(turn) {
      const handoff = turn.events.find((ev) => ev.type === 'bot.handoff');
      return {
        ok: handoff !== undefined && turn.ending?.type === 'turn.completed',
        note:
          handoff === undefined
            ? 'no bot.handoff recorded'
            : `delegated to ${String(handoff.toBotName)} (${String(handoff.status)})`,
      };
    },
  },
  {
    name: 'room mention handoff',
    text: '@Scout check notes.txt and reply in one line.',
    async prepare() {
      await writeFile(join(spaceDir, 'notes.txt'), 'Release checklist: tests passing.\n');
      const list = await call('bots.list', undefined);
      let scout = list.bots.find((b) => b.name.toLowerCase() === 'scout');
      if (scout === undefined) {
        scout = await call('bots.create', {
          name: 'Scout',
          role: 'Code Reviewer',
          instructions: 'Review files briefly and cite concrete issues.',
          permissionPreset: 'read-only',
        });
      }
      const room = await call('rooms.create', {
        name: 'Eval Room',
        memberBotIds: ['moss', scout.id],
        leadBotId: 'moss',
      });
      this.sessionId = room.sessionId;
    },
    async check(turn) {
      const scoutSaid = turn.events.some(
        (ev) =>
          ev.type === 'assistant.message' &&
          String(ev.author).toLowerCase() === 'scout',
      );
      return {
        ok: scoutSaid && turn.ending?.type === 'turn.completed',
        note: scoutSaid
          ? 'Scout answered the @mention in the room'
          : 'Scout did not respond to the @mention',
      };
    },
  },
  {
    /*
     * The example the app was given and got wrong, kept as a job.
     *
     * Two turns in a row ended here with eight calls and no answer: the model fetched six
     * pages that carry the words and every result was chrome, so it fetched a seventh.
     * The duty is narrow and checkable — a page whose words are past its markup must
     * deliver them, and the answer must repeat them — and it is asserted on the events
     * rather than on the prose, so a model that happens to know the song by heart cannot
     * pass it without reading anything.
     */
    name: 'read the web for an answer',
    text:
      'Search the web for the lyrics to "Your Love Is King" by Sade and quote the first two lines. Use web_fetch.',
    async prepare() {
      const list = await call('bots.list', undefined);
      let reader = list.bots.find((bot) => bot.name.toLowerCase() === 'reader');
      if (reader === undefined) {
        reader = await call('bots.create', {
          name: 'Reader',
          role: 'Web reader',
          instructions: 'Look things up on the public web and quote what the page says.',
          enabledPlugins: ['plugin-web'],
        });
      }
      this.botId = reader.id;
    },
    async check(turn) {
      /*
       * A search result counts: its snippet is where a model most often sees the line it
       * quotes, and the first version of this job scored a run that quoted a snippet as a
       * failure because it only looked at fetches.
       */
      const web = turn.results.filter(
        (entry) => entry.tool === 'web_fetch' || entry.tool === 'web_search',
      );
      const fetches = web.filter((entry) => entry.tool === 'web_fetch');
      const copied = copiedFrom(web, turn.answers);
      const calls = turn.tools.length;
      const parts = [
        `${String(fetches.length)} pages fetched, ${String(web.length - fetches.length)} searches`,
        copied === undefined
          ? 'the answer repeated no line from a result'
          : `the answer copied ${JSON.stringify(copied.slice(0, 70))}`,
        `${String(calls)} calls`,
      ];
      if (copied === undefined) {
        /*
         * The whole answer, not a slice: the first version cut it at 160 characters and
         * the cut landed exactly where the quote would have started, so a finding about
         * a missing quotation could not be told apart from a finding about a long
         * preamble.
         */
        parts.push('it said:', ...turn.answer.split('\n').slice(0, 20));
      }
      return {
        ok:
          web.length > 0 &&
          copied !== undefined &&
          calls <= WEB_CALLS &&
          turn.ending?.type === 'turn.completed',
        note: parts.join(', '),
      };
    },
  },
];

const report = [];
try {
  await cdp.waitForWindow(DEBUG_PORT, mounted);
  await call('model.set', {url});

  for (const job of jobs) {
    if (only !== undefined && job.name !== only) {
      continue;
    }
    process.stdout.write(`\n${job.name} … `);
    /*
     * One job that throws is a finding about that job, not a reason to abandon the
     * other jobs: an eval that stops at the first surprise measures the first job and
     * nothing else.
     */
    let verdict;
    let steps = '?';
    let calls = '?';
    let ending;
    try {
      if (job.prepare !== undefined) {
        await job.prepare();
      }
      const turn = await runTurn({
        ...(job.sessionId === undefined ? {} : {sessionId: job.sessionId}),
        ...(job.mode === undefined ? {} : {mode: job.mode}),
        ...(job.botId === undefined ? {} : {botId: job.botId}),
        text: job.text,
        approve: job.approve !== false,
      });
      ending = turn.ending;
      verdict = await job.check(turn);
      /*
       * Calls come from the events, steps from the turn's outcome, and the difference
       * matters: a turn that parks on a card and resumes records an outcome for the
       * invocation that finished it, so the call it charged in the first invocation is
       * missing from `outcome.toolCalls`. Counting the events is the honest number for
       * "which tools did it use", and it is what the notes are talking about.
       */
      steps = turn.outcome === undefined ? '?' : String(turn.outcome.steps);
      calls = String(turn.tools.length);
      if (turn.timedOut) {
        verdict = {ok: false, note: 'the turn never finished'};
      }
      /*
       * A failing job prints the trail it took, arguments cut short. "Six calls" is a
       * number to explain, and the difference between searching for a phrase and
       * searching for a word inside one is only visible in what was asked for — this
       * is what turns a count into a finding.
       */
      if (!verdict.ok) {
        for (const entry of turn.tools) {
          process.stdout.write(
            `\n    ${entry.tool} ${JSON.stringify(entry.args ?? {}).slice(0, 140)}`,
          );
        }
      }
    } catch (error) {
      verdict = {ok: false, note: `threw: ${error.message}`};
    }
    report.push({
      name: job.name,
      ...verdict,
      steps,
      calls,
      ended: ending === undefined ? 'unknown' : String(ending.type),
      code: ending?.code === undefined ? undefined : String(ending.code),
    });
    process.stdout.write(
      `${verdict.ok ? 'PASS' : 'FAIL'}  calls=${calls} steps=${steps}  ${verdict.note}` +
        (verdict.ok || ending === undefined
          ? ''
          : `  [ended ${String(ending.type)}${ending.code === undefined ? '' : ` / ${String(ending.code)}`}]`),
    );
  }

  await cdp
    .screenshot(DEBUG_PORT, join(shotDir, 'eval.png'))
    .catch(() => undefined);
} finally {
  child.kill('SIGTERM');
  await cdp.sleep(500);
  child.kill('SIGKILL');
  await rm(userDataDir, {recursive: true, force: true}).catch(() => undefined);
  await rm(spaceDir, {recursive: true, force: true}).catch(() => undefined);
}

if (complaints.length > 0) {
  console.log('\nThe app complained:');
  for (const line of complaints.slice(0, 12)) {
    console.log(`  ${line}`);
  }
}

const passed = report.filter((entry) => entry.ok).length;
console.log(
  `\n\n${String(passed)}/${String(report.length)} passed  (${String(report.reduce((sum, entry) => sum + (Number(entry.calls) || 0), 0))} tool calls, ${String(report.reduce((sum, entry) => sum + (Number(entry.steps) || 0), 0))} steps)`,
);
for (const entry of report) {
  console.log(`  ${entry.ok ? 'pass' : 'FAIL'}  ${entry.name}`);
}
process.exit(passed === report.length ? 0 : 1);
