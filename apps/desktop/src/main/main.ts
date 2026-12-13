/**
 * The window, and the only door into the app.
 *
 * This file is the part that is specific to being inside Electron: where the
 * window is, where its data lives, and the single IPC channel the renderer can ask
 * a question on. Everything it calls lives in `@moss/core`, which imports no
 * Electron at all — that is what lets the harness be tested with no window in the
 * way, and it is the one dependency rule the whole layout rests on.
 */
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {app, BrowserWindow, dialog, ipcMain} from 'electron';

import {
  CORE_VERSION,
  DEFAULT_CONTEXT_TOKENS,
  FileSessionStore,
  MemoryStore,
  SettingsStore,
  TurnEngine,
  capturePersonal,
  composeInstruction,
  createOpenAiDriver,
  createScriptedDriver,
  normaliseEndpoint,
  probeModel,
} from '@moss/core';
import {readdir} from 'node:fs/promises';

import type {AgentUiEvent, AppInfo, ModelStatus, SpaceInfo} from '@moss/core';

const here = fileURLToPath(new URL('.', import.meta.url));

/*
 * A rewrite gets its own data folder.
 *
 * The previous build kept its conversations in `Moss Agent`, and a newer build
 * pointed at the same folder would find documents several versions ahead of it and
 * have to refuse them — which reads as a broken install rather than a cautious
 * one. So development uses `Moss Agent Dev`, and the old folder stays where it is,
 * intact, for the old build to open. `MOSS_USER_DATA_DIR` overrides both, which is
 * what a test uses to keep its run throwaway.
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

/**
 * The canned driver, for the checks that must not depend on a model.
 *
 * A test that asserts an approval card appears cannot ask a 15-billion-parameter
 * model to reliably want to delete a file, so the deterministic journeys run
 * against this and the live one runs against the real server.
 */
const SCRIPTED = process.env.MOSS_SCRIPTED === '1';

let window: BrowserWindow | undefined;
let engine: TurnEngine | undefined;
let sessions: FileSessionStore | undefined;
let settings: SettingsStore | undefined;
let memory: MemoryStore | undefined;

function broadcast(event: AgentUiEvent): void {
  for (const open of BrowserWindow.getAllWindows()) {
    open.webContents.send('moss:event', event);
  }
}

/** The conversations folder, created on first use. */
function sessionStore(): FileSessionStore {
  sessions ??= new FileSessionStore(join(app.getPath('userData'), 'sessions'));
  return sessions;
}

function settingsStore(): SettingsStore {
  settings ??= new SettingsStore(app.getPath('userData'));
  return settings;
}

/**
 * What the agent remembers.
 *
 * One markdown file under the app's data folder, shared by every conversation,
 * because a fact about the person is not a fact about a thread.
 */
function memoryStore(): MemoryStore {
  memory ??= new MemoryStore(app.getPath('userData'));
  return memory;
}

function turnEngine(): TurnEngine {
  if (engine !== undefined) {
    return engine;
  }
  engine = new TurnEngine({
    store: sessionStore(),
    driver: SCRIPTED
      ? createScriptedDriver()
      : createOpenAiDriver({
          /*
           * The address is read per turn rather than remembered. A server that
           * moved, or stopped, is a refusal before the turn starts rather than a
           * failure halfway through an answer. No model name is sent: the server
           * answers with whatever it loaded, which is the only thing it could
           * honour anyway.
           */
          config: async () => {
            const current = await settingsStore().load();
            return {url: current.modelUrl};
          },
          /*
           * The folder is read per turn as well: a Space that was cleared, or a
           * drive that is no longer mounted, is a turn with no file tools rather
           * than a refusal to run.
           */
          workspaceRoot: async () => (await settingsStore().load()).spaceRoot,
          memory: () => memoryStore(),
          /*
           * The instruction, built from the tools this turn actually offers. It is
           * composed here rather than in the driver so the prompt and the request
           * come from the same list: a prompt naming a tool the request does not
           * carry is how a model comes to narrate an edit it cannot make.
           */
          system: async ({tools, workspaceRoot}) =>
            composeInstruction({
              agentName: 'Moss',
              tools,
              ...(workspaceRoot === undefined ? {} : {workspaceRoot}),
              memory: await memoryStore().read(),
            }),
        }),
    onUpdate: (sessionId, update) => {
      if (update.type === 'delta') {
        broadcast({
          type: 'turn.delta',
          sessionId,
          channel: update.channel,
          text: update.text,
        });
        return;
      }
      broadcast({type: 'turn.event', sessionId, event: update.event});
    },
  });
  return engine;
}

/** What the window is told about the install it is talking to. */
async function appInfo(): Promise<AppInfo> {
  const current = await settingsStore().load();
  return {
    name: 'Moss Agent',
    version: app.getVersion(),
    coreVersion: CORE_VERSION,
    modelUrl: normaliseEndpoint(current.modelUrl),
    dataDir: app.getPath('userData'),
    scripted: SCRIPTED,
  };
}

