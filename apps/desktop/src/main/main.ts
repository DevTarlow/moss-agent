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
  DEFAULT_SETTINGS,
  FileSessionStore,
  MemoryStore,
  SettingsStore,
  TurnEngine,
  FALLBACK_WINDOW,
  activeEvents,
  capturePersonal,
  composeInstruction,
  createOpenAiDriver,
  createScriptedDriver,
  estimateTokens,
  measureContext,
  normaliseEndpoint,
  probeModel,
  samplingFor,
  setupReport,
  renderForSummary,
  reserveFor,
  summarise,
  summaryOf,
} from '@moss/core';
import {randomUUID} from 'node:crypto';
import {readdir} from 'node:fs/promises';

import type {
  AgentUiEvent,
  AppInfo,
  BudgetSettings,
  ModelStatus,
  Settings,
  SpaceInfo,
} from '@moss/core';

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

/**
 * What a turn may spend, given the settings document.
 *
 * The document is read before the engine is built and refreshed on every save, so this
 * answers synchronously inside the turn and cannot await a file read mid-turn. Anything
 * unset falls back to the engine's own default rather than to a number written here
 * twice.
 */
const ENGINE_DEFAULTS = {maxSteps: 12, maxToolCalls: 16, timeoutMs: 5 * 60_000};
let settingsCache: Settings = {...DEFAULT_SETTINGS};

function budgetsFrom(document: Settings): {
  maxSteps: number;
  maxToolCalls: number;
  timeoutMs: number;
} {
  return {
    maxSteps: document.budgets?.maxSteps ?? ENGINE_DEFAULTS.maxSteps,
    maxToolCalls:
      document.budgets?.maxToolCalls ?? ENGINE_DEFAULTS.maxToolCalls,
    timeoutMs: document.budgets?.timeoutMs ?? ENGINE_DEFAULTS.timeoutMs,
  };
}

/** Re-reads the document into the cache the turn and the sampling code share. */
async function refreshSettings(): Promise<Settings> {
  settingsCache = await settingsStore().load();
  return settingsCache;
}

