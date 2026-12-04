/**
 * The welcome window.
 *
 * A small, frameless window that only exists for the first run: it asks for a
 * model server, a Space and how much access, then hands over to the moss. It is
 * a separate *window* rather than a page in the workspace because the workspace
 * does not open at launch any more — the companion is the app — and a first run
 * that had to open the whole chat window first would be showing somebody a
 * transcript before the assistant can answer.
 *
 * Closing it without finishing quits the app, because an install with no model
 * server is one the moss can only answer with a notice, and a first run that can
 * be postponed forever is one nobody finishes.
 */
import {BrowserWindow, shell} from 'electron';
import {join} from 'node:path';

import {PRODUCT_NAME} from '../shared/product.js';

export const SPLASH_WIDTH = 760;
export const SPLASH_HEIGHT = 660;

export interface SplashOptions {
  preload: string;
  htmlPath: string;
  devServerUrl?: string;
  icon?: string;
  /** Told once, when the person finishes the flow. */
  onFinished: () => void;
  /** Told when the window is closed without finishing. */
  onAbandoned: () => void;
}

export class SplashWindow {
  private window: BrowserWindow | undefined;
  private finished = false;

  constructor(private readonly options: SplashOptions) {}

  async open(): Promise<void> {
    if (this.window !== undefined) {
      return;
    }
    const window = new BrowserWindow({
      width: SPLASH_WIDTH,
      height: SPLASH_HEIGHT,
      resizable: false,
      frame: false,
      show: false,
      center: true,
      title: `Welcome to ${PRODUCT_NAME}`,
      // The dark page colour, so the first paint is not a white flash.
      backgroundColor: '#0b0d10',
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
    this.window = window;
    window.once('ready-to-show', () => {
      window.show();
    });
    window.webContents.setWindowOpenHandler(({url}) => {
      if (url.startsWith('https://') || url.startsWith('http://')) {
        void shell.openExternal(url);
      }
      return {action: 'deny'};
    });
    window.on('closed', () => {
      this.window = undefined;
      if (!this.finished) {
        this.options.onAbandoned();
      }
    });
    if (this.options.devServerUrl !== undefined) {
      await window.loadURL(`${this.options.devServerUrl}/splash.html`);
    } else {
      await window.loadFile(this.options.htmlPath);
    }
  }

  /** The person finished: close, and tell the process not to treat it as a quit. */
  finish(): void {
    this.finished = true;
    const window = this.window;
    this.window = undefined;
    if (window !== undefined && !window.isDestroyed()) {
      window.close();
    }
    this.options.onFinished();
  }

  close(): void {
    const window = this.window;
    this.window = undefined;
    if (window !== undefined && !window.isDestroyed()) {
      window.destroy();
    }
  }

  get visible(): boolean {
    return this.window !== undefined;
  }
}

/** The file the packaged window loads. */
export function splashHtml(rendererDir: string): string {
  return join(rendererDir, 'splash.html');
}
