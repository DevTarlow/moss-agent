/**
 * Electron main entry.
 *
 * Responsibilities, in order: relocate app state if the environment asks for it,
 * take the single-instance lock, resolve the paths, register the one IPC
 * handler, and open the window. The window is sandboxed and has no Node access;
 * everything it can do goes through the preload bridge.
 *
 * The single-instance lock is not a convenience. The agent runs one turn at a
 * time, and that guarantee is in-process only — two copies of the app would each
 * believe they were the only one, and would take turns writing the same
 * conversation files. The lock is what makes "one instance" true, and it is why
 * relocating the user-data directory has to happen before it is taken.
 */
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  globalShortcut,
  nativeImage,
  session,
} from 'electron';

import {IPC_EVENT_CHANNEL} from '@marimo/protocol';
import {SHORTCUTS} from '../shared/shortcuts.js';
import {SplashWindow, splashHtml} from './splash.js';
import {SettingsWindow, settingsHtml} from './settings-window.js';
import {companionMenu} from './companion-menu.js';
import {ADD_SPACE_ID} from './companion-menu.js';
import type {CompanionMenuItem} from './companion-menu.js';
import {pickSpaceFolder} from './folders.js';
import type {
  AgentUiEvent,
  ListenSettings,
  SettingsRoute,
  SpeechSettings,
  ThemeMode,
} from '@marimo/protocol';
import {defaultStoredSettings, resetInstall} from '@marimo/runtime';

import {adoptFormerUserDataDir, PRODUCT_NAME} from '../shared/product.js';
import {
  isWaylandSession,
  withDisabledFeature,
} from '../shared/chromium-flags.js';

import {registerIpcHandler} from './ipc.js';
import {PluginService} from './plugins.js';
import {Companion} from './companion.js';
import {noticeFor, trayMenu} from './tray.js';
import type {TrayItem} from './tray.js';
import {AgentService} from './agent.js';
import {disable, statusOf} from './service.js';
import type {ServiceContext} from './service.js';
import {installAssetHandler, registerAssetScheme} from './assets.js';
import {registerMediaScheme} from './media/decode-window.js';
import {
  isAppPermission,
  isMicrophoneRequest,
  isOwnPage,
} from './permissions.js';
import {
  applyUserDataPath,
  resolvePaths,
  userDataDisagreement,
} from './paths.js';
const moduleDir = dirname(fileURLToPath(import.meta.url));
const devServerUrl = process.env['MARIMO_DEV_SERVER_URL'];

/*
 * Before anything else, and before the app is ready: Electron keeps the
 * single-instance lock inside the user-data directory, so deciding which
 * directory that is has to happen before the lock is requested. It is decided
 * rather than derived from the app's name, because the app is Marimo Bot and the
 * folder has not always been called that — see `applyUserDataPath`.
 *
 * The migration comes first and has to: `applyUserDataPath` creates the directory
 * it is handed, so a move attempted after it would find the new folder already
 * there and have to guess whether that meant a fresh install or a half-finished
 * one. An install that never migrated keeps every conversation; the alternative
 * is a window that opens on an empty folder and looks like a fresh install.
 */
adoptFormerUserDataDir();
applyUserDataPath();

/*
 * Spoken replies are started by a click and then play after a model round trip.
 * Chromium's autoplay policy counts the click as a gesture, but the gap between
 * the click and the audio is long enough to look like a fresh page in some
 * builds; this is a desktop app with no untrusted content, so the policy is
 * relaxed once rather than asking the renderer to hit play and catch a refusal.
 */
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

/*
 * Electron's Wayland backend and Vulkan do not agree: with the Wayland ozone
 * backend alone, the GPU process prints
 * "'--ozone-platform=wayland' is not compatible with Vulkan" and can restart.
 * Chromium's own Vulkan feature is not something this window uses: the model is
 * the server the person runs, a separate process that opens Vulkan itself when
 * it has a device. Disabling only Chromium's feature keeps native Wayland and
 * leaves the person's engine on the card. The other repair the warning offers is
 * forcing X11, which would give up native Wayland for no gain here.
 *
 * `disable-features` is merged rather than replaced: a launcher or a future
 * default can already have entries there, and overwriting them would quietly
 * turn something else back on.
 */
if (process.platform === 'linux') {
  const disabled = app.commandLine.getSwitchValue('disable-features');
  const merged = withDisabledFeature(disabled, 'Vulkan');
  if (merged !== disabled) {
    app.commandLine.appendSwitch('disable-features', merged);
  }
}

/*
 * Disabling the Vulkan feature is not enough on Wayland, and the warning that
 * remains is the same one. Chromium enables WebGPU-on-Vulkan-through-GL interop
 * only on Wayland, and that path creates a Vulkan device before any page asks
 * for WebGPU — `GpuInit` calls `InitializeVulkan()` for it even when the Vulkan
 * feature is off, and the Wayland surface factory prints the incompatibility.
 *
 * `--use-webgpu-adapter=opengles` is the switch that turns that path off
 * (`GetWebGPUOnVulkanViaGLInterop` answers disabled for the OpenGL ES adapter).
 * Nothing in this window uses WebGPU, so choosing that adapter costs nothing;
 * leaving it unset costs a Vulkan device at every boot.
 *
 * A launcher that already chose an adapter keeps its choice: it may have a
 * reason, and this is the app's preference, not its requirement.
 */
