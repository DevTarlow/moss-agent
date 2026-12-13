/**
 * The window, and the only door into the app.
 *
 * This file is the part that is specific to being inside Electron: where the
 * window is, where its data lives, and the single IPC channel the renderer can
 * ask a question on. Everything it calls lives in `@moss/core`, which imports no
 * Electron at all — that is what lets the harness be tested with no window in
 * the way, and it is the one dependency rule the whole layout rests on.
 */
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {app, BrowserWindow, ipcMain} from 'electron';

import {CORE_VERSION, DEFAULT_MODEL_URL, normaliseEndpoint} from '@moss/core';
import type {AppInfo, SessionSummary} from '@moss/core';

const here = fileURLToPath(new URL('.', import.meta.url));

/*
 * A rewrite gets its own data folder.
 *
 * The previous build kept its conversations in `Moss Agent`, and a newer build
 * pointed at the same folder would find a settings document several versions
 * ahead of it and have to refuse it — which reads as a broken install, not as a
 * cautious one. So development uses `Moss Agent Dev`, and the old folder stays
 * where it is, intact, for the old build to open. `MOSS_USER_DATA_DIR` overrides
 * both, which is what a test uses to keep its run throwaway.
 */
const DEV_DATA_DIR = 'Moss Agent Dev';
if (
  process.env.MOSS_USER_DATA_DIR !== undefined &&
  process.env.MOSS_USER_DATA_DIR.length > 0
) {
  app.setPath('userData', process.env.MOSS_USER_DATA_DIR);
} else if (!app.isPackaged) {
  app.setPath('userData', join(app.getPath('appData'), DEV_DATA_DIR));
}

/** Set by `scripts/dev.mjs` so the window loads from Vite instead of the build. */
const DEV_SERVER = process.env.MOSS_DEV_SERVER;

let window: BrowserWindow | undefined;

/** What the window is told about the install it is talking to. */
function appInfo(): AppInfo {
  return {
    name: 'Moss Agent',
    version: app.getVersion(),
    coreVersion: CORE_VERSION,
    modelUrl: normaliseEndpoint(DEFAULT_MODEL_URL),
    dataDir: app.getPath('userData'),
  };
}

/**
 * The conversations the rail lists.
 *
 * Empty until the turn machine writes an index: a conversation is a file that a
 * turn appends to, so there is nothing honest to show before a turn has run.
 */
function listSessions(): SessionSummary[] {
  return [];
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 940,
    minHeight: 560,
    // Painted before the window is shown, so the first frame is not a white
    // flash on a machine whose theme is dark.
    backgroundColor: '#0f1115',
    show: false,
    autoHideMenuBar: true,
    title: 'Moss Agent',
    webPreferences: {
      preload: join(here, '../preload/index.cjs'),
      contextIsolation: true,
      // No Node in the window, at all. Everything it can do arrives as one of
      // the two channels below.
      sandbox: true,
      nodeIntegration: false,
    },
  });

  window.once('ready-to-show', () => {
    window?.show();
  });
  window.on('closed', () => {
    window = undefined;
  });

  if (DEV_SERVER !== undefined && DEV_SERVER.length > 0) {
    void window.loadURL(DEV_SERVER);
  } else {
    void window.loadFile(join(here, '../renderer/index.html'));
  }

  /*
   * One status line, pushed rather than asked for, so the event channel is
   * proven on the first launch instead of at the first turn. The window
   * subscribes while its first module is evaluated, which is before this fires.
   */
  window.webContents.once('did-finish-load', () => {
    window?.webContents.send('moss:event', {
      type: 'app.status',
      text: 'Window ready. Nothing is listening on the model server yet.',
    });
  });
}

/**
 * Every call the window can make.
 *
 * The method is checked here rather than trusted: it arrives from a renderer,
 * and a renderer is the part of an app that runs other people's text. An
 * unknown method is a sentence, because the alternative is a silent `undefined`
 * arriving at the far end of a bridge that looked like it worked.
 */
ipcMain.handle(
  'moss:call',
  async (_event, method: unknown, _params: unknown) => {
    switch (method) {
      case 'app.info':
        return appInfo();
      case 'sessions.list':
        return listSessions();
      default:
        throw new Error(
          `The window asked for "${String(method)}", which is not a method this ` +
            'build has.',
        );
    }
  },
);

void app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
