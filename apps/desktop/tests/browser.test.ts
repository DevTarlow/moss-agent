/**
 * The app's browser, with Electron faked.
 *
 * The window itself cannot be opened in a test, so what is proved here is the
 * part that decides: which addresses are refused, that one action runs at a
 * time, what a read carries back, and the two failures this file has already
 * had — a `close` that was really a shutdown, and a `type` that could only aim
 * at a CSS selector the model was never shown.
 */
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {AppBrowser, parseHttpUrl} from '../src/main/browser.js';

const fake = vi.hoisted(() => {
  interface FakeContents {
    url: string;
    scripts: string[];
    events: unknown[];
    body: string;
    fields: string[];
    nextResult: unknown;
    executeJavaScript(script: string, gesture?: boolean): Promise<unknown>;
    loadURL(url: string): Promise<void>;
    getURL(): string;
    isLoading(): boolean;
    once(event: string, listener: () => void): void;
    sendInputEvent(event: unknown): void;
    setWindowOpenHandler(handler: () => unknown): void;
  }
  interface FakeWindow {
    webContents: FakeContents;
    destroyed: boolean;
    visible: boolean;
    focused: boolean;
    shown: number;
    opts: unknown;
    navigationHistory: {goBack(): void};
    isVisible(): boolean;
    show(): void;
    focus(): void;
    isDestroyed(): boolean;
    destroy(): void;
    on(event: string, listener: () => void): void;
  }
  const windows: FakeWindow[] = [];
  const loads: string[] = [];
  return {windows, loads};
});