if (
  process.platform === 'linux' &&
  isWaylandSession(
    process.platform,
    app.commandLine.getSwitchValue('ozone-platform'),
    process.env,
  ) &&
  !app.commandLine.hasSwitch('use-webgpu-adapter')
) {
  app.commandLine.appendSwitch('use-webgpu-adapter', 'opengles');
}

/**
 * The mascot, for the window and taskbar icon.
 *
 * The renderer gets its copy of this through Vite; the main process needs a real
 * path, resolved from `dist/main` back to the app root so it works both in
 * development and in an unpacked build. Packaging will need this PNG beside
 * generated `.ico`/`.icns` copies, so a missing file is tolerated rather than
 * fatal.
 */
const windowIcon = join(moduleDir, '..', '..', 'assets', 'marimo-logo.png');

/**
 * How long the window has to paint "this is happening" before the process goes.
 *
 * A reset answers the call and then ends the app, and without a pause the reply
 * and the exit are the same frame — so the screen somebody is looking at never
 * says anything, and the app appears to have crashed rather than to have done
 * what it was asked.
 */
const RESET_EXIT_MS = 400;

let agent: AgentService | undefined;
/** The plugins, while the app is open. */
let pluginService: PluginService | undefined;

/**
 * Broadcast to every window that can draw it.
 *
 * **Two surfaces, and the companion is not a decoration of Settings.** An event
 * that reaches only one of them is not merely late in the other. The moss is
 * *built* from this stream: bubbles are drawn from `turn.started` and
 * `text.delta`, and the stored messages above them are re-read when
 * `turn.completed` arrives — a moss that hears nothing looks healthy and
 * completely silent. The Settings window draws its download progress bars and
 * its model-server status from the same stream, so a card that heard nothing
 * would show a frozen download or a status from the last time it was opened.
 *
 * Also where the tray and the notifications learn what happened, because this is
 * the one place every event passes through: a job finishing, a connector coming
 * up, a turn starting. Hanging the tray off it means the menu cannot go stale
 * because somebody forgot to call a refresh somewhere.
 */
export function broadcast(event: AgentUiEvent): void {
  // The Settings window is absent until somebody opens it, and its sender
  // tolerates that.
  settingsWindow?.send(IPC_EVENT_CHANNEL, event);
  // Through the companion's own sender, which is already how it is written to —
  // and which tolerates a pet that has not been created yet.
  companion?.send(IPC_EVENT_CHANNEL, event);

  switch (event.type) {
    case 'job.changed':
      void refreshJobs();
      return;
    case 'mcp.status':
    case 'turn.started':
    case 'turn.completed':
    case 'turn.failed':
    case 'turn.aborted':
      refreshTray();
      break;
    default:
      break;
  }

  maybeNotify(event);
}

/**
 * Writes a PNG of the window and exits.
 *
 * Moved to `scripts/smoke.mjs`. Capturing belongs to the check that needs the
 * image, not to the app: this file had a `--capture` flag for a while, and it
 * was a hook that could fail — `capturePage` does not work without a GPU — in
 * code that ships. The smoke script drives a window over the DevTools protocol
 * instead, which needs nothing from the app.
 */

/** A problem to show the user, decided while the app starts. */
let startupWarning: string | undefined;

/**
 * The theme preference, kept in step with the settings file.
 *
 * A plain variable because `app.info` is answered synchronously and the settings
 * store is not — so the value is refreshed whenever the file changes rather than
 * read on every call.
 */
let storedThemeMode: ThemeMode = 'system';

/** Re-reads the preference, and tells the window if it moved. */
async function refreshThemeMode(): Promise<void> {
  if (agent === undefined) {
    return;
  }
  try {
    const settings = await agent.settings();
    const next = settings.appearance.theme;
    if (next !== storedThemeMode) {
      storedThemeMode = next;
      broadcast({type: 'theme.changed', mode: next});
    }
  } catch {
    // A settings file that cannot be read leaves the last known answer in
    // place, which is better than the window losing its colours over it.
  }
}

/**
 * The tray, when there is one.
 *
 * Its existence is what makes closing the window not mean quitting, so it is
 * also what `close` and `window-all-closed` consult before deciding.
 */
let tray: Tray | undefined;
/**
 * The floating companion, once one has been built.
 *
 * Built at startup rather than on first use, because "has the user switched this
 * on" has to be answered before anything can decide whether to show it — and the
 * window it builds is cheap when it is hidden.
 */
