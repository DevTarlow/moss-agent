/*
 * `pnpm verify`: the window really opened, and it really works.
 *
 * A screenshot is a claim about a compositor; this is a claim about the app. It
 * boots the built window, attaches over the DevTools protocol and drives it the
 * way a person would — through the bridge, not through the DOM — then reloads the
 * page to prove the conversation came back from the log rather than from memory.
 *
 * Nothing here asserts wording. A test that looks for the phrase "Choose a folder"
 * fails when somebody improves the sentence, and passes when the panel behind it
 * is broken. It asserts structure and facts: how many panes, which methods
 * answered, whether a card survived a reload.
 */
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import electronPath from 'electron';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEBUG_PORT = 9222;
const TIMEOUT_MS = 20_000;

const sleep = (ms) => new Promise((ready) => setTimeout(ready, ms));

async function pageTarget() {
  const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
  const list = await response.json();
  return list.find((entry) => entry.type === 'page');
}

/** One DevTools expression, waited for and returned by value. */
async function evaluate(expression) {
  const page = await pageTarget();
  if (page === undefined) {
    throw new Error('no page target');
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
        const details = message.result?.exceptionDetails;
        if (details !== undefined) {
          fail(
            new Error(
              details.exception?.description ??
                details.exception?.value ??
                'the page threw',
            ),
          );
          return;
        }
        settle(message.result?.result?.value);
      });
      socket.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: {expression, awaitPromise: true, returnByValue: true},
        }),
      );
    });
  } finally {
    socket.close();
  }
}

/**
 * A picture of the window, taken by the browser engine rather than the compositor.
 *
 * An X11 grab on a Wayland session shows nothing at all — a black rectangle with a
 * cursor in it — so a screenshot taken that way is worse than none: it looks like
 * a window that failed to draw. `Page.captureScreenshot` asks the renderer, so it
 * works wherever the window is drawn.
 */
async function screenshot(file) {
  const page = await pageTarget();
  if (page === undefined) {
    throw new Error('there is no window to photograph');
  }
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((open, failed) => {
    socket.addEventListener('open', open, {once: true});
    socket.addEventListener('error', () => failed(new Error('CDP refused')), {
      once: true,
    });
  });

  try {
    const data = await new Promise((settle, fail) => {
      socket.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) {
          return;
        }
        if (typeof message.result?.data !== 'string') {
          fail(new Error('the engine returned no picture'));
          return;
        }
        settle(message.result.data);
      });
      socket.send(
        JSON.stringify({
          id: 1,
          method: 'Page.captureScreenshot',
          params: {format: 'png'},
        }),
      );
    });
    await mkdir(dirname(file), {recursive: true});
    await writeFile(file, Buffer.from(data, 'base64'));
  } finally {
    socket.close();
  }
}

/** Waits until the window has mounted, however many times it has been reloaded. */ async function waitForWindow() {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const panes = await evaluate("document.querySelectorAll('.pane').length");
      if (panes === 3) {
        return;
      }
    } catch {
      // Mid-reload the target is not there yet, which is expected rather than a
      // failure.
    }
    await sleep(250);
  }
  throw new Error(`the window did not mount within ${TIMEOUT_MS}ms`);
}

/** The last stored event of a conversation, and what the window drew for it. */
const LAST_EVENT = (sessionId) => `(async () => {
  const transcript = await window.moss.call('sessions.get', {sessionId: ${JSON.stringify(sessionId)}});
  const last = transcript.events[transcript.events.length - 1];
  return JSON.stringify({
    type: last?.type,
    code: last?.code ?? null,
    gates: transcript.pendingGates.length,
    events: transcript.events.length,
    tools: transcript.events.filter((e) => e.type === 'tool.call').map((e) => e.tool),
    cards: document.querySelectorAll('.card').length,
  });
})()`;

const userDataDir = await mkdtemp(join(tmpdir(), 'moss-verify-'));
const child = spawn(
  electronPath,
  ['.', `--remote-debugging-port=${DEBUG_PORT}`],
  {
    cwd: appRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, MOSS_USER_DATA_DIR: userDataDir, MOSS_SCRIPTED: '1'},
  },
);

const complaints = [];
child.stderr.on('data', (chunk) => {
  const text = String(chunk);
  // The Wayland/Vulkan notice is the compositor talking, not the app.
  if (!text.includes('ozone-platform=wayland')) {
    complaints.push(text.trim());
  }
});

const problems = [];
const check = (condition, sentence) => {
  if (!condition) {
    problems.push(sentence);
  }
};

