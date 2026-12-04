/**
 * The browser the app owns: one window, one persistent profile, one action at a time.
 *
 * This is the reach half of the desktop agent. Everything else acts inside the
 * Space; most of what a person means by "do it on my computer" happens in a
 * browser, and the pixel driver in `computer.ts` is the wrong tool for it —
 * clicking a screenshot cannot read a page, and a model that has to guess what
 * an aria-label says will guess wrong.
 *
 * Three decisions, and each is the reason the file exists rather than a script
 * somewhere:
 *
 * - **The profile persists.** `persist:marimo-browser` under the app's user data
 *   means somebody logs in once, in a window they can see, and the next turn
 *   finds them logged in. A non-persistent window would make every action after
 *   a login impossible.
 * - **It is the app's browser, not the person's.** It has its own partition, no
 *   preload, no Node, and it cannot read the app's session, its cookies or its
 *   profile. What it can reach is what the person logs into it.
 * - **One action at a time.** A queue, like the search window's: two turns
 *   driving one page would interleave clicks nobody asked for.
 */
import {BrowserWindow, session as electronSession} from 'electron';

/** The partition, so the profile survives a restart and is the app's own. */
const PARTITION = 'persist:marimo-browser';

/** How much of a page is read back, before the model is spending its window. */
const READ_CHARS = 12_000;

/**
 * The controls a read names, so `type` has something to aim at.
 *
 * Read in the page rather than derived from the body text, because a
 * placeholder never appears in `innerText`. Ten is the cap: a page with
 * hundreds of fields is a form, and the model needs the visible few.
 */
const FIELDS_SCRIPT = `(() => {
  const nodes = Array.from(
    document.querySelectorAll('input, textarea, select'),
  );
  const lines = [];
  const seen = new Set();
  for (const node of nodes) {
    const type =
      node instanceof HTMLSelectElement
        ? 'select'
        : node instanceof HTMLTextAreaElement
          ? 'textarea'
          : (node.getAttribute('type') || 'text');
    if (type === 'hidden') continue;
    const labels = node.labels
      ? Array.from(node.labels).map((label) => (label.textContent ?? '').trim())
      : [];
    const name =
      (node.getAttribute('aria-label') ?? '').trim() ||
      (node.getAttribute('placeholder') ?? '').trim() ||
      labels.find((text) => text.length > 0) ||
      (node.getAttribute('name') ?? '').trim() ||
      node.id;
    const line = name ? type + ': ' + name : type;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
    if (lines.length >= 10) break;
  }
  return lines;
})()`;

import type {BrowserCommand} from '@marimo/agent';

/** Every action the tool may ask for, and the answer it gets. */
export type BrowserAction = BrowserCommand;

export interface BrowserResult {
  ok: boolean;
  /** What the model reads: the page's text, or a sentence about what happened. */
  text: string;
  /** Where the window ended up, so a later action does not have to re-open. */
  url?: string;
}

/**
 * The window and the queue, with Electron injected behind a narrow port.
 *
 * The actions are tested against a stand-in `WebContents`, which is why the
 * interesting decisions — what a selector may be, what is read back, what an
 * unavailable window says — are in this file rather than in an `ipcMain`
 * handler.
 */
export class AppBrowser {
  private window: BrowserWindow | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;