let companion: Companion | undefined;
/** The first-run window, while it is up. */
let splash: SplashWindow | undefined;
/**
 * The Settings window, built on first use.
 *
 * Not at startup: most launches never open it, and a window that exists only to
 * be focused is one more thing that can be left behind. The moss's cog, the
 * tray, the shortcut and the search command all come through `openSettingsWindow`.
 */
let settingsWindow: SettingsWindow | undefined;

/**
 * Pushes the companion's settings at the window that has to obey them.
 *
 * Two owners, one file. `alwaysOnTop` is the window manager's business and is
 * applied to the `BrowserWindow` here; the other three are how the renderer
 * draws and what it asks for, and reach it as an event. Both happen on the same
 * path, so a settings write cannot take effect in one place and not the other.
 *
 * Called after every settings write as well as at startup: the pet window is a
 * separate document from the settings screen, so nothing over there has a return
 * value to read.
 */
async function refreshCompanionSettings(): Promise<void> {
  if (agent === undefined || companion === undefined) {
    return;
  }
  try {
    const {companion: next} = await agent.settings();
    if (JSON.stringify(next) === JSON.stringify(companion.currentSettings())) {
      return;
    }
    companion.applySettings(next);
    broadcast({type: 'companion.changed', settings: next});
  } catch {
    // The same rule the theme follows: an unreadable settings file leaves the
    // last known answer in place rather than taking the pet down with it.
  }
}

/** The spoken-replies block, as the window and the pet last saw it. */
let lastSpeechSettings: SpeechSettings | undefined;

/**
 * Tells both windows when the spoken-replies block changes.
 *
 * The pet is a separate document, and the switch that starts and stops it lives
 * in the other window, so a hook that only read settings on mount would keep
 * speaking after the switch was turned off — or stay silent after it was turned
 * on — until the pet was reopened.
 */
async function refreshSpeechSettings(): Promise<void> {
  if (agent === undefined) {
    return;
  }
  try {
    const {speech: next} = await agent.settings();
    if (JSON.stringify(next) === JSON.stringify(lastSpeechSettings)) {
      return;
    }
    lastSpeechSettings = next;
    broadcast({type: 'speech.changed', settings: next});
  } catch {
    // The same rule the companion follows: an unreadable file leaves the last
    // known answer in place rather than guessing at a change.
  }
}

/** The voice-input block, as the window and the pet last saw it. */
let lastListenSettings: ListenSettings | undefined;

/**
 * Tells both windows when the voice-input block changes.
 *
 * The device and the two behaviour switches live in the settings screen in the
 * main window, while the moss's microphone button reads them from its own copy.
 * `listen.changed` is how the pet's copy moves without reopening it.
 */
async function refreshListenSettings(): Promise<void> {
  if (agent === undefined) {
    return;
  }
  try {
    const {listen: next} = await agent.settings();
    if (JSON.stringify(next) === JSON.stringify(lastListenSettings)) {
      return;
    }
    lastListenSettings = next;
    broadcast({type: 'listen.changed', settings: next});
  } catch {
    // The same rule the companion follows: an unreadable file leaves the last
    // known answer in place rather than guessing at a change.
  }
}

/**
 * Allowing the clipboard and the microphone, and nothing else.
 *
 * Two features, both reached by pressing a button in this app's own window:
 * Chromium routes `navigator.clipboard.writeText()` through these handlers as
 * `clipboard-sanitized-write`, and `getUserMedia({audio})` as `media`. Denying
 * either was silent: the caller's rejection handler had nothing to show, so it
 * looked unwired.
 *
 * The boundary still matters: a page that is not one of this app's own windows
 * must not write the clipboard or open a microphone, and nothing here allows a
 * camera. The host's one-capture lease is the second gate on the microphone.
 */
function installSessionPermissions(): void {
  const ownPage = (url: string): boolean => isOwnPage(url, devServerUrl);

  session.defaultSession.setPermissionRequestHandler(
    (contents, permission, callback, details) => {
      /*
       * A request that reaches here is for a clipboard write or a media device.
       * The microphone is the only media device this app has a feature for, so
       * a `media` request is granted only when every type it asks for is audio;
       * a camera request arrives under the same name and is refused here. Any
       * other permission was refused by `isAppPermission` before the OS prompt.
       */
      const own = ownPage(contents.getURL());
      if (permission === 'media') {
        const mediaTypes =
          'mediaTypes' in details ? details.mediaTypes : undefined;
        callback(own && isMicrophoneRequest(permission, mediaTypes));
        return;
      }
      callback(isAppPermission(permission) && own);
    },
  );

  session.defaultSession.setPermissionCheckHandler(
    (_contents, permission, requestingOrigin) =>
      isAppPermission(permission) && ownPage(requestingOrigin),
  );
}

