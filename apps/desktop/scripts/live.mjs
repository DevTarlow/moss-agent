/*
 * `pnpm live`: one real turn, against the model server you are running.
 *
 * Not in CI, and never in `verify`: this needs a server with a model loaded, and
 * what it proves is the half that a canned driver cannot — that the wire format,
 * the streaming, the reasoning and the tool-call shape match what llama.cpp
 * actually sends. A failure here is a fact about a specific build of a specific
 * server, so it reports what it saw rather than asserting only that it passed.
 *
 *   node scripts/live.mjs [--url http://127.0.0.1:8080/v1] [--shot dir]
 */
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import electronPath from 'electron';

import {withSandboxFlag} from './launch.mjs';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEBUG_PORT = 9223;
const TIMEOUT_MS = 120_000;

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined
    ? args[index + 1]
    : fallback;
};
const url = flag('--url', 'http://127.0.0.1:8080/v1');
const shotDir = flag('--shot', resolve(appRoot, '.moss-verify'));

const sleep = (ms) => new Promise((ready) => setTimeout(ready, ms));

async function pageTarget() {
  const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
  const list = await response.json();
  return list.find((entry) => entry.type === 'page');
}

async function send(method, params) {
  const page = await pageTarget();
  if (page === undefined) {
    throw new Error('no window to talk to');
  }
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((open, failed) => {
    socket.addEventListener('open', open, {once: true});
    socket.addEventListener('error', () => failed(new Error('CDP refused')), {
      once: true,
    });
  });
  try {
    return await new Promise((settle, fail) => {
      socket.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) {
          return;
        }
        if (message.result?.exceptionDetails !== undefined) {
          fail(
            new Error(
              message.result.exceptionDetails.exception?.description ??
                'the page threw',
            ),
          );
          return;
        }
        settle(message.result?.result?.value ?? message.result?.data);
      });
      socket.send(JSON.stringify({id: 1, method, params}));
    });
  } finally {
    socket.close();
  }
}

const evaluate = (expression) =>
  send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });

async function waitForWindow() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      if ((await evaluate("document.querySelectorAll('.pane').length")) === 3) {
        return;
      }
    } catch {
      // Not mounted yet.
    }
    await sleep(250);
  }
  throw new Error('the window did not mount');
}

const userDataDir = await mkdtemp(join(tmpdir(), 'moss-live-'));
const spaceDir = await mkdtemp(join(tmpdir(), 'moss-space-'));
await writeFile(
  join(spaceDir, 'notes.txt'),
  'the quick brown fox\nsecond line\n',
);
await writeFile(
  join(userDataDir, 'settings.json'),
  JSON.stringify({version: 1, modelUrl: url, spaceRoot: spaceDir}, null, 2),
);
const child = spawn(
  electronPath,
  withSandboxFlag(['.', `--remote-debugging-port=${DEBUG_PORT}`]),
  {
    cwd: appRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, MOSS_USER_DATA_DIR: userDataDir},
  },
);