let sessionId;
try {
  await waitForWindow();

  // The bridge, and what the install says about itself.
  const info = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('app.info', undefined)))()`,
    ),
  );
  check(
    info.name === 'Moss Agent',
    `app.info came back as ${JSON.stringify(info)}`,
  );
  check(
    typeof info.modelUrl === 'string' && info.modelUrl.endsWith('/v1'),
    `the endpoint was ${String(info.modelUrl)}`,
  );

  // A turn: the log gets a question, an answer and an ending.
  const started = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('turn.start', {text: 'Say hello'})))()`,
    ),
  );
  sessionId = started.sessionId;
  check(
    typeof sessionId === 'string',
    'a turn did not answer with a conversation id',
  );

  const answered = JSON.parse(await evaluate(LAST_EVENT(sessionId)));
  check(
    answered.type === 'turn.completed',
    `the first turn ended as ${answered.type}`,
  );
  check(answered.tools.includes('read_file'), 'the turn drew no tool call');

  /*
   * Open the conversation the way a person would, from the rail. The bridge calls
   * above are the app's own door, so the window has no idea which conversation
   * they touched until it is told — clicking is what tells it.
   */
  await evaluate(`(() => {
    const item = document.querySelector('.session-item');
    if (item !== null) item.click();
    return 'ok';
  })()`);
  await sleep(400);

  // A gated call parks the turn: a card, and no ending.
  await evaluate(
    `(async () => { await window.moss.call('turn.start', {sessionId: ${JSON.stringify(sessionId)}, text: 'Please delete notes.txt'}); return 'ok'; })()`,
  );
  const parked = JSON.parse(await evaluate(LAST_EVENT(sessionId)));
  check(parked.gates === 1, `expected one waiting card, got ${parked.gates}`);
  check(
    parked.type === 'approval.requested',
    `the parked turn ended as ${parked.type}`,
  );
  check(parked.cards === 1, `the window drew ${parked.cards} cards`);

  // A picture of the state worth looking at: a turn, a tool line and a card.
  const shot = resolve(appRoot, '.moss-verify/window.png');
  await screenshot(shot).catch((error) => {
    problems.push(`could not photograph the window: ${error.message}`);
  });

  // Reload. The card has to come back from the log, not from memory.
  await evaluate('location.reload()');
  await waitForWindow();
  const afterReload = JSON.parse(
    await evaluate(`(async () => {
      const listed = await window.moss.call('sessions.list', undefined);
      const newest = listed[0];
      if (newest === undefined) {
        return JSON.stringify({sessions: 0});
      }
      const transcript = await window.moss.call('sessions.get', {sessionId: newest.id});
      return JSON.stringify({sessions: listed.length, gates: transcript.pendingGates.length, events: transcript.events.length, cards: document.querySelectorAll('.card').length});
    })()`),
  );
  check(
    afterReload.sessions === 1,
    `the rail listed ${afterReload.sessions} conversations after a reload`,
  );
  check(
    afterReload.gates === 1,
    `the card did not survive the reload (${afterReload.gates} waiting)`,
  );
  check(
    afterReload.cards === 1,
    `the reloaded window drew ${afterReload.cards} cards`,
  );

  // Answering it resumes the turn and it finishes.
  const gate = JSON.parse(
    await evaluate(`(async () => {
      const transcript = await window.moss.call('sessions.get', {sessionId: ${JSON.stringify(sessionId)}});
      return JSON.stringify(transcript.pendingGates[0] ?? null);
    })()`),
  );
  check(gate?.callId !== undefined, 'there was no card to answer');
  await evaluate(
    `(async () => { await window.moss.call('turn.approve', {sessionId: ${JSON.stringify(sessionId)}, callId: ${JSON.stringify(gate?.callId ?? '')}, confirmed: true}); return 'ok'; })()`,
  );
  const resumed = JSON.parse(await evaluate(LAST_EVENT(sessionId)));
  check(
    resumed.type === 'turn.completed',
    `the answered turn ended as ${resumed.type}`,
  );
  check(resumed.gates === 0, 'the card was still waiting after being answered');

  // A failing turn is reported as a failure, not as an empty answer.
  await evaluate(
    `(async () => { await window.moss.call('turn.start', {sessionId: ${JSON.stringify(sessionId)}, text: 'this will fail'}); return 'ok'; })()`,
  );
  const failed = JSON.parse(await evaluate(LAST_EVENT(sessionId)));
  check(
    failed.type === 'turn.failed',
    `the failing turn ended as ${failed.type}`,
  );
  check(
    failed.code === 'model',
    `the failure was coded ${String(failed.code)}`,
  );

  console.log('window     ', `3 panes, endpoint ${info.modelUrl}`);
  console.log(
    'turn       ',
    `${answered.events} events, tool ${answered.tools.join(', ')}`,
  );
  console.log(
    'card       ',
    `drew ${parked.cards}, survived reload, ${resumed.events} events after answering`,
  );
  console.log('failure    ', `${failed.type} / ${String(failed.code)}`);
  console.log('picture    ', shot);
} catch (error) {
  problems.push(error instanceof Error ? error.message : String(error));
}

child.kill('SIGTERM');
await rm(userDataDir, {recursive: true, force: true}).catch(() => undefined);

if (problems.length > 0) {
  console.error('\nFAIL:');
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  for (const complaint of complaints) {
    console.error(complaint);
  }
  process.exit(1);
}

console.log(
  '\nPASS: a turn ran, a card parked and survived a reload, and both were answered.',
);
process.exit(0);