async function bootstrap(): Promise<void> {
  const paths = resolvePaths();

  installSessionPermissions();

  /*
   * The handler for the pictures the window shows: the images a conversation
   * attached, and the screenshots a turn took. It has to exist before the window
   * loads, because a scheme with no handler answers every request with a failure
   * rather than waiting for one to appear.
   *
   * The conversation lookup is a closure over the agent, which starts below:
   * resolving a chat to its Space is the runtime's rule, and by the time a
   * picture is asked for the agent is either there or the request is answered
   * with a 404 like every other one that cannot be served.
   */
  installAssetHandler({
    computerRoot: paths.computer,
    conversationRoot: async (profileId, sessionId) =>
      await agent?.conversationFolder(profileId, sessionId),
  });

  /*
   * One description of this install's background service, used by the card that
   * switches it on and by the reset that switches it off. Two copies would be
   * two answers to "which unit is mine", and the one that was wrong would be the
   * one that left a timer waking every minute against an install that no longer
   * exists.
   */
  const serviceContext: ServiceContext = {
    paths,
    // The app's own binary. Asked to be Node by the unit, this is the same
    // process image the runner runs as.
    execPath: process.execPath,
    appPath: app.getAppPath(),
    home: homedir(),
    // Resolved now and written into the definition rather than read when the
    // timer fires: a service started at login may not have these.
    configHome: process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'),
    // Read per call rather than captured: the connector can change while the
    // app is open, and a copy taken here would answer about the one that was
    // active when the window opened.
    readSettings: async () =>
      agent === undefined ? defaultStoredSettings() : await agent.settings(),
  };

  /**
   * Erases this install and ends the app, so that opening it again is a first
   * run.
   *
   * The order is the whole of it, and each step prevents a failure that is
   * invisible when it happens:
   *
   * 1. **The OS timer and the login item, first.** Both live outside the
   *    user-data folder, so deleting that folder would leave a scheduled runner
   *    waking every minute against an install that is no longer there, and
   *    Marimo Bot starting itself at the next login. Best effort — neither is
   *    worth failing the whole reset over, and both are reported to the log.
   * 2. **The agent stops.** That is what releases the app lock, ends the MCP
   *    child processes and shuts the recall engine down; deleting files under a
   *    live engine leaves a child holding a directory that is gone.
   * 3. **The Settings window's own writes are cancelled.** Its close handler
   *    writes the geometry back, and a recent drag may still be sitting on the
   *    debounce, so destroying it without reporting the close is what keeps
   *    `settings-window.json` from reappearing after the folder is emptied.
   * 4. **The folder is emptied** — see `resetInstall`, which is the part with a
   *    test.
   * 5. **The process ends, and does not come back.** `app.exit` rather than
   *    merely closing the window: every store in this app reads its document
   *    once and keeps the answer, so a window that stayed open would write the
   *    old settings back on the next click and the reset would undo itself.
   *    `app.relaunch()` was here first and was wrong — it left a fresh install
   *    running as a tray icon, which reads as a reset that did not happen, and
   *    it hid the one state the app should be in afterwards: nothing.
   */
  const resetMarimo = async (): Promise<void> => {
    quitting = true;

    try {
      app.setLoginItemSettings({openAtLogin: false});
    } catch (failure) {
      // A platform that cannot answer is a platform where this was not set.
      console.error('[marimo] could not clear start at login:', failure);
    }

    try {
      if ((await statusOf(serviceContext)).installed) {
        await disable(serviceContext);
      }
    } catch (failure) {
      console.error(
        '[marimo] could not remove the background service:',
        failure,
      );
    }

    await shutdown();

    settingsWindow?.destroy();
    settingsWindow = undefined;

    await resetInstall(paths);

    /*
     * The pause is the window painting the sentence saying what is happening —
     * and it is also the one window in which a settings write already in flight
     * can land. So the last thing before the exit is one more sweep, rather than
     * a sleep and a hope: a `settings.json` that comes back is read by the next
     * launch as a current file, so the first-run screen never appears and the
     * reset has undone itself in silence.
     */
    await new Promise((resolve) => setTimeout(resolve, RESET_EXIT_MS));
    const settled = await resetInstall(paths);

    if (settled.failures.length > 0) {
      /*
       * The only place this can go. The window is on its way out and the next
       * launch is a fresh install with nowhere to show a message about the last
       * one; a file the OS would not release is the ordinary case, and it is the
       * app's own profile rather than the user's data.
       */
      console.error('[marimo] reset left files behind:', settled.failures);
    }

    app.exit(0);
  };

  const disagreement = userDataDisagreement();
  if (disagreement !== undefined) {
    /*
     * Loud on purpose, and shown in the window as well as logged. Nothing else
     * fails when this is wrong — the background service simply never finds
     * anything due — so this warning is the only evidence the user would ever
     * get, and a console line is evidence nobody in a packaged app can see.
     */
    console.warn(`[marimo] ${disagreement}`);
    startupWarning = disagreement;
  }

  /*
   * The agent starts before the window, and a failure here does not stop the
   * window opening. A broken settings file, an unreadable profile or a server
   * that will not dial must leave the user with an app they can fix — the
   * alternative is a process with no window and nothing to click, which is the
   * one failure a desktop app cannot recover from.
   */
  agent = new AgentService({
    paths,
    sendEvent: broadcast,
    pluginTools: async () =>
      (await pluginService?.toolDefinitions()) ?? [],
  });
  try {
    await agent.start();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error('[marimo] the agent failed to start:', detail);
    await agent.stop().catch(() => undefined);
    agent = undefined;
  }

  /*
   * Plugins start after the agent, and their tools are read through a closure,
   * so a plugin switched on later reaches the next turn. A plugin failure here
   * is logged rather than fatal: the window and the chat still work without it.
   */
  pluginService = new PluginService({
    paths,
    settings: {
      load: async () => await (agent ?? failNoAgent()).settings(),
      patch: async (patch) => {
        const service = agent ?? failNoAgent();
        await service.updateSettings(patch);
        return await service.settings();
      },
    },
    runTurn: async (plugin, text) =>
      (await agent?.pluginTurn(plugin, text)) ?? {
        ok: false,
        text: 'The assistant is not running.',
      },
    onChanged: () => {
      broadcast({type: 'plugins.changed'});
    },
  });
  void pluginService.startEnabled().catch((error: unknown) => {
    console.error('[marimo] a plugin did not start:', error);
  });

  registerIpcHandler({
    paths,
    agent: () => agent,
    plugins: () => pluginService,
    /*
     * The preference as stored, read fresh each time rather than cached: the
     * window can change it, and a cached answer would leave the theme switch
     * disagreeing with the file it just wrote.
     */
    themeMode: () => storedThemeMode,
    /*
     * Re-read after a settings write, since that is where the theme can change.
     * A callback rather than an event: the write happens in the IPC handler, and
     * inventing a broadcast for something with exactly one producer would be a
     * second mechanism for the same fact.
     */
    onSettingsChanged: () => {
      void refreshThemeMode();
      void refreshCompanionSettings();
      void refreshSpeechSettings();
      void refreshListenSettings();
    },
    companion: () => companion,
    ...(startupWarning === undefined ? {} : {warning: startupWarning}),
    service: serviceContext,
    onReset: resetMarimo,
    onFinishSetup: finishSetup,
    onCompanionMenu: () => {
      void showCompanionMenu();
    },
    onOpenSettings: (route) => {
      void openSettingsWindow(route);
    },
  });

  /*
   * The tray comes before the window, and before anything can be closed. What
   * makes closing a window safe is that there is a tray to reopen it from, so
   * creating it afterwards would leave a moment where closing meant quitting —
   * and closing is exactly what a user does in the first second.
   */
  createTray();

  globalShortcut.register(SHORTCUTS.toggleCompanion, () => {
    if (companion?.isVisible() === true) {
      void companion.hide();
    } else {
      void companion?.show();
    }
    refreshTray();
  });
  globalShortcut.register(SHORTCUTS.openSettings, () => {
    void openSettingsWindow();
  });

  /*
   * Opened hidden when the OS started this at login. A window in somebody's face
   * every morning is one they turn the feature off to escape.
   */
  // On by default, because a companion nobody can find is one nobody uses —
  // and off is one tick away in the tray.
  const companionEnabled = true;

  companion = new Companion({
    stateFile: join(paths.userData, 'companion-state.json'),
    preload: join(moduleDir, '..', 'preload', 'index.cjs'),
    htmlPath: join(moduleDir, '..', 'renderer', 'companion.html'),
    ...(devServerUrl === undefined ? {} : {devServerUrl}),
    ...(existsSync(windowIcon) ? {icon: windowIcon} : {}),
  });
  /*
   * Before it is shown, so the window is built the way the user asked rather
   * than at the defaults and corrected a frame later.
   */
  await refreshCompanionSettings();
  await refreshSpeechSettings();
  await refreshListenSettings();
  const startedHidden = process.argv.includes('--hidden');
  const stored = await agent?.settings().catch(() => undefined);
  const setupSeen = stored?.setupSeen ?? true;

  if (!setupSeen) {
    /*
     * First run: the splash, and nothing else. The moss would have nothing to
     * say until a server answers, and there is no window behind it to hold an
     * empty conversation while the questions are asked.
     */
    splash = new SplashWindow({
      preload: join(moduleDir, '..', 'preload', 'index.cjs'),
      htmlPath: splashHtml(join(moduleDir, '..', 'renderer')),
      ...(devServerUrl === undefined ? {} : {devServerUrl}),
      ...(existsSync(windowIcon) ? {icon: windowIcon} : {}),
      onFinished: () => {
        void handOverToCompanion();
      },
      onAbandoned: () => {
        quitting = true;
        void shutdown().then(() => {
          app.quit();
        });
      },
    });
    await splash.open();
  } else if (companionEnabled && !startedHidden) {
    await companion.show();
  }

  await refreshJobs();
  await refreshSpaces();
  await refreshThemeMode();
}

