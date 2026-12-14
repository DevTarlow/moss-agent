/*
 * Talking to a running window over the DevTools protocol.
 *
 * Two checks need this and they need the same three things: find the page, evaluate
 * an expression in it, and photograph it. `verify` does it against the built
 * development app; `packaged` does it against the binary an installer would ship. A
 * second copy of this would drift, and the copy that drifts is the one nobody runs.
 *
 * The picture is taken by the renderer rather than the compositor on purpose: an X11
 * grab on a Wayland session is a black rectangle, which looks exactly like a window
 * that failed to draw.
 */
import {mkdir, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';

export const sleep = (ms) => new Promise((ready) => setTimeout(ready, ms));

export async function pageTarget(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  const list = await response.json();
  return list.find((entry) => entry.type === 'page');
}

async function connect(port) {
  const page = await pageTarget(port);
  if (page === undefined) {
    throw new Error(`nothing is listening on ${port} yet`);
  }
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((open, failed) => {
    socket.addEventListener('open', open, {once: true});
    socket.addEventListener('error', () => failed(new Error('CDP refused')), {
      once: true,
    });
  });
  return socket;
}

/**
 * One DevTools protocol call, for the few things `evaluate` cannot do.
 *
 * A key press is the reason: `KeyboardEvent` dispatched from page script is untrusted,
 * and an untrusted Escape does not close a native `<dialog>` — the browser handles that
 * key itself. `Input.dispatchKeyEvent` goes through the same pipeline as a real hand on a
 * real keyboard, so "Escape closes the sheet" is a fact rather than an assumption.
 */
export async function send(port, method, params) {
  const socket = await connect(port);
  try {
    return await new Promise((settle, fail) => {
      socket.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) {
          return;
        }
        if (message.error !== undefined) {
          fail(new Error(message.error.message ?? method));
          return;
        }
        settle(message.result);
      });
      socket.send(JSON.stringify({id: 1, method, params}));
    });
  } finally {
    socket.close();
  }
}

/** One expression, waited for and returned by value. */
export async function evaluate(port, expression) {
  const socket = await connect(port);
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

/** A picture of the window, written to a file. */
export async function screenshot(port, file) {
  const socket = await connect(port);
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

/**
 * Waits until the window has mounted.
 *
 * Three panes is the structural claim: a rail, a conversation and the Space. Counting
 * a phrase would pass on a window that had drawn its headings and nothing else.
 */
export async function waitForWindow(port, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const panes = await evaluate(
        port,
        "document.querySelectorAll('.pane').length",
      );
      if (panes === 3) {
        return;
      }
    } catch {
      // Mid-reload the target is not there yet, which is expected rather than a
      // failure.
    }
    await sleep(250);
  }
  throw new Error(`the window did not mount within ${timeoutMs}ms`);
}