/**
 * The folder, and what is in it.
 *
 * The top level only: the panel answers "which folder am I in, and what is here",
 * and the transcript is where depth belongs. A listing that recursed would be a
 * second file browser, which this build does not have.
 */
async function spaceInfo(): Promise<SpaceInfo> {
  const current = await settingsStore().load();
  const root = current.spaceRoot;
  if (root === undefined) {
    return {entries: []};
  }
  try {
    const entries = await readdir(root, {withFileTypes: true});
    const sorted = entries
      .map((entry) => ({name: entry.name, dir: entry.isDirectory()}))
      .sort((left, right) =>
        left.dir === right.dir
          ? left.name.localeCompare(right.name)
          : left.dir
            ? -1
            : 1,
      );
    return {root, entries: sorted.slice(0, 200)};
  } catch (error) {
    return {
      root,
      entries: [],
      problem: `Could not read that folder: ${String((error as Error).message)}`,
    };
  }
}

async function modelStatus(): Promise<ModelStatus> {
  const current = await settingsStore().load();
  return probeModel(current.modelUrl, {fallbackTokens: DEFAULT_CONTEXT_TOKENS});
}

/** A parameter object, whatever the renderer sent. */
function fields(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('A turn needs a message.');
  }
  return value;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('That call needs a conversation id.');
  }
  return value;
}

/**
 * Every call the window can make.
 *
 * The method and its parameters are checked here rather than trusted: they arrive
 * from a renderer, and a renderer is the part of an app that runs other people's
 * text. An unknown method is a sentence, because the alternative is a silent
 * `undefined` arriving at the far end of a bridge that looked like it worked.
 */
ipcMain.handle(
  'moss:call',
  async (_event, method: unknown, params: unknown) => {
    const input = fields(params);
    const turn = turnEngine();

    switch (method) {
      case 'app.info':
        return appInfo();

      case 'sessions.list':
        return sessionStore().list();

      case 'sessions.get':
        return turn.transcript(id(input.sessionId));

      case 'turn.start': {
        const sessionId =
          input.sessionId === undefined ? undefined : id(input.sessionId);
        const message = text(input.text);
        /*
         * An explicit personal detail does not wait for a tool call. A name, an age,
         * where they live, a named animal — said in the first person — is written
         * down before the turn runs, so the answer that needed it already has it. A
         * 2B model answered "my name is Tarlow" with its own name, having had the
         * file in front of it.
         */
        await capturePersonal(memoryStore(), message);
        const started = await turn.start({
          ...(sessionId === undefined ? {} : {sessionId}),
          text: message,
        });
        broadcast({type: 'session.changed', sessionId: started.sessionId});
        return started;
      }

      case 'turn.approve': {
        const sessionId = id(input.sessionId);
        await turn.approve({
          sessionId,
          callId: id(input.callId),
          confirmed: input.confirmed === true,
        });
        broadcast({type: 'session.changed', sessionId});
        return undefined;
      }

      case 'turn.abort':
        return turn.abort(id(input.sessionId));

      case 'model.status':
        return modelStatus();

      case 'space.info':
        return spaceInfo();

      case 'space.choose': {
        const picked = await dialog.showOpenDialog({
          title: 'Choose the folder Moss may work in',
          properties: ['openDirectory', 'createDirectory'],
        });
        const chosen = picked.filePaths[0];
        if (picked.canceled || chosen === undefined) {
          return spaceInfo();
        }
        await settingsStore().save({spaceRoot: chosen});
        return spaceInfo();
      }

      case 'model.set': {
        await settingsStore().save({modelUrl: String(input.url ?? '')});
        return modelStatus();
      }

      default:
        throw new Error(
          `The window asked for "${String(method)}", which is not a method this ` +
            'build has.',
        );
    }
  },
);

function createWindow(): void {
  window = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 940,
    minHeight: 560,
    // Painted before the window is shown, so the first frame is not a white flash
    // on a machine whose theme is dark.
    backgroundColor: '#0f1115',
    show: false,
    autoHideMenuBar: true,
    title: 'Moss Agent',
    webPreferences: {
      preload: join(here, '../preload/index.cjs'),
      contextIsolation: true,
      // No Node in the window, at all. Everything it can do arrives as one of the
      // two channels below.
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
   * One status line, pushed rather than asked for, so the event channel is proven
   * on the first launch instead of at the first turn. The window subscribes while
   * its first module is evaluated, which is before this fires.
   */
  window.webContents.once('did-finish-load', () => {
    window?.webContents.send('moss:event', {
      type: 'app.status',
      text: SCRIPTED ? 'Ready, with the scripted turn.' : 'Ready.',
    });
  });
}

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