  /** Runs one action after every action before it. */
  act(action: BrowserAction): Promise<BrowserResult> {
    const run = this.queue.then(
      () => this.perform(action),
      () => this.perform(action),
    );
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Destroys the window and refuses further actions. */
  dispose(): void {
    this.disposed = true;
    this.closeWindow();
  }

  /**
   * Destroys the window, and leaves the service usable.
   *
   * `close` is an action the model may ask for, so it must not be the same
   * thing as shutdown: a person who asked it to close the window and then asked
   * it to open a page found the browser permanently "shutting down".
   */
  private closeWindow(): void {
    const window = this.window;
    this.window = undefined;
    if (window !== undefined && !window.isDestroyed()) {
      window.destroy();
    }
  }

  private async perform(action: BrowserAction): Promise<BrowserResult> {
    if (this.disposed) {
      return {ok: false, text: 'The browser is shutting down.'};
    }
    try {
      if (action.kind === 'close') {
        this.closeWindow();
        return {ok: true, text: 'Closed the browser window.'};
      }
      if (action.kind === 'open') {
        return await this.open(action.url);
      }
      const window = this.window;
      if (window === undefined || window.isDestroyed()) {
        return {
          ok: false,
          text: 'No browser window is open. Use the open action first.',
        };
      }
      const contents = window.webContents;
      switch (action.kind) {
        case 'read':
          return await this.read(contents);
        case 'click':
          return await this.click(window, action.target, action.by);
        case 'type':
          return await this.type(
            window,
            action.target,
            action.text,
            action.enter,
            action.by,
          );
        case 'press':
          return await this.press(window, action.key);
        case 'back':
          contents.navigationHistory.goBack();
          await settled(contents);
          return {
            ok: true,
            text: `Went back to ${contents.getURL()}.`,
            url: contents.getURL(),
          };
      }
    } catch (error) {
      return {
        ok: false,
        text: `The browser action failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  private async open(url: string): Promise<BrowserResult> {
    const parsed = parseHttpUrl(url);
    if (parsed === undefined) {
      return {
        ok: false,
        text: `“${url}” is not an http or https address.`,
      };
    }
    const window = await this.ensureWindow();
    await window.loadURL(parsed.toString());
    /*
     * Shown, and not merely because a person may want to log in: a browser
     * nobody can see is one whose network traffic cannot be watched, and this
     * tool reaches the internet on the person's behalf.
     */
    if (!window.isVisible()) {
      window.show();
    }
    window.focus();
    return {
      ok: true,
      text: `Opened ${window.webContents.getURL()}.`,
      url: window.webContents.getURL(),
    };
  }

  private async ensureWindow(): Promise<BrowserWindow> {
    if (this.window !== undefined && !this.window.isDestroyed()) {
      return this.window;
    }
    /*
     * The partition is hardened once per session. A partition is shared by
     * every window that names it, so doing this per window would be doing it
     * repeatedly to the same session object.
     */
    const profile = electronSession.fromPartition(PARTITION);
    profile.setPermissionRequestHandler((_contents, _permission, callback) => {
      callback(false);
    });
    const window = new BrowserWindow({
      width: 1200,
      height: 860,
      show: false,
      title: 'Marimo Bot — browser',
      webPreferences: {
        partition: PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
      },
    });
    window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
    window.on('closed', () => {
      this.window = undefined;
    });
    this.window = window;
    return window;
  }

  private async read(contents: BrowserWindow['webContents']): Promise<BrowserResult> {
    const text = await contents.executeJavaScript(
      'String(document.body ? document.body.innerText : "")',
      true,
    );
    const body = typeof text === 'string' ? text.trim() : '';
    /*
     * The body text does not show a field's placeholder, and a model that can
     * only read words cannot name the box it is being asked to fill. The list
     * is a hint, not the whole page: a handful of controls, in the order they
     * appear, each by the name a person would use for it.
     */
    const fields = await this.fields(contents);
    const fieldBlock =
      fields.length === 0
        ? ''
        : `\n\nFields on this page:\n${fields
            .map((field) => `- ${field}`)
            .join('\n')}`;
    if (body.length === 0) {
      return {
        ok: true,
        text:
          `The page at ${contents.getURL()} has no text to read.` + fieldBlock,
        url: contents.getURL(),
      };
    }
    const capped = body.length > READ_CHARS ? body.slice(0, READ_CHARS) : body;
    return {
      ok: true,
      text:
        capped +
        (body.length > READ_CHARS
          ? `\n\n[stopped at ${String(READ_CHARS)} characters; the page continues]`
          : '') +
        fieldBlock,
      url: contents.getURL(),
    };
  }

  /** The form controls a person could name, as short `type: name` lines. */
  private async fields(
    contents: BrowserWindow['webContents'],
  ): Promise<string[]> {
    const read = await contents.executeJavaScript(FIELDS_SCRIPT, true);
    return Array.isArray(read)
      ? read.filter((entry): entry is string => typeof entry === 'string')
      : [];
  }

  private async click(
    window: BrowserWindow,
    target: string,
    by: 'selector' | 'text',
  ): Promise<BrowserResult> {
    const script =
      by === 'selector'
        ? `(() => {
            const node = document.querySelector(${JSON.stringify(target)});
            if (node === null) return false;
            node.click();
            return true;
          })()`
        : `(() => {
            const wanted = ${JSON.stringify(target)}.trim().toLowerCase();
            const nodes = Array.from(document.querySelectorAll(
              'a, button, [role="button"], input[type="submit"], summary'
            ));
            const node = nodes.find(
              (candidate) =>
                (candidate.textContent ?? '').trim().toLowerCase() === wanted
            ) ?? nodes.find((candidate) =>
                (candidate.textContent ?? '').trim().toLowerCase().includes(wanted)
            );
            if (node === undefined) return false;
            node.click();
            return true;
          })()`;
    const clicked = await window.webContents.executeJavaScript(script, true);
    if (clicked !== true) {
      return {
        ok: false,
        text:
          by === 'selector'
            ? `Nothing on the page matches ${target}.`
            : `No link or button says “${target}”.`,
      };
    }
    await settled(window.webContents);
    return {
      ok: true,
      text: `Clicked ${target}. The page is now ${window.webContents.getURL()}.`,
      url: window.webContents.getURL(),
    };
  }

  private async type(
    window: BrowserWindow,
    target: string,
    text: string,
    enter: boolean,
    by: 'selector' | 'text',
  ): Promise<BrowserResult> {
    /*
     * The value is set through the native setter and an input event, because a
     * framework's own change handler is what a page listens to: assigning
     * `.value` alone leaves a controlled input unchanged and the page looking
     * empty.
     *
     * `text` finds the field the way a person would name it — its label, its
     * placeholder, its name or id — and only then falls back to a selector, so
     * a turn that read the page and saw "Search" can type into it without
     * guessing at markup it was never shown.
     */
    const finder =
      by === 'selector'
        ? `const node = document.querySelector(${JSON.stringify(target)});`
        : `const wanted = ${JSON.stringify(target)}.trim().toLowerCase();
      const named = (node) => {
        const own = [
          node.getAttribute('aria-label'),
          node.getAttribute('placeholder'),
          node.getAttribute('name'),
          node.id,
        ].map((value) => (value ?? '').trim().toLowerCase());
        const labels = node.labels
          ? Array.from(node.labels).map((label) =>
              (label.textContent ?? '').trim().toLowerCase(),
            )
          : [];
        const all = [...own, ...labels].filter((value) => value.length > 0);
        return (
          all.includes(wanted) ||
          all.some((value) => value.includes(wanted))
        );
      };
      const fields = Array.from(
        document.querySelectorAll('input, textarea, select'),
      );
      let node = fields.find(named) ?? null;
      if (node === null) {
        try {
          node = document.querySelector(${JSON.stringify(target)});
        } catch {
          node = null;
        }
      }`;
    const script = `(() => {
      ${finder}
      if (node === null) return false;
      const prototype = node instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      node.focus();
      setter?.call(node, ${JSON.stringify(text)});
      node.dispatchEvent(new Event('input', {bubbles: true}));
      node.dispatchEvent(new Event('change', {bubbles: true}));
      return true;
    })()`;
    const typed = await window.webContents.executeJavaScript(script, true);
    if (typed !== true) {
      return {
        ok: false,
        text:
          by === 'selector'
            ? `Nothing on the page matches ${target}.`
            : `No field on the page is called “${target}”.`,
      };
    }
    if (enter) {
      await this.press(window, 'Return');
    }
    await settled(window.webContents);
    return {
      ok: true,
      text: `Typed ${String(text.length)} characters into ${target}${
        enter ? ' and pressed Enter' : ''
      }. The page is now ${window.webContents.getURL()}.`,
      url: window.webContents.getURL(),
    };
  }

  private async press(window: BrowserWindow, key: string): Promise<BrowserResult> {
    window.webContents.sendInputEvent({type: 'keyDown', keyCode: key});
    window.webContents.sendInputEvent({type: 'keyUp', keyCode: key});
    await settled(window.webContents);
    return {ok: true, text: `Pressed ${key}.`, url: window.webContents.getURL()};
  }
}

/**
 * Only http and https.
 *
 * The window has no preload and no Node, so this is not the last line of
 * defence — but a `file://` URL would let a turn read anything on the disk the
 * app can, and that is not a capability this tool is for.
 */
export function parseHttpUrl(url: string): URL | undefined {
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

/** Waits for the page to stop loading, bounded. */
async function settled(
  contents: BrowserWindow['webContents'],
): Promise<void> {
  if (!contents.isLoading()) {
    // A click that navigates leaves the load a tick behind the handler.
    await new Promise((resolve) => setTimeout(resolve, 300));
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 10_000);
    contents.once('did-stop-loading', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