/**
 * Whether the app should stay running with no window.
 *
 * True whenever there is a tray to get it back from. Without one, closing the
 * window has to mean quitting: a process with no window and no way to reach it
 * is one the user can only kill from a task manager.
 */
function staysResident(): boolean {
  return tray !== undefined;
}

/** Whether the app comes back after a login. */
function startAtLogin(): boolean {
  try {
    return app.getLoginItemSettings().openAtLogin;
  } catch {
    // A platform that cannot answer is one where the switch has nothing to show,
    // and "off" is the honest reading of that.
    return false;
  }
}

function setStartAtLogin(on: boolean): void {
  app.setLoginItemSettings({
    openAtLogin: on,
    /*
     * Started hidden. A login that opens a window in somebody's face every
     * morning is one they turn off again — and the flag is what the start-up
     * path reads to decide.
     */
    args: ['--hidden'],
  });
  refreshTray();
}

/** Creates the tray, and the icon it needs. */
function createTray(): void {
  if (tray !== undefined) {
    return;
  }
  const icon = nativeImage.createFromPath(windowIcon);
  tray = new Tray(
    icon.isEmpty()
      ? nativeImage.createEmpty()
      : icon.resize({width: 22, height: 22}),
  );
  tray.setToolTip(PRODUCT_NAME);
  // A click on the icon is the gesture people try first; on Windows and Linux a
  // menu on left-click is the convention, so both do the same thing here. What
  // it does is show or hide the moss: the moss is the app, so a click on the app's
  // own icon bringing back anything else would be the workbench by another route.
  tray.on('click', () => {
    if (companion?.isVisible() === true) {
      companion.hide();
    } else {
      void companion?.show();
    }
    refreshTray();
  });
  refreshTray();
}