function turnEngine(): TurnEngine {
  if (engine !== undefined) {
    return engine;
  }
  engine = new TurnEngine({
    store: sessionStore(),
    /*
     * Read per turn rather than captured once, so Settings can change what a turn may
     * spend without rebuilding the engine — and a rebuilt engine would lose the abort
     * of whatever was already running.
     */
    budgets: () => budgetsFrom(settingsCache),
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
            const facts = await serverFacts(current.modelUrl);
            const sampling = samplingFor(facts?.model, current.samplingMode);
            return {
              url: current.modelUrl,
              ...(facts?.contextTokens === undefined
                ? {}
                : {contextTokens: facts.contextTokens}),
              /*
               * Absent for a model this app has no profile for, and then the request
               * carries no sampling at all. Sending one model's numbers to another is
               * how an app breaks a model it was never tested against.
               */
              ...(sampling === undefined ? {} : {sampling}),
            };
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
          system: async ({tools, workspaceRoot, history}) => {
            const summary = summaryOf(history);
            return composeInstruction({
              agentName: 'Moss',
              tools,
              ...(workspaceRoot === undefined ? {} : {workspaceRoot}),
              ...(summary === undefined ? {} : {summary}),
              memory: await memoryStore().read(),
            });
          },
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

/**
 * Making room before a turn, rather than during one.
 *
 * A conversation that outgrows the window has to be shorter before the request is
 * built, and the only moment that is safe is between turns: a summary landing while
 * the model is reading the conversation would be summarising messages it is about to
 * answer. So this runs at the door, on a conversation that is not running, and its
 * failure is silence — a summary that could not be made leaves the conversation too
 * long but true, which is a better outcome than a turn that does not start.
 *
 * Nothing here is measured on a short conversation. The estimate decides whether the
 * round trip is worth making, and for most conversations it is not: `chars / 4` is
 * wrong by a fraction of a token, and a fraction is nothing beside thirty-two
 * thousand.
 */
async function compactIfNeeded(sessionId: string): Promise<void> {
  const turn = turnEngine();
  if (turn.isRunning(sessionId)) {
    return;
  }

  let events: Awaited<ReturnType<FileSessionStore['read']>>;
  try {
    events = await sessionStore().read(sessionId);
  } catch {
    return;
  }

  const cheap = estimateTokens(renderForSummary(activeEvents(events)));
  const halfWindow = (FALLBACK_WINDOW - reserveFor(FALLBACK_WINDOW)) / 2;
  if (cheap < halfWindow) {
    return;
  }

  const current = await settingsStore().load();
  const status = await serverFacts(current.modelUrl);
  if (status === undefined) {
    return;
  }

  const budget = await measureContext(events, {
    url: current.modelUrl,
    ...(status.contextTokens === undefined
      ? {}
      : {window: status.contextTokens}),
  });
  if (!budget.over) {
    return;
  }

  const sampling = samplingFor(status.model);
  const made = await summarise(events, {
    url: current.modelUrl,
    ...(status.model === undefined ? {} : {model: status.model}),
    ...(sampling === undefined ? {} : {sampling}),
  });
  if (made === undefined) {
    return;
  }

  await sessionStore().append(sessionId, [
    {
      id: randomUUID(),
      sessionId,
      at: new Date().toISOString(),
      type: 'summary',
      text: made.text,
      coversThrough: made.coversThrough,
      replaced: made.replaced,
    },
  ]);
  broadcast({type: 'session.changed', sessionId});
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
  const status = await probeModel(current.modelUrl, {
    fallbackTokens: DEFAULT_CONTEXT_TOKENS,
  });
  remember(status, current.modelUrl);
  return status;
}

/**
 * The last thing a probe said, held for a few seconds.
 *
 * A turn needs the window before it builds its tool context — the read cap depends on
 * it — and a probe per turn would be a request nobody asked for on a loopback address
 * that rarely changes. Thirty seconds is short enough that a server restarted with a
 * bigger `-c` is noticed before a person has finished wondering, and long enough that
 * a burst of turns costs one probe.
 */
const PROBE_TTL_MS = 30_000;
let lastProbe: {url: string; status: ModelStatus; at: number} | undefined;

function remember(status: ModelStatus, url: string): void {
  lastProbe = {url, status, at: Date.now()};
}

/** What the server says about itself, probing when the memory is stale. */
async function serverFacts(url: string): Promise<ModelStatus | undefined> {
  if (
    lastProbe !== undefined &&
    lastProbe.url === url &&
    lastProbe.status.ok &&
    Date.now() - lastProbe.at < PROBE_TTL_MS
  ) {
    return lastProbe.status;
  }
  try {
    const status = await probeModel(url, {
      fallbackTokens: DEFAULT_CONTEXT_TOKENS,
    });
    remember(status, url);
    return status.ok ? status : undefined;
  } catch {
    return undefined;
  }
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
        /*
         * The budgets a turn reads come from the settings cache, so it is refreshed
         * here — before the turn asks for them — rather than only on save. That is what
         * makes a budget saved in a previous launch apply to the first turn of this one.
         */
        await refreshSettings();
        await capturePersonal(memoryStore(), message);
        if (sessionId !== undefined) {
          await compactIfNeeded(sessionId);
        }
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

      case 'model.setup':
        return setupReport(await modelStatus());

      case 'space.info':
        return spaceInfo();

      case 'settings.get':
        return refreshSettings();

      case 'settings.save': {
        const saved = await settingsStore().save({
          ...(typeof input.modelUrl === 'string'
            ? {modelUrl: input.modelUrl}
            : {}),
          ...(typeof input.spaceRoot === 'string'
            ? {spaceRoot: input.spaceRoot}
            : {}),
          ...(typeof input.samplingMode === 'string'
            ? {samplingMode: input.samplingMode}
            : {}),
          ...(typeof input.budgets === 'object' && input.budgets !== null
            ? {budgets: input.budgets as BudgetSettings}
            : {}),
        });
        settingsCache = saved;
        // No broadcast: the caller gets the saved document, and nothing else in the
        // window reads these fields.
        return saved;
      }

      case 'memory.get': {
        const store = memoryStore();
        return {text: await store.read(), path: store.filePath()};
      }

      case 'memory.set': {
        const store = memoryStore();
        await store.save(typeof input.text === 'string' ? input.text : '');
        return {text: await store.read()};
      }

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