const problems = [];
try {
  await waitForWindow();

  // Point the app at the server under test, then read what it says.
  const status = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('model.set', {url: ${JSON.stringify(url)}})))()`,
    ),
  );
  if (status.ok !== true) {
    throw new Error(`the server did not answer: ${String(status.error)}`);
  }
  console.log('model      ', status.model ?? '(unnamed)');
  console.log(
    'window     ',
    `${String(status.contextTokens)} tokens (${String(status.contextSource)})`,
  );
  console.log(
    'tools      ',
    status.tools === undefined ? 'not reported' : String(status.tools),
  );

  /*
   * A file journey: ask for a read, and require that the tool actually ran and the
   * result actually came back. This is the one thing a canned driver cannot show.
   */
  const read = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('turn.start', {text: 'Read notes.txt and tell me what the first line says.'})))()`,
    ),
  );
  const readEvents = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify((await window.moss.call('sessions.get', {sessionId: ${JSON.stringify(read.sessionId)}})).events))()`,
    ),
  );
  const calls = readEvents.filter((event) => event.type === 'tool.call');
  const results = readEvents.filter((event) => event.type === 'tool.result');
  console.log(
    'tools used ',
    calls.map((event) => event.tool).join(', ') || 'none',
  );
  if (!calls.some((event) => event.tool === 'read_file')) {
    problems.push(
      'the model answered without reading the file it was pointed at',
    );
  } else if (!results.some((event) => event.ok === true)) {
    problems.push(
      `the read failed: ${String(results[0]?.result ?? 'no result')}`,
    );
  }

  // One real turn. The question is short so a slow model still finishes.
  const started = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('turn.start', {text: 'In one sentence, what is two plus two?'})))()`,
    ),
  );
  const transcript = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('sessions.get', {sessionId: ${JSON.stringify(started.sessionId)}})))()`,
    ),
  );

  const answer = transcript.events.find(
    (event) => event.type === 'assistant.message',
  );
  const ending = transcript.events.at(-1);
  if (ending?.type !== 'turn.completed') {
    problems.push(
      `the turn ended as ${String(ending?.type)} (${String(ending?.message ?? ending?.code ?? '')})`,
    );
  }
  if (answer === undefined || answer.text.trim().length === 0) {
    problems.push('the model said nothing');
  } else {
    console.log('answer     ', JSON.stringify(answer.text.slice(0, 200)));
    /*
     * The characters are what the request replays next turn; the seconds are what the
     * window draws as "Thought for 4s" on a folded line. It is measured from the
     * deltas, so a real run is the only place that proves the number is a duration
     * rather than a zero.
     */
    const thinking =
      answer.reasoning === undefined
        ? 'none'
        : `${String(answer.reasoning.length)} characters`;
    console.log(
      'reasoning  ',
      answer.reasoningMs === undefined
        ? thinking
        : `${thinking}, ${(answer.reasoningMs / 1000).toFixed(1)}s to the first word`,
    );
  }

  /*
   * A gated journey: ask for something that changes the file. Whether the model
   * asks for the right tool is its own judgement, so a model that answers in prose
   * is recorded rather than failed — the app's half of this is the card, and the
   * card is only reachable if a call is proposed.
   */
  await evaluate(
    `(async () => { await window.moss.call('turn.start', {text: 'Replace the contents of notes.txt with the single line: rewritten'}); return 'ok'; })()`,
  );
  const gate = JSON.parse(
    await evaluate(
      `(async () => {
        const listed = await window.moss.call('sessions.list', undefined);
        for (const summary of listed) {
          const transcript = await window.moss.call('sessions.get', {sessionId: summary.id});
          const waiting = transcript.pendingGates[0];
          if (waiting !== undefined) return JSON.stringify({...waiting, sessionId: summary.id});
        }
        return JSON.stringify(null);
      })()`,
    ),
  );

  if (gate === null) {
    console.log(
      'gate       ',
      'the model proposed no change, so there was nothing to approve',
    );
  } else {
    await evaluate(
      `(async () => { await window.moss.call('turn.approve', {sessionId: ${JSON.stringify(gate.sessionId)}, callId: ${JSON.stringify(gate.callId)}, confirmed: true}); return 'ok'; })()`,
    );
    const after = await readFile(join(spaceDir, 'notes.txt'), 'utf8').catch(
      () => '',
    );
    console.log(
      'gate       ',
      `${gate.tool} approved; notes.txt now reads ${JSON.stringify(after.trim())}`,
    );
    if (!after.includes('rewritten')) {
      problems.push('the approved write did not reach the file');
    }
  }

  /*
   * Memory, which is the one thing that crosses conversations. Told the name in
   * one, asked for it in another: a 2B model with the file in front of it answered
   * with its own name, so this is the check that the fix holds.
   */
  await evaluate(
    `(async () => { await window.moss.call('turn.start', {text: 'My name is Tarlow. Remember that.'}); return 'ok'; })()`,
  );
  const recall = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('turn.start', {text: 'What is my name? Answer in one short sentence.'})))()`,
    ),
  );
  const recallEvents = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify((await window.moss.call('sessions.get', {sessionId: ${JSON.stringify(recall.sessionId)}})).events))()`,
    ),
  );
  const said = [...recallEvents]
    .reverse()
    .find((event) => event.type === 'assistant.message');
  const memoryBody = await readFile(
    join(userDataDir, 'memory.md'),
    'utf8',
  ).catch(() => '');
  console.log(
    'memory     ',
    JSON.stringify(
      memoryBody
        .split('\n')
        .filter((line) => line.startsWith('- '))
        .join(' | '),
    ),
  );
  console.log(
    'recall     ',
    JSON.stringify(String(said?.text ?? '').slice(0, 160)),
  );
  if (!/name is Tarlow/u.test(memoryBody)) {
    problems.push('the name never reached memory.md');
  }
  if (!/tarlow/iu.test(String(said?.text ?? ''))) {
    problems.push(
      'it did not know the name it was told in another conversation',
    );
  }

  // Open the conversation the way a person would, so the picture shows the turn.
  await evaluate(`(() => {
    const item = document.querySelector('.session-item');
    if (item !== null) item.click();
    return 'ok';
  })()`);
  await sleep(600);

  const picture = join(shotDir, 'live.png');
  await mkdir(shotDir, {recursive: true});
  const data = await send('Page.captureScreenshot', {format: 'png'});
  await writeFile(picture, Buffer.from(data, 'base64'));
  console.log('picture    ', picture);
} catch (error) {
  problems.push(error instanceof Error ? error.message : String(error));
}

child.kill('SIGTERM');
await rm(userDataDir, {recursive: true, force: true}).catch(() => undefined);
await rm(spaceDir, {recursive: true, force: true}).catch(() => undefined);

if (problems.length > 0) {
  console.error('\nFAIL:');
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  process.exit(1);
}

console.log('\nPASS: the real model answered through the app.');
process.exit(0);