/** Rebuilds the tray menu from what is true now. */
function refreshTray(): void {
  if (tray === undefined) {
    return;
  }
  const items: TrayItem[] = trayMenu({
    startAtLogin: startAtLogin(),
    jobs: jobsForTray(),
    busy: agent?.isBusy() ?? false,
    connectors: agent?.mcpStatuses() ?? {},
    companionVisible: companion?.isVisible() ?? false,
    spaces: traySpaces.spaces,
    activeWorkspaceId: traySpaces.activeWorkspaceId,
  });

  tray.setContextMenu(
    Menu.buildFromTemplate(menuTemplate(items, runCompanionAction)),
  );
}

/** The jobs the tray summarises. Read synchronously, so it is cached. */
let trayJobs: Awaited<ReturnType<AgentService['jobs']>> = [];
function jobsForTray(): typeof trayJobs {
  return trayJobs;
}

/**
 * The Spaces the menus draw. Also cached, for the same reason: a menu is built
 * synchronously and cannot wait for a store read.
 */
let traySpaces: {
  spaces: {id: string; name: string}[];
  activeWorkspaceId: string | null;
} = {spaces: [], activeWorkspaceId: null};

/**
 * Re-reads the Spaces and rebuilds whichever menu is showing.
 *
 * Called when the app starts, after a switch made in the main process, and
 * after a folder is loaded through the picker. A window that switches Space
 * itself emits `scope.changed`, and the tray follows on its own read — this is
 * the main-process half of the same fact.
 */
async function refreshSpaces(): Promise<void> {
  if (agent === undefined) {
    traySpaces = {spaces: [], activeWorkspaceId: null};
    refreshTray();
    return;
  }
  try {
    const state = await agent.workspaces();
    traySpaces = {
      spaces: state.workspaces.map((space) => ({
        id: space.id,
        name: space.name,
      })),
      activeWorkspaceId: state.activeWorkspaceId,
    };
    refreshTray();
  } catch {
    // A Spaces file that cannot be read is reported in the window; a menu
    // showing the last list is better than one that vanished.
  }
}

/** Refreshes the cached summary the tray draws from. */
async function refreshJobs(): Promise<void> {
  if (agent === undefined) {
    trayJobs = [];
    return;
  }
  try {
    trayJobs = await agent.jobs();
    refreshTray();
  } catch {
    // A jobs file that cannot be read is reported in the window; the tray
    // showing a stale count for a moment is better than it disappearing.
  }
}

/**
 * One command, from the tray or from the moss's menu.
 *
 * The two menus are drawn from one list of actions, so they are dispatched from
 * one switch: a second dispatcher is how the tray and the moss came to offer the
 * same commands under different names.
 */
async function runCompanionAction(id: string): Promise<void> {
  if (id.startsWith('space:')) {
    const workspaceId = id.slice('space:'.length);
    try {
      await agent?.selectWorkspace(workspaceId);
    } catch (failure) {
      console.error('[marimo] could not switch space:', failure);
    }
    /*
     * Both windows draw the current Space — the moss's pill and the tray's
     * submenu — and the switch happened in the main process, so neither asked.
     * `scope.changed` is the event declared for exactly this and, until now,
     * never emitted.
     */
    broadcast({type: 'scope.changed', scope: 'workspace'});
    await refreshSpaces();
    return;
  }

  switch (id) {
    case 'toggle-companion':
      if (companion?.isVisible() === true) {
        companion.hide();
      } else {
        await companion?.show();
      }
      refreshTray();
      return;
    case ADD_SPACE_ID:
      await addSpaceFromPicker();
      return;
    case 'search':
      await openSettingsWindow({search: true});
      return;
    case 'settings':
      await openSettingsWindow();
      return;
    case 'start-at-login':
      setStartAtLogin(!startAtLogin());
      return;
    case 'quit':
      quitting = true;
      await shutdown();
      app.quit();
      return;
    default:
      return;
  }
}

