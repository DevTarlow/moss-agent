/**
 * The Settings & Control window.
 *
 * A compact window of its own rather than a screen inside the app's main window,
 * because the app no longer has a main window: the moss ball is the app, and
 * Settings is the panel it opens. Keeping it out of the companion is deliberate
 * for the same reason — a 340-pixel transparent bubble is the wrong box for
 * seventeen cards and a search field.
 *
 * **The cold-start defect this replaces.** The old path called `showWindow()`,
 * which started creating the window without waiting, and then broadcast "open
 * Settings" in the same tick. The window did not exist yet, the message went to
 * the companion (which ignores it), and the freshly loaded window opened on its
 * default screen. So `open()` here *awaits* creation and passes the route as a
 * query parameter on the load URL. A window that is already open gets a
 * `settings.route` event instead; a route that arrives mid-load is held and sent
 * when the document is ready.
 *
 * Geometry is remembered in its own file rather than in `settings.json`, for the
 * same reason the companion has its own: it is the window manager's numbers, and
 * they cannot be trusted on the next launch — the monitor they describe may be
 * gone — so they go through the same `restoreBounds` guard every window uses.
 */
import {BrowserWindow, screen, shell} from 'electron';
import {join} from 'node:path';

import {IPC_EVENT_CHANNEL} from '@marimo/protocol';
import type {SettingsRoute} from '@marimo/protocol';

import {PRODUCT_NAME} from '../shared/product.js';
import {
  loadWindowState,
  restoreBounds,
  saveWindowState,
  windowStateOf,
} from './window-state.js';

export const SETTINGS_WIDTH = 740;
export const SETTINGS_HEIGHT = 680;
export const SETTINGS_MIN_WIDTH = 620;
export const SETTINGS_MIN_HEIGHT = 520;

/**
 * How long a resize or move has to settle before the geometry is written.
 *
 * The same 200 ms the old window used: a drag fires an event per pixel, and the
 * alternative to waiting is a window that loses its last adjustment.
 */
const SETTLE_MS = 200;

export interface SettingsWindowOptions {
  preload: string;
  htmlPath: string;
  devServerUrl?: string;
  icon?: string;
  /** Where the geometry is remembered. */
  stateFile: string;
  /** Told when the window is on screen, so the companion can stop floating. */
  onOpened?: () => void;
  /** Told when the person closed it, so the companion can float again. */
  onClosed?: () => void;
}

export class SettingsWindow {
  private window: BrowserWindow | undefined;
  private settle: NodeJS.Timeout | undefined;
  /** A route that arrived while the document was still loading. */
  private pendingRoute: SettingsRoute | undefined;
  /** Set by `destroy`, so the close is not reported as the person's. */
  private resetting = false;

  constructor(private readonly options: SettingsWindowOptions) {}

  /**
   * Shows the window, creating it if needed, and points it at `route`.
   *
   * Awaiting the load is the whole fix for the old race: by the time this
   * resolves, the renderer has the route as part of its own URL.
   */
  async open(route?: SettingsRoute): Promise<void> {
    const existing = this.window;
    if (existing !== undefined && !existing.isDestroyed()) {
      if (existing.isMinimized()) {
        existing.restore();
      }
      existing.show();
      existing.focus();
      this.deliver(route);
      this.options.onOpened?.();
      return;
    }

    const window = this.build();
    this.window = window;
    try {
      await this.load(window, route);
    } catch (failure) {
      if (!window.isDestroyed()) {
        window.destroy();
      }
      this.window = undefined;
      throw failure;
    }
    /*
     * The first route travelled as part of the URL. Anything still pending is a
     * second press that arrived during the load, and it is sent now that the
     * document can hear it — dropping it would make the second click do nothing
     * on exactly the slow start people retry on.
     */
    const pending = this.pendingRoute;
    this.pendingRoute = undefined;
    window.show();
    window.focus();
    this.options.onOpened?.();
    if (pending !== undefined) {
      this.sendRoute(window, pending);
    }
  }

  /** Sends an event to the window, when it is up. */
  send(channel: string, payload: unknown): void {
    const window = this.window;
    if (window !== undefined && !window.isDestroyed()) {
      window.webContents.send(channel, payload);
    }
  }

  isVisible(): boolean {
    const window = this.window;
    return (
      window !== undefined && !window.isDestroyed() && window.isVisible()
    );
  }

  isFocused(): boolean {
    const window = this.window;
    return (
      window !== undefined && !window.isDestroyed() && window.isFocused()
    );
  }

  /**
   * Ends the window without reporting it as the person closing it.
   *
   * Used by the reset, which empties the user-data directory: a geometry write
   * already on the debounce would put a file back after it had been deleted —
   * the same failure the old `mainWindow?.removeAllListeners('close')` was
   * there to prevent. Also used on quit, where reporting a close would only ask
   * the companion to float again on the way out.
   */
  destroy(): void {
    this.resetting = true;
    this.cancelSettle();
    this.pendingRoute = undefined;
    const window = this.window;
    this.window = undefined;
    if (window !== undefined && !window.isDestroyed()) {
      window.destroy();
    }
  }

