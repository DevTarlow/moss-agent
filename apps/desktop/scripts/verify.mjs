/*
 * `pnpm verify`: the window really opened, and it really works.
 *
 * A screenshot is a claim about a compositor; this is a claim about the app. It
 * boots the built window, attaches over the DevTools protocol and asks the page
 * three questions a broken build cannot answer: did React mount, does the
 * preload's bridge exist, and does a call through it come back with the install's
 * own facts. The event channel is checked too, because a bridge that answers
 * `call` and silently drops `onEvent` looks healthy until the first turn.
 *
 * Nothing here reads the DOM for content. A test that asserts the word "Space" is
 * on screen is a test that fails when somebody improves the wording, and passes
 * when the panel behind it is broken.
 */
import {spawn} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import electronPath from 'electron';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEBUG_PORT = 9222;
const TIMEOUT_MS = 20_000;

/** The page's own answer, evaluated inside the renderer. */
const PROBE = `(async () => {
  const info = await window.moss.call('app.info', undefined);
  const sessions = await window.moss.call('sessions.list', undefined);
  return JSON.stringify({
    title: document.title,
    panes: document.querySelectorAll('.pane').length,
    heads: [...document.querySelectorAll('.pane-head h2')].map((h) => h.textContent),
    bridge: typeof window.moss.call,
    eventChannel: typeof window.moss.onEvent,
    status: document.querySelector('.statusbar span')?.textContent ?? '',
    info,
    sessions: sessions.length,
  });
})()`;

async function targets() {
  const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
  return response.json();
}

async function waitForPage() {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const list = await targets();
      const page = list.find((entry) => entry.type === 'page');
      if (page !== undefined) {
        return page;
      }
    } catch {
      // The port is not listening yet, which is the first half-second of every
      // run rather than a failure.
    }
    await new Promise((ready) => setTimeout(ready, 250));
  }
  throw new Error(`No page target appeared within ${TIMEOUT_MS}ms.`);
}

/** One DevTools expression, waited for and returned by value. */
async function evaluate(webSocketDebuggerUrl, expression) {
  const socket = new WebSocket(webSocketDebuggerUrl);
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
              message.result.exceptionDetails.exception?.description ?? 'threw',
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

const userDataDir = await mkdtemp(join(tmpdir(), 'moss-verify-'));
const child = spawn(
  electronPath,
  ['.', `--remote-debugging-port=${DEBUG_PORT}`],
  {
    cwd: appRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, MOSS_USER_DATA_DIR: userDataDir},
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

let failure;
try {
  const page = await waitForPage();
  const answer = JSON.parse(await evaluate(page.webSocketDebuggerUrl, PROBE));

  const problems = [];
  if (answer.panes !== 3) {
    problems.push(`expected 3 panes, drew ${answer.panes}`);
  }
  if (answer.bridge !== 'function') {
    problems.push('window.moss.call is not there');
  }
  if (answer.eventChannel !== 'function') {
    problems.push('window.moss.onEvent is not there');
  }
  if (answer.info?.name !== 'Moss Agent') {
    problems.push(`app.info came back as ${JSON.stringify(answer.info)}`);
  }
  if (answer.sessions !== 0) {
    problems.push(`expected no conversations yet, got ${answer.sessions}`);
  }
  /*
   * The status line is the one place a pushed event lands. It is read for
   * whether the push arrived, not for what it said: the fallback is the word
   * this file puts there before any event, so anything else means the main
   * process reached the window on the second channel.
   */
  if (answer.status === 'Starting' || answer.status.length === 0) {
    problems.push('no event arrived on moss:event');
  }

  console.log('title      ', answer.title);
  console.log('panes      ', answer.heads.join(' | '));
  console.log('endpoint   ', answer.info?.modelUrl);
  console.log('data dir   ', answer.info?.dataDir);
  console.log('core       ', answer.info?.coreVersion);

  if (problems.length > 0) {
    failure = new Error(problems.join('; '));
  }
} catch (error) {
  failure = error;
}

child.kill('SIGTERM');
await rm(userDataDir, {recursive: true, force: true}).catch(() => undefined);

if (failure !== undefined) {
  console.error('\nFAIL:', failure.message);
  for (const complaint of complaints) {
    console.error(complaint);
  }
  process.exit(1);
}

console.log(
  '\nPASS: the window mounted, answered two calls and carried its events.',
);
process.exit(0);