/**
 * The native folder picker behind "Open another folder…".
 *
 * The same dialog the Space card and the first run use, so a folder loaded from
 * the moss's menu is a Space in exactly the same sense as one loaded from the
 * setup flow. A cancelled picker is an answer, not a failure.
 */
async function addSpaceFromPicker(): Promise<void> {
  const service = agent;
  if (service === undefined) {
    return;
  }
  try {
    const state = await service.workspaces();
    const active = state.workspaces.find(
      (space) => space.id === state.activeWorkspaceId,
    );
    const path = await pickSpaceFolder(
      active?.path ?? resolvePaths().defaultWorkspace,
    );
    if (path === undefined) {
      return;
    }
    await service.addWorkspace(path);
    broadcast({type: 'scope.changed', scope: 'workspace'});
    await refreshSpaces();
  } catch (failure) {
    console.error('[marimo] could not load a space:', failure);
  }
}

/**
 * The menu template, for the tray and for the moss.
 *
 * Radio for the Space list (one of them is current) and checkbox for a switch
 * that is on or off (Start at login): Electron draws the two differently, and
 * the distinction is the one the menu means.
 */
function menuTemplate(
  items: readonly CompanionMenuItem[],
  onCommand: (id: string) => void,
): Electron.MenuItemConstructorOptions[] {
  return items.map((item) => {
    if (item.type === 'separator') {
      return {type: 'separator' as const};
    }
    return {
      ...(item.label === undefined ? {} : {label: item.label}),
      ...(item.radio === true
        ? {type: 'radio' as const, checked: item.checked === true}
        : item.checked === undefined
          ? {}
          : {type: 'checkbox' as const, checked: item.checked}),
      ...(item.enabled === undefined ? {} : {enabled: item.enabled}),
      ...(item.submenu === undefined
        ? {}
        : {submenu: menuTemplate(item.submenu, onCommand)}),
      ...(item.id === undefined
        ? {}
        : {click: () => onCommand(item.id as string)}),
    };
  });
}

/**
 * Opens Settings, creating the window if there is none.
 *
 * The one path every entry point uses — the moss's cog, the tray, the global
 * shortcut and the search command. `route` is the only thing a caller can say
 * that the window does not know. The await is the cold-start fix: by the time
 * this returns, the window exists and has the route.
 */
async function openSettingsWindow(route?: SettingsRoute): Promise<void> {
  if (settingsWindow === undefined) {
    settingsWindow = new SettingsWindow({
      preload: join(moduleDir, '..', 'preload', 'index.cjs'),
      htmlPath: settingsHtml(join(moduleDir, '..', 'renderer')),
      ...(devServerUrl === undefined ? {} : {devServerUrl}),
      ...(existsSync(windowIcon) ? {icon: windowIcon} : {}),
      stateFile: join(resolvePaths().userData, 'settings-window.json'),
      onOpened: () => {
        /*
         * The moss floats above ordinary windows, so leaving it on top while
         * Settings is open would cover the controls the person just asked to
         * use. The preference is untouched; the pause ends when this window
         * closes.
         */
        companion?.suspendFloating(true);
      },
      onClosed: () => {
        companion?.suspendFloating(false);
      },
    });
  }
  try {
    await settingsWindow.open(route);
  } catch (failure) {
    console.error('[marimo] the Settings window did not open:', failure);
  }
}

/**
 * The moss's own menu.
 *
 * Native rather than a popover in the companion's renderer: that window is
 * frameless and click-through, and a menu drawn inside it would be clipped to a
 * 340px rectangle and would keep the mouse over the desktop while it was open.
 * The actions are the ones a floating assistant is asked for — whether it is on
 * screen, where it works, how to search it, how to configure it, and the way
 * out.
 */
async function showCompanionMenu(): Promise<void> {
  const spec = companionMenu({
    spaces: traySpaces.spaces,
    activeWorkspaceId: traySpaces.activeWorkspaceId,
    visible: companion?.isVisible() ?? false,
    startAtLogin: startAtLogin(),
  });
  const menu = Menu.buildFromTemplate(menuTemplate(spec, runCompanionAction));
  menu.popup({window: BrowserWindow.getFocusedWindow() ?? undefined});
}

/**
 * The first run is over.
 *
 * Recorded before the windows change, so a crash in between still marks it as
 * done. The splash closes itself and tells this process it finished, which is
 * where the moss appears and says hello — the handoff is one greeting rather
 * than an empty desktop and a window that has to be found.
 */
async function finishSetup(): Promise<void> {
  const service = agent;
  if (service !== undefined) {
    await service.updateSettings({setupSeen: true});
  }
  splash?.finish();
  splash = undefined;
}