  /** The file the packaged window loads. */
  private build(): BrowserWindow {
    /*
     * A remembered size, clamped to this window's own floor. Read here rather
     * than in `open` because `build` is the one place that knows the default.
     */
    const window = new BrowserWindow({
      width: SETTINGS_WIDTH,
      height: SETTINGS_HEIGHT,
      minWidth: SETTINGS_MIN_WIDTH,
      minHeight: SETTINGS_MIN_HEIGHT,
      center: true,
      show: false,
      title: `Settings — ${PRODUCT_NAME}`,
      backgroundColor: '#0b0d10',
      autoHideMenuBar: true,
      ...(this.options.icon === undefined ? {} : {icon: this.options.icon}),
      webPreferences: {
        preload: this.options.preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        webSecurity: true,
      },
    });

    /*
     * The stored geometry is applied after construction rather than passed in,
     * because reading it is asynchronous and a window that waited for a file to
     * open would be one that appeared late. `restoreBounds` is what keeps it on
     * a display that still exists.
     */
    void this.restoreInto(window);

    window.once('ready-to-show', () => {
      // `open` shows it after the load; this is for a window restored later.
      if (this.window === window && !window.isVisible()) {
        window.show();
      }
    });
    window.webContents.on('did-finish-load', () => {
      const pending = this.pendingRoute;
      if (pending === undefined) {
        return;
      }
      this.pendingRoute = undefined;
      this.sendRoute(window, pending);
    });
    window.webContents.setWindowOpenHandler(({url}) => {
      if (url.startsWith('https://') || url.startsWith('http://')) {
        void shell.openExternal(url);
      }
      return {action: 'deny'};
    });

    const remember = (): void => {
      this.cancelSettle();
      if (this.resetting) {
        return;
      }
      const current = this.window;
      if (current === undefined || current.isDestroyed()) {
        return;
      }
      void saveWindowState(
        this.options.stateFile,
        windowStateOf(current.getNormalBounds()),
      );
    };
    const schedule = (): void => {
      if (this.settle !== undefined) {
        clearTimeout(this.settle);
      }
      this.settle = setTimeout(remember, SETTLE_MS);
    };
    window.on('resize', schedule);
    window.on('move', schedule);
    window.on('close', remember);
    window.on('closed', () => {
      this.cancelSettle();
      if (this.window === window) {
        this.window = undefined;
      }
      if (!this.resetting) {
        this.options.onClosed?.();
      }
    });

    return window;
  }

  /** Applies the remembered geometry, once it has been read. */
  private async restoreInto(window: BrowserWindow): Promise<void> {
    const stored = await loadWindowState(this.options.stateFile);
    if (stored === undefined || window.isDestroyed()) {
      return;
    }
    const bounds = restoreBounds(
      stored,
      screen.getAllDisplays().map((display) => display.workArea),
      {width: SETTINGS_MIN_WIDTH, height: SETTINGS_MIN_HEIGHT},
    );
    /*
     * The size is this window's own; only a position that is still reachable
     * is restored. A stored position on a monitor that is gone is dropped by
     * `restoreBounds`, and `center` then does the ordinary thing.
     */
    window.setSize(bounds.width, bounds.height, false);
    if (bounds.x !== undefined && bounds.y !== undefined) {
      window.setPosition(bounds.x, bounds.y, false);
    } else {
      // The position was dropped because its monitor is gone; centring is what
      // `restoreBounds` means by leaving x/y out.
      window.center();
    }
  }

  /** Loads the document, with the route in its query string. */
  private async load(
    window: BrowserWindow,
    route: SettingsRoute | undefined,
  ): Promise<void> {
    const query = queryFor(route);
    if (
      this.options.devServerUrl !== undefined &&
      this.options.devServerUrl.length > 0
    ) {
      await window.loadURL(`${this.options.devServerUrl}/settings.html${query}`);
      return;
    }
    await window.loadFile(this.options.htmlPath, {
      query: queryParameters(route),
    });
  }

  /**
   * Sends a route to an open window, or holds it until the document is ready.
   *
   * The hold is the second half of the race fix: a double press of the cog while
   * the window is still loading would otherwise be a route nobody hears.
   */
  private deliver(route: SettingsRoute | undefined): void {
    if (route === undefined) {
      return;
    }
    const window = this.window;
    if (window === undefined || window.isDestroyed()) {
      return;
    }
    if (window.webContents.isLoading()) {
      this.pendingRoute = route;
      return;
    }
    this.pendingRoute = undefined;
    this.sendRoute(window, route);
  }

  /** One route over the event channel. */
  private sendRoute(window: BrowserWindow, route: SettingsRoute): void {
    if (window.isDestroyed()) {
      return;
    }
    window.webContents.send(IPC_EVENT_CHANNEL, {
      type: 'settings.route',
      ...route,
    });
  }

  private cancelSettle(): void {
    if (this.settle !== undefined) {
      clearTimeout(this.settle);
      this.settle = undefined;
    }
  }
}

/** The file the packaged Settings window loads. */
export function settingsHtml(rendererDir: string): string {
  return join(rendererDir, 'settings.html');
}

/** The load URL's query, built from the same fields `viewFromQuery` reads. */
function queryFor(route: SettingsRoute | undefined): string {
  if (route === undefined) {
    return '';
  }
  const params = new URLSearchParams();
  if (route.section !== undefined) {
    params.set('section', route.section);
  }
  if (route.search === true) {
    params.set('search', '1');
  }
  const query = params.toString();
  return query.length === 0 ? '' : `?${query}`;
}

/** `loadFile`'s query object; the browser-side reading is `queryFor`'s inverse. */
function queryParameters(
  route: SettingsRoute | undefined,
): Record<string, string> {
  const parameters: Record<string, string> = {};
  if (route?.section !== undefined) {
    parameters['section'] = route.section;
  }
  if (route?.search === true) {
    parameters['search'] = '1';
  }
  return parameters;
}