vi.mock('electron', () => {
  class Contents {
    url = 'about:blank';
    scripts: string[] = [];
    events: unknown[] = [];
    body = 'A page.';
    fields: string[] = [];
    nextResult: unknown = undefined;
    async executeJavaScript(script: string): Promise<unknown> {
      this.scripts.push(script);
      if (this.nextResult !== undefined) {
        return this.nextResult;
      }
      if (script.includes('document.body')) {
        return this.body;
      }
      if (script.includes('const seen = new Set()')) {
        return this.fields;
      }
      return true;
    }
    async loadURL(url: string): Promise<void> {
      this.url = url;
      fake.loads.push(url);
    }
    getURL(): string {
      return this.url;
    }
    isLoading(): boolean {
      return false;
    }
    once(): void {
      // A page that is already settled never fires it.
    }
    sendInputEvent(event: unknown): void {
      this.events.push(event);
    }
    setWindowOpenHandler(): void {
      // Every page is the agent's to drive, never the page's to open.
    }
  }
  class FakeBrowserWindow {
    webContents = new Contents();
    destroyed = false;
    visible = false;
    focused = false;
    shown = 0;
    opts: unknown;
    navigationHistory = {goBack: () => undefined};
    constructor(opts: unknown) {
      this.opts = opts;
      fake.windows.push(this as never);
    }
    async loadURL(url: string): Promise<void> {
      await this.webContents.loadURL(url);
    }
    isVisible(): boolean {
      return this.visible;
    }
    show(): void {
      this.visible = true;
      this.shown += 1;
    }
    focus(): void {
      this.focused = true;
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    destroy(): void {
      this.destroyed = true;
    }
    on(): void {
      // No 'closed' to listen for in a fake that only destroys on demand.
    }
  }
  return {
    BrowserWindow: FakeBrowserWindow,
    session: {
      fromPartition: () => ({setPermissionRequestHandler: () => undefined}),
    },
  };
});

/** The fake window the current test is talking to. */
function lastWindow() {
  const window = fake.windows.at(-1);
  if (window === undefined) {
    throw new Error('no browser window was created');
  }
  return window;
}

beforeEach(() => {
  fake.windows.splice(0);
  fake.loads.splice(0);
});

describe('parseHttpUrl', () => {
  it('accepts a web address and refuses anything else', () => {
    expect(parseHttpUrl('https://example.com')?.host).toBe('example.com');
    expect(parseHttpUrl('http://127.0.0.1:8080/a')?.port).toBe('8080');
    expect(parseHttpUrl('file:///etc/passwd')).toBeUndefined();
    expect(parseHttpUrl('javascript:alert(1)')).toBeUndefined();
    expect(parseHttpUrl('not a url')).toBeUndefined();
  });
});

describe('AppBrowser', () => {
  it('refuses an address that is not the web, before making a window', async () => {
    const browser = new AppBrowser();
    const result = await browser.act({kind: 'open', url: 'file:///etc/passwd'});
    expect(result.ok).toBe(false);
    expect(result.text).toContain('not an http or https address');
    expect(fake.windows).toHaveLength(0);
  });

  it('shows the window it opens a page in', async () => {
    const browser = new AppBrowser();
    const result = await browser.act({
      kind: 'open',
      url: 'https://example.com',
    });
    expect(result.ok).toBe(true);
    expect(result.url).toBe('https://example.com/');
    const window = lastWindow();
    expect(window.visible).toBe(true);
    expect(window.focused).toBe(true);
    expect(window.webContents.url).toBe('https://example.com/');
  });

  /*
   * The bug this file was written for: closing the window latched the service
   * shut, so the next request to open a page answered "The browser is shutting
   * down" until the app restarted.
   */
  it('opens again after the model closed the window', async () => {
    const browser = new AppBrowser();
    await browser.act({kind: 'open', url: 'https://example.com'});
    expect((await browser.act({kind: 'close'})).ok).toBe(true);
    expect(lastWindow().destroyed).toBe(true);

    const again = await browser.act({
      kind: 'open',
      url: 'https://example.org',
    });
    expect(again.ok).toBe(true);
    expect(fake.windows).toHaveLength(2);
    expect(lastWindow().visible).toBe(true);
  });

  it('answers a sentence when no page is open', async () => {
    const browser = new AppBrowser();
    const result = await browser.act({kind: 'read'});
    expect(result.ok).toBe(false);
    expect(result.text).toContain('open action first');
  });

  it('runs actions one at a time, in the order they were asked for', async () => {
    const browser = new AppBrowser();
    const first = browser.act({kind: 'open', url: 'https://one.example'});
    const second = browser.act({kind: 'open', url: 'https://two.example'});
    await Promise.all([first, second]);
    // The second settles on the two address, and it only got there after the
    // first had loaded: one window, two loads, in order.
    expect(fake.windows).toHaveLength(1);
    expect(fake.loads).toEqual([
      'https://one.example/',
      'https://two.example/',
    ]);
    expect(lastWindow().webContents.url).toBe('https://two.example/');
  });

  it('caps a long page and says where it stopped', async () => {
    const browser = new AppBrowser();
    await browser.act({kind: 'open', url: 'https://example.com'});
    lastWindow().webContents.body = 'x'.repeat(20_000);
    const result = await browser.act({kind: 'read'});
    expect(result.ok).toBe(true);
    expect(result.text).toContain('[stopped at 12000 characters');
  });

  it('names the fields on the page so the model can type into one', async () => {
    const browser = new AppBrowser();
    await browser.act({kind: 'open', url: 'https://example.com'});
    lastWindow().webContents.body = 'Sign in';
    lastWindow().webContents.fields = ['text: Search', 'password: Password'];
    const result = await browser.act({kind: 'read'});
    expect(result.text).toContain('Fields on this page:');
    expect(result.text).toContain('text: Search');
  });

  it('finds a field by its label, and still allows a selector', async () => {
    const browser = new AppBrowser();
    await browser.act({kind: 'open', url: 'https://example.com'});
    const contents = lastWindow().webContents;
    const byLabel = await browser.act({
      kind: 'type',
      target: 'Search',
      text: 'moss',
      enter: false,
      by: 'text',
    });
    expect(byLabel.ok).toBe(true);
    const labelScript = contents.scripts.at(-1) ?? '';
    expect(labelScript).toContain('aria-label');
    expect(labelScript).toContain('placeholder');
    expect(labelScript).toContain('labels');
    expect(labelScript).toContain('"Search"');
    expect(byLabel.text).toContain('into Search');

    const bySelector = await browser.act({
      kind: 'type',
      target: '#q',
      text: 'moss',
      enter: false,
      by: 'selector',
    });
    expect(bySelector.ok).toBe(true);
    const selectorScript = contents.scripts.at(-1) ?? '';
    expect(selectorScript).toContain('document.querySelector("#q")');
    expect(selectorScript).not.toContain('placeholder');
  });

  it('says what it could not find when a field is missing', async () => {
    const browser = new AppBrowser();
    await browser.act({kind: 'open', url: 'https://example.com'});
    lastWindow().webContents.nextResult = false;
    const result = await browser.act({
      kind: 'type',
      target: 'Search',
      text: 'moss',
      enter: false,
      by: 'text',
    });
    expect(result.ok).toBe(false);
    expect(result.text).toContain('No field on the page is called');
  });

  it('sends a key to the page', async () => {
    const browser = new AppBrowser();
    await browser.act({kind: 'open', url: 'https://example.com'});
    const result = await browser.act({kind: 'press', key: 'Return'});
    expect(result.ok).toBe(true);
    expect(lastWindow().webContents.events).toEqual([
      {type: 'keyDown', keyCode: 'Return'},
      {type: 'keyUp', keyCode: 'Return'},
    ]);
  });
});