/** Shows the moss once the first run is done, and says one line in it. */
async function handOverToCompanion(): Promise<void> {
  if (companion === undefined) {
    return;
  }
  await companion.show();
  const profile =
    await agent?.profile().catch(() => undefined);
  broadcast({
    type: 'companion.greeting',
    text: profile === undefined
      ? 'I am here. Right-click me for Settings, another folder, or search.'
      : `I am ${profile.name}. Right-click me for Settings, another folder, or search.`,
  });
  refreshTray();
}

/**
 * Shows a notification for something that needs the user.
 *
 * The rule lives in `tray.ts` and is deliberately narrow: *needs you*, not
 * *happened*.
 */
function maybeNotify(event: AgentUiEvent): void {
  if (!Notification.isSupported()) {
    return;
  }
  /*
   * Only when neither surface is in front of them. A notification for something
   * already on screen is noise, and it is the noise that teaches people to
   * dismiss the ones that matter.
   */
  if (
    (companion?.isVisible() === true && companion.isFocused()) ||
    settingsWindow?.isFocused() === true
  ) {
    return;
  }
  const notice = noticeFor(event as {type: string});
  if (notice === undefined) {
    return;
  }
  const shown = new Notification({title: notice.title, body: notice.body});
  shown.on('click', () => {
    /*
     * The moss is the app, so a notification brings back the moss — the surface
     * that can show the approval card or the failed turn it is about.
     */
    void companion?.show();
  });
  shown.show();
}

/** A settings read or write before the agent exists is a startup-order bug. */
function failNoAgent(): never {
  throw new Error('The agent is not running.');
}

/**
 * Stops the agent before the process goes.
 *
 * Awaited rather than fired and forgotten, because the agent holds MCP child
 * processes and a half-written conversation: quitting out from under it leaves
 * both behind. Idempotent, because `window-all-closed` and `before-quit` can
 * both arrive.
 */
let shuttingDown = false;

/**
 * Whether the user asked to quit, as opposed to closing a window.
 *
 * The distinction the whole of the tray behaviour rests on: with a tray, closing
 * the window leaves the app running, and only an explicit quit ends it. Without
 * this flag every `close` would be read as "the user is finished".
 */
let quitting = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  splash?.close();
  splash = undefined;
  settingsWindow?.destroy();
  settingsWindow = undefined;
  globalShortcut.unregisterAll();
  companion?.destroy();
  companion = undefined;
  const plugins = pluginService;
  pluginService = undefined;
  await plugins?.dispose().catch((error: unknown) => {
    console.error('[marimo] a plugin did not stop cleanly:', error);
  });
  const service = agent;
  agent = undefined;
  await service?.stop().catch((error: unknown) => {
    console.error('[marimo] the agent did not stop cleanly:', error);
  });
}

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  // Another copy owns the user-data directory. Hand over and leave, rather than
  // racing it for the same conversation files.
  app.quit();
} else {
  /*
   * Before anything is ready, and deliberately: Electron reads a custom scheme's
   * privileges once, while it builds the URL request factory inside the ready
   * sequence. A call after that is a warning nobody reads and a scheme that
   * stays non-standard — which for `marimo-media://` means a video whose seeks
   * never arrive, or a frame that taints the canvas it is drawn into.
   */
  registerMediaScheme();

  /*
   * The app's own image scheme, for the same reason and in the same place. It
   * serves a conversation's attached pictures and the screenshots a turn took;
   * the handler itself is installed after the app is ready, because Electron
   * does not build the request job factory before then.
   */
  registerAssetScheme();

  /*
   * Launching the app again brings the moss back.
   *
   * The moss rather than the Settings window, because relaunching is how
   * somebody asks for the app, and the app is the moss. It may have been hidden
   * from the tray, so this shows it rather than only focusing a visible one — an
   * app that appears not to start is one people conclude is broken.
   */
  app.on('second-instance', () => {
    void companion?.show();
    refreshTray();
  });

  app.on('window-all-closed', () => {
    /*
     * Staying up is the point of a tray-resident app, and it is only safe
     * *because* of the tray: a process with no window and no way to reach it is
     * one the user can only kill from a task manager. So the tray's existence is
     * what decides, rather than a constant.
     */
    if (staysResident() && !quitting) {
      return;
    }
    void shutdown().then(() => {
      app.quit();
    });
  });

  /*
   * Every other way out — a signal, a menu, `app.quit()` from anywhere — arrives
   * here, and the agent has to be stopped before the process goes: it holds MCP
   * child processes and a conversation that may be mid-write.
   *
   * The quit is held once while that happens and then allowed through. The
   * `shuttingDown` flag is what makes that terminate rather than loop: the second
   * pass finds the work already done and lets the quit proceed.
   */
  app.on('before-quit', (event) => {
    if (shuttingDown) {
      return;
    }
    event.preventDefault();
    void shutdown().then(() => {
      app.quit();
    });
  });

  void app.whenReady().then(bootstrap);
}
