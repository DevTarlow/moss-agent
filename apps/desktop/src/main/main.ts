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

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  shell,
} from 'electron';
import type {MenuItemConstructorOptions} from 'electron';

import {
  BOT_TEMPLATES,
  BotStore,
  CORE_VERSION,
  CheckpointStore,
  DEFAULT_BOT_ID,
  DEFAULT_CONTEXT_TOKENS,
  DEFAULT_MOSS_BOT,
  DEFAULT_SETTINGS,
  DISCORD_PLUGIN_NAME,
  EndpointScheduler,
  FileSessionStore,
  MemoryStore,
  PluginHost,
  SettingsStore,
  TeamOrchestrator,
  TurnEngine,
  FALLBACK_WINDOW,
  activeEvents,
  botOf,
  capturePersonal,
  composeInstruction,
  createOpenAiDriver,
  createScriptedDriver,
  discoverPluginsIn,
  endpointIn,
  estimateTokens,
  loadPluginModule,
  mcpPlugin,
  measureContext,
  normaliseEndpoint,
  panesFrom,
  pendingGatesIn,
  pendingQuestionsIn,
  pluginApprovalState,
  pluginPreferenceKey,
  probeModel,
  readSpaceNotes,
  samplingFor,
  schedulesPlugin,
  setupReport,
  shellPlugin,
  spaceOf,
  renderForSummary,
  reserveFor,
  resolveInsideWorkspace,
  summarise,
  summaryOf,
  teamPlugin,
  themeFrom,
  webPlugin,
  workspaceIn,
  discordPlugin,
} from '@moss/core';
import {randomUUID} from 'node:crypto';
import {open, readdir, stat} from 'node:fs/promises';

import type {
  AgentUiEvent,
  AppInfo,
  BotProfile,
  BudgetSettings,
  ChannelBinding,
  CreateBotInput,
  CreateRoomInput,
  DiscoveredPlugin,
  ModelStatus,
  MossPlugin,
  PluginSummary,
  ScheduleRunInput,
  Settings,
  SpaceSummary,
  SpaceTree,
  SpacesInfo,
  UpdateBotPatch,
} from '@moss/core';

import {SecretVault} from './secrets.js';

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
let checkpoints: CheckpointStore | undefined;
let bots: BotStore | undefined;
let team: TeamOrchestrator | undefined;
let secrets: SecretVault | undefined;
const scheduler = new EndpointScheduler({defaultMaxConcurrent: 1});
const pluginHost = new PluginHost();
/** Which preference key/source is currently behind each mounted host plugin name. */
const activePluginSources = new Map<string, string>();

interface BuiltinPluginSpec {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  plugin: MossPlugin<any>;
  defaultEnabled: boolean;
}

const BUILTIN_PLUGINS: BuiltinPluginSpec[] = [
  {plugin: teamPlugin, defaultEnabled: true},
  {plugin: shellPlugin, defaultEnabled: false},
  {plugin: webPlugin, defaultEnabled: false},
  {plugin: mcpPlugin, defaultEnabled: false},
  {plugin: schedulesPlugin, defaultEnabled: false},
  {plugin: discordPlugin, defaultEnabled: false},
];

let coreServicesRegistered = false;
const externalChannelSessions = new Map<string, string>();

function ensureCorePluginServices(): void {
  if (coreServicesRegistered) {
    return;
  }
  coreServicesRegistered = true;

  pluginHost.provide('secrets', {
    resolve: (ref: string | undefined) => secretVault().resolve(ref),
  });

  pluginHost.provide('scheduleRunner', async (task: ScheduleRunInput) => {
    const bot = await resolveBot(task.botId);
    const started = await turnEngine().start({
      ...(task.spaceId === undefined ? {} : {spaceId: task.spaceId}),
      botId: bot.id,
      agentName: bot.name,
      text: task.prompt,
    });
    await sessionStore().rename(
      started.sessionId,
      `[Schedule] ${task.label}`.slice(0, RENAME_MAX),
    );
    broadcast({type: 'session.changed', sessionId: started.sessionId});
  });

  pluginHost.channels.setHandler(async (binding, message) => {
    const store = sessionStore();
    const senderPrefix =
      message.senderName !== undefined && message.senderName.length > 0
        ? `[${binding.channelType} · ${message.senderName}] `
        : `[${binding.channelType}] `;
    const prompt = `${senderPrefix}${message.text}`;

    if (binding.targetKind === 'room') {
      await teamOrchestrator().sendRoomMessage({
        sessionId: binding.targetId,
        text: prompt,
      });
      broadcast({type: 'session.changed', sessionId: binding.targetId});
      const events = await store.read(binding.targetId);
      const waiting =
        pendingGatesIn(events).length > 0 || pendingQuestionsIn(events).length > 0;
      const lastReply = [...events]
        .reverse()
        .find((ev) => ev.type === 'assistant.message');
      return {
        handled: true,
        sessionId: binding.targetId,
        waitingForApproval: waiting,
        ...(lastReply?.type === 'assistant.message'
          ? {replyText: lastReply.text}
          : {}),
      };
    }

    const key = `${binding.id}:${message.channelId}`;
    const existingId = externalChannelSessions.get(key);
    const bot = await resolveBot(binding.targetId);
    const started = await turnEngine().start({
      ...(existingId === undefined ? {} : {sessionId: existingId}),
      ...(binding.spaceId !== undefined
        ? {spaceId: binding.spaceId}
        : bot.defaultSpaceId !== undefined
          ? {spaceId: bot.defaultSpaceId}
          : {}),
      botId: bot.id,
      agentName: bot.name,
      text: prompt,
    });
    const sessionId = started.sessionId;
    if (existingId === undefined) {
      externalChannelSessions.set(key, sessionId);
      await store.rename(
        sessionId,
        `[${binding.channelType}] ${message.senderName ?? message.channelId}`.slice(
          0,
          RENAME_MAX,
        ),
      );
    }
    broadcast({type: 'session.changed', sessionId});

    const events = await store.read(sessionId);
    const waiting =
      pendingGatesIn(events).length > 0 || pendingQuestionsIn(events).length > 0;
    const lastReply = [...events]
      .reverse()
      .find((ev) => ev.type === 'assistant.message');
    return {
      handled: true,
      sessionId,
      waitingForApproval: waiting,
      ...(lastReply?.type === 'assistant.message'
        ? {replyText: lastReply.text}
        : {}),
    };
  });
}

async function syncChannelAdapters(current: Settings): Promise<void> {
  const bindings = current.channels ?? [];
  pluginHost.channels.setBindings(bindings);
  for (const adapter of pluginHost.channels.listAdapters()) {
    const hasBindings = bindings.some((b) => b.channelType === adapter.type);
    if (hasBindings && !adapter.running) {
      try {
        await pluginHost.channels.startAdapter(adapter.type);
      } catch {
        // Adapter start errors (e.g. missing token or offline) stay isolated and never crash the app.
      }
    } else if (!hasBindings && adapter.running) {
      await pluginHost.channels.stopAdapter(adapter.type);
    }
  }
}

function teamOrchestrator(): TeamOrchestrator {
  if (team === undefined) {
    team = new TeamOrchestrator({
      store: sessionStore(),
      engine: turnEngine(),
      bots: botStore(),
      roomsRoot: join(app.getPath('userData'), 'rooms'),
      botsRoot: join(app.getPath('userData'), 'bots'),
      onSessionChanged: (sessionId) => {
        broadcast({type: 'session.changed', sessionId});
      },
    });
    pluginHost.provide('team', team);
  }
  return team;
}

function botStore(): BotStore {
  if (bots === undefined) {
    bots = new BotStore(join(app.getPath('userData'), 'bots'));
    pluginHost.provide('bots', bots);
  }
  return bots;
}

async function resolveBot(botId?: string): Promise<BotProfile> {
  const store = botStore();
  await store.ensureDefault();
  if (botId !== undefined && botId.length > 0) {
    const found = await store.get(botId);
    if (found !== undefined) {
      return found;
    }
  }
  return (await store.get(DEFAULT_BOT_ID)) ?? DEFAULT_MOSS_BOT;
}

function secretVault(): SecretVault {
  secrets ??= new SecretVault(app.getPath('userData'));
  return secrets;
}

function pluginsDir(): string {
  return join(app.getPath('userData'), 'plugins');
}

async function discoverAllPlugins(): Promise<DiscoveredPlugin[]> {
  const current = await settingsStore().load();
  const discovered: DiscoveredPlugin[] = [];
  /*
   * Deduplicate by absolute entry path, never by name: two Spaces can each carry a
   * plugin called `notes`, and collapsing them by name would make one Space's
   * approval answer for the other's code.
   */
  const seen = new Set<string>();
  const add = (list: DiscoveredPlugin[]): void => {
    for (const item of list) {
      const key = pluginPreferenceKey(item);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      discovered.push(item);
    }
  };
  add(await discoverPluginsIn(pluginsDir(), 'user'));
  for (const space of current.spaces) {
    add(await discoverPluginsIn(join(space.path, '.agents', 'plugins'), 'space'));
  }
  return discovered;
}

async function reconcilePlugins(forceReload = false): Promise<{
  plugins: PluginSummary[];
  pluginsDir: string;
}> {
  // Ensure core services (`bots`, `team`, `secrets`, `scheduleRunner`) exist before mounting built-in plugins.
  botStore();
  teamOrchestrator();
  ensureCorePluginServices();

  const current = await settingsStore().load();
  const prefs = current.plugins ?? {};
  const discovered = await discoverAllPlugins();
  const builtinNames = new Set(BUILTIN_PLUGINS.map((b) => b.plugin.name));

  const desiredBuiltins = new Map<string, BuiltinPluginSpec>();
  for (const spec of BUILTIN_PLUGINS) {
    const pref = prefs[spec.plugin.name];
    const enabled = pref?.enabled ?? spec.defaultEnabled;
    if (enabled) {
      desiredBuiltins.set(spec.plugin.name, spec);
    }
  }

  /*
   * Two discovered plugins sharing a name cannot both own the host's single slot for
   * that name. They still have separate preferences and separate rows; the first
   * runnable one (user plugins before space plugins, then sorted discovery order)
   * occupies the slot, and the other reports itself disabled.
   */
  const desiredDiscovered = new Map<
    string,
    {item: DiscoveredPlugin; key: string}
  >();
  for (const item of discovered) {
    if (builtinNames.has(item.name) || item.manifestError !== undefined) {
      continue;
    }
    const key = pluginPreferenceKey(item);
    const pref = prefs[key];
    const enabled = pref?.enabled === true;
    if (!enabled || pluginApprovalState(item, pref) !== 'approved') {
      continue;
    }
    if (!desiredDiscovered.has(item.name)) {
      desiredDiscovered.set(item.name, {item, key});
    }
  }

  const mounted = new Map(pluginHost.statuses().map((s) => [s.name, s]));
  for (const name of mounted.keys()) {
    const desiredKey = desiredBuiltins.has(name)
      ? `builtin:${name}`
      : desiredDiscovered.get(name)?.key;
    if (
      desiredKey === undefined ||
      activePluginSources.get(name) !== desiredKey
    ) {
      await pluginHost.unload(name);
      activePluginSources.delete(name);
    }
  }

  for (const [name, spec] of desiredBuiltins) {
    const pref = prefs[name];
    const sourceKey = `builtin:${name}`;
    if (
      forceReload ||
      !mounted.has(name) ||
      activePluginSources.get(name) !== sourceKey
    ) {
      await pluginHost.mount(spec.plugin, pref?.config ?? {});
      activePluginSources.set(name, sourceKey);
    }
  }

  for (const [name, {item, key}] of desiredDiscovered) {
    const pref = prefs[key];
    if (
      forceReload ||
      !mounted.has(name) ||
      activePluginSources.get(name) !== key
    ) {
      try {
        const mod = await loadPluginModule(item);
        await pluginHost.mount(mod, pref?.config ?? {});
        activePluginSources.set(name, key);
      } catch {
        // Error captured below when reporting status if mount failed; keep other plugins alive.
        activePluginSources.delete(name);
      }
    }
  }

  await syncChannelAdapters(current);

  const statuses = new Map(pluginHost.statuses().map((s) => [s.name, s]));
  const summaries: PluginSummary[] = [
    ...BUILTIN_PLUGINS.map((spec): PluginSummary => {
      const pref = prefs[spec.plugin.name];
      const enabled = pref?.enabled ?? spec.defaultEnabled;
      const live = statuses.get(spec.plugin.name);
      return {
        name: spec.plugin.name,
        key: spec.plugin.name,
        ...(spec.plugin.version === undefined
          ? {}
          : {version: spec.plugin.version}),
        ...(spec.plugin.description === undefined
          ? {}
          : {description: spec.plugin.description}),
        origin: 'builtin',
        enabled,
        approved: true,
        modified: false,
        requiresApproval: false,
        state: live?.state ?? 'disabled',
        tools: live?.tools ?? [],
        ...(live?.error === undefined ? {} : {error: live.error}),
      };
    }),
    ...discovered
      .filter((item) => !builtinNames.has(item.name))
      .map((item): PluginSummary => {
        const key = pluginPreferenceKey(item);
        const pref = prefs[key];
        const enabled = pref?.enabled === true;
        const approval = pluginApprovalState(item, pref);
        const approved = approval === 'approved';
        const live = statuses.get(item.name);
        const active = activePluginSources.get(item.name) === key;
        const error =
          item.manifestError ?? (active ? live?.error : undefined);
        return {
          name: item.name,
          key,
          ...(item.entryPath === undefined ? {} : {path: item.entryPath}),
          ...(item.version === undefined ? {} : {version: item.version}),
          ...(item.description === undefined
            ? {}
            : {description: item.description}),
          origin: item.origin,
          enabled,
          approved,
          modified: approval === 'modified',
          requiresApproval: item.requiresApproval,
          state: active ? (live?.state ?? 'disabled') : 'disabled',
          tools: active ? (live?.tools ?? []) : [],
          ...(error === undefined ? {} : {error}),
        };
      }),
  ];

  return {plugins: summaries, pluginsDir: pluginsDir()};
}

function checkpointStore(): CheckpointStore {
  checkpoints ??= new CheckpointStore(
    join(app.getPath('userData'), 'checkpoints'),
  );
  return checkpoints;
}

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
          config: async (botId) => {
            const current = await settingsStore().load();
            const bot = await resolveBot(botId);
            const ep = endpointIn(current, bot.endpointId);
            const apiKey = await secretVault().resolve(ep.authRef);
            const facts = await serverFacts(ep.url, apiKey);
            const sampling = samplingFor(
              ep.model ?? facts?.model,
              bot.samplingMode ?? ep.samplingMode ?? current.samplingMode,
              pluginHost.registeredProfiles(),
            );
            return {
              url: ep.url,
              ...(ep.model === undefined ? {} : {model: ep.model}),
              ...(apiKey === undefined ? {} : {apiKey}),
              ...(ep.maxConcurrent === undefined
                ? {}
                : {maxConcurrent: ep.maxConcurrent}),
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
           * The folder follows the conversation, not the window: two conversations
           * can name two spaces, and a turn that reached for whichever folder was
           * selected would edit the wrong project the moment somebody clicked away
           * from the transcript they were reading. A space that was forgotten, or a
           * conversation older than spaces, falls back to the selected one — and a
           * folder that is no longer mounted is a turn with no file tools rather
           * than a refusal to run.
           */
          workspaceRoot: async (spaceId) => {
            const root = workspaceIn(await settingsStore().load(), spaceId);
            if (root === undefined) {
              return undefined;
            }
            /*
             * A folder that has gone — unmounted, moved, renamed — is no folder. The
             * turn keeps its words and loses its tools, which is the same answer the
             * rail and the file pane give; a path that is offered and then fails on
             * every call is a turn that spends its budget discovering the same thing.
             */
            try {
              return (await stat(root)).isDirectory() ? root : undefined;
            } catch {
              return undefined;
            }
          },
          memory: () => memoryStore(),
          botMemory: (botId) =>
            botId === undefined ? undefined : botStore().memoryStoreFor(botId),
          permissionPreset: async (botId) =>
            (await resolveBot(botId)).permissionPreset,
          enabledPlugins: async (botId) =>
            (await resolveBot(botId)).enabledPlugins,
          checkpoints: checkpointStore(),
          scheduler,
          pluginHost,
          /*
           * The instruction, built from the tools this turn actually offers. It is
           * composed here rather than in the driver so the prompt and the request
           * come from the same list: a prompt naming a tool the request does not
           * carry is how a model comes to narrate an edit it cannot make.
           */
          system: async ({tools, workspaceRoot, botId, history, mode, extensions}) => {
            const summary = summaryOf(history);
            const bot = await resolveBot(botId);
            const botMemText = await botStore()
              .memoryStoreFor(bot.id)
              .read();
            const created = history.find((e) => e.type === 'session.created');
            const roomMemText =
              created?.kind === 'room'
                ? await teamOrchestrator()
                    .roomMemoryFor(created.sessionId)
                    .read()
                : '';
            /*
             * The space's own notes and skills are read here, per request, so a file
             * somebody just edited reaches the next step of the turn they are watching.
             * Read, never written: the app puts nothing into a folder it was merely
             * pointed at.
             */
            const space =
              workspaceRoot === undefined
                ? undefined
                : await readSpaceNotes(workspaceRoot);
            return composeInstruction({
              agentName: bot.name,
              ...(bot.role.length === 0 ? {} : {botRole: bot.role}),
              ...(bot.instructions.length === 0
                ? {}
                : {botInstructions: bot.instructions}),
              ...(botMemText.length === 0 ? {} : {botMemory: botMemText}),
              ...(roomMemText.length === 0 ? {} : {roomMemory: roomMemText}),
              tools,
              ...(workspaceRoot === undefined ? {} : {workspaceRoot}),
              ...(space === undefined ? {} : {space}),
              ...(summary === undefined ? {} : {summary}),
              ...(mode === undefined ? {} : {mode}),
              ...(extensions === undefined ? {} : {extensions}),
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
      /*
       * A turn's opening line is a fact the rail needs. Everything else about a turn is
       * filtered to the conversation on screen, so without this a row for another
       * conversation never learns that it is working — and the end is already covered by
       * the broadcast after `turn.start` and `turn.approve` resolve.
       */
      if (update.event.type === 'turn.started') {
        broadcast({type: 'session.changed', sessionId});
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
 * The folders, and which one a new conversation lands in.
 *
 * Every space is checked on the way out rather than trusted from the document: a
 * folder that was moved, unmounted or replaced by a file is a row that says so,
 * because a list that quietly dropped a project would be a list nobody could
 * reason about.
 */
async function spacesInfo(): Promise<SpacesInfo> {
  const current = await settingsStore().load();
  const spaces: SpaceSummary[] = [];
  for (const space of current.spaces) {
    const base = {id: space.id, name: space.name, path: space.path};
    try {
      const info = await stat(space.path);
      spaces.push(
        info.isDirectory()
          ? {...base, exists: true}
          : {
              ...base,
              exists: false,
              problem: 'That path is a file now, not a folder.',
            },
      );
    } catch (error) {
      spaces.push({
        ...base,
        exists: false,
        problem: `Could not find that folder: ${String((error as Error).message)}`,
      });
    }
  }
  const wanted = current.activeSpaceId ?? current.spaces[0]?.id;
  const activeId = spaces.some((space) => space.id === wanted)
    ? wanted
    : spaces[0]?.id;
  return {spaces, ...(activeId === undefined ? {} : {activeId})};
}

/**
 * The most entries one call will send.
 *
 * A folder with ten thousand files in it is a real folder, and a listing that
 * tried to send them all would be a stall on a pane meant to answer at once. The
 * count that was left out travels with the answer, so a cut listing says it was
 * cut rather than looking like the whole of a small folder.
 */
const TREE_CAP = 500;

/** How long a name a conversation may be given. See `sessions.rename`. */
const RENAME_MAX = 80;

/** How long a name a folder may be given: a rail row, one line, 244 pixels. */
const SPACE_NAME_MAX = 60;

/**
 * One folder inside a space.
 *
 * The path is resolved inside the space by the same function every file tool uses,
 * so the pane cannot become a way to browse the rest of the machine — and a symlink
 * that leaves the folder is drawn as a link the pane will not open, because that is
 * exactly the path a tool would refuse.
 */
async function spaceTree(
  spaceId: string,
  relativePath: string | undefined,
): Promise<SpaceTree> {
  const current = await settingsStore().load();
  const space = current.spaces.find((entry) => entry.id === spaceId);
  if (space === undefined) {
    throw new Error('That folder is not one of this install’s spaces.');
  }

  let directory: string;
  try {
    directory = await resolveInsideWorkspace(space.path, relativePath ?? '.');
  } catch (error) {
    return {
      path: relativePath ?? space.path,
      entries: [],
      problem: String((error as Error).message),
    };
  }

  try {
    const dirents = await readdir(directory, {withFileTypes: true});
    const sorted = dirents.slice().sort((left, right) => {
      const leftDir = left.isDirectory();
      const rightDir = right.isDirectory();
      return leftDir === rightDir
        ? left.name.localeCompare(right.name)
        : leftDir
          ? -1
          : 1;
    });
    const shown = sorted.slice(0, TREE_CAP);
    const entries: SpaceTree['entries'] = [];
    for (const entry of shown) {
      const link = entry.isSymbolicLink();
      let dir = entry.isDirectory();
      if (link) {
        /*
         * A link is followed once, here, to find out whether the pane may open it.
         * The same call the tools make refuses when the target is outside the
         * space, so a link pointing at the rest of the machine reads as a file.
         */
        const resolved = await resolveInsideWorkspace(
          space.path,
          join(directory, entry.name),
        ).catch(() => undefined);
        dir =
          resolved === undefined
            ? false
            : (await stat(resolved).then(
                (info) => info.isDirectory(),
                () => false,
              ));
      }
      entries.push({name: entry.name, dir, link});
    }
    return {
      path: directory,
      entries,
      ...(sorted.length > shown.length
        ? {more: sorted.length - shown.length}
        : {}),
    };
  } catch (error) {
    return {
      path: directory,
      entries: [],
      problem: `Could not read that folder: ${String((error as Error).message)}`,
    };
  }
}

async function modelStatus(endpointId?: string): Promise<ModelStatus> {
  const current = await settingsStore().load();
  const ep = endpointIn(current, endpointId);
  const apiKey = await secretVault().resolve(ep.authRef);
  const status = await probeModel(ep.url, {
    fallbackTokens: DEFAULT_CONTEXT_TOKENS,
    ...(apiKey === undefined ? {} : {apiKey}),
  });
  remember(status, ep.url);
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
async function serverFacts(
  url: string,
  apiKey?: string,
): Promise<ModelStatus | undefined> {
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
      ...(apiKey === undefined ? {} : {apiKey}),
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

function spaceId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('That call needs a space id.');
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

      case 'app.openExternal':
        return openPublicUrl(input.url);

      case 'sessions.list': {
        /*
         * The one field the file cannot answer. Everything else on a summary comes out of
         * the conversation's own log; whether a turn is running comes out of the engine,
         * and merging it here is what lets the rail mark a conversation you are not
         * looking at.
         */
        const turn = turnEngine();
        return (await sessionStore().list()).map((row) => ({
          ...row,
          running: turn.isRunning(row.id),
        }));
      }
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
        /*
         * A new conversation records the space it was started in. An existing one
         * keeps the space its log already names, so this is only ever read on the
         * turn that creates the file.
         */
        const current = await settingsStore().load();
        const existingEvents =
          sessionId === undefined
            ? []
            : await sessionStore().read(sessionId).catch(() => []);
        const createdMeta = existingEvents.find(
          (e) => e.type === 'session.created',
        );
        const mode = input.mode === 'plan' ? 'plan' : 'normal';
        if (sessionId !== undefined && createdMeta?.kind === 'room') {
          await teamOrchestrator().sendRoomMessage({
            sessionId,
            text: message,
            mode,
          });
          broadcast({type: 'session.changed', sessionId});
          return {sessionId};
        }
        const wantedBotId =
          typeof input.botId === 'string' && input.botId.length > 0
            ? input.botId
            : botOf(existingEvents);
        const bot = await resolveBot(wantedBotId);
        const spaceId =
          typeof input.spaceId === 'string' && input.spaceId.length > 0
            ? input.spaceId
            : (bot.defaultSpaceId ??
              current.activeSpaceId ??
              current.spaces[0]?.id);
        /*
         * A new conversation's id is chosen here rather than inside the engine, and the
         * window is told before the turn writes anything.
         *
         * `turn.start` answers when the turn is over, so a window that waited for the
         * answer learned the id at the worst possible moment: the first exchange of
         * every new conversation was drawn all at once, after it finished, because each
         * event of that turn had arrived for a conversation the window had not opened
         * and was filtered out. The id travels down the same event channel as those
         * events and one step ahead of them, which is what lets the window adopt the
         * conversation synchronously and draw the turn as it happens.
         */
        const openedId = sessionId ?? randomUUID();
        if (sessionId === undefined) {
          broadcast({type: 'session.opened', sessionId: openedId});
        }
        const started = await turn.start({
          sessionId: openedId,
          ...(spaceId === undefined ? {} : {spaceId}),
          botId: bot.id,
          agentName: bot.name,
          mode,
          text: message,
        });
        broadcast({type: 'session.changed', sessionId: started.sessionId});
        return started;
      }

      case 'turn.answerQuestion': {
        const sessionId = id(input.sessionId);
        await turn.answerQuestion({
          sessionId,
          callId: id(input.callId),
          answer: typeof input.answer === 'string' ? input.answer : '',
        });
        broadcast({type: 'session.changed', sessionId});
        return undefined;
      }

      case 'turn.steer':
        return turn.steer(id(input.sessionId), text(input.text));

      case 'turn.dismissInterrupted': {
        const sessionId = id(input.sessionId);
        const transcript = await turn.dismissInterrupted(sessionId);
        broadcast({type: 'session.changed', sessionId});
        return transcript;
      }

      case 'checkpoints.undo': {
        const sessionId = id(input.sessionId);
        const checkpointId =
          typeof input.checkpointId === 'string' && input.checkpointId.length > 0
            ? input.checkpointId
            : '';
        if (checkpointId.length === 0) {
          throw new Error('Undo needs a checkpoint id.');
        }
        const events = await sessionStore().read(sessionId);
        const spaceId = spaceOf(events);
        const root = workspaceIn(await settingsStore().load(), spaceId);
        if (root === undefined) {
          return {
            ok: false,
            message: 'This conversation’s Space is no longer available.',
          };
        }
        const result = await checkpointStore().restore({
          sessionId,
          checkpointId,
          workspaceRoot: root,
          force: input.force === true,
        });
        if (result.ok) {
          const revertedEvent = {
            id: randomUUID(),
            sessionId,
            at: new Date().toISOString(),
            type: 'checkpoint.reverted' as const,
            checkpointId,
            paths: result.restored ?? [],
          };
          await sessionStore().append(sessionId, [revertedEvent]);
          broadcast({type: 'turn.event', sessionId, event: revertedEvent});
          broadcast({type: 'session.changed', sessionId});
        }
        return result;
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

      case 'sessions.rename': {
        const sessionId = id(input.sessionId);
        const title =
          typeof input.title === 'string' ? input.title.trim() : '';
        if (title.length === 0) {
          throw new Error('A conversation needs a name.');
        }
        /*
         * Eighty characters, because the rail is 244 pixels wide and a title is read as
         * one line. The row ellipsises anything longer, so this is the point past which a
         * name stops being a name and becomes a paragraph nobody can see the end of.
         */
        await sessionStore().rename(sessionId, title.slice(0, RENAME_MAX));
        broadcast({type: 'session.changed', sessionId});
        return sessionStore().list();
      }

      case 'sessions.archive': {
        const sessionId = id(input.sessionId);
        await sessionStore().archive(sessionId, input.archived === true);
        broadcast({type: 'session.changed', sessionId});
        return sessionStore().list();
      }

      case 'sessions.remove': {
        const sessionId = id(input.sessionId);
        const turn = turnEngine();
        /*
         * A running turn is writing the file being deleted. Refusing here is the
         * difference between "the conversation is gone" and a turn that throws halfway
         * through an answer and reports the harness as broken.
         */
        if (turn.isRunning(sessionId)) {
          throw new Error(
            'A turn is running in this conversation. Stop it, then delete the ' +
              'conversation.',
          );
        }
        const listed = await sessionStore().list();
        const entry = listed.find((row) => row.id === sessionId);
        if (entry === undefined) {
          return listed;
        }
        const answer = await dialog.showMessageBox({
          type: 'warning',
          buttons: ['Delete the conversation', 'Keep it'],
          defaultId: 1,
          cancelId: 1,
          message: `Delete "${entry.title}"?`,
          detail:
            `${sessionStore().filePath(sessionId)}\n\n` +
            'The conversation and everything said in it are removed for good. There ' +
            'is no bin to get it back from — "Archive" hides it instead and keeps the ' +
            'file.',
        });
        if (answer.response !== 0) {
          return listed;
        }
        await sessionStore().remove(sessionId);
        broadcast({type: 'session.changed', sessionId});
        return sessionStore().list();
      }

      case 'sessions.search': {
        const q = typeof input.query === 'string' ? input.query : '';
        const limit =
          typeof input.limit === 'number' && Number.isFinite(input.limit)
            ? input.limit
            : 20;
        return sessionStore().search(q, limit);
      }

      case 'spaces.list':
        return spacesInfo();

      case 'spaces.tree':
        return spaceTree(
          spaceId(input.spaceId),
          typeof input.path === 'string' ? input.path : undefined,
        );

      case 'spaces.readPreview': {
        const wantedSpace = spaceId(input.spaceId);
        const relPath =
          typeof input.path === 'string' ? input.path.trim() : '';
        if (relPath.length === 0) {
          throw new Error('A file path is required.');
        }
        const current = await settingsStore().load();
        const space = current.spaces.find((entry) => entry.id === wantedSpace);
        if (space === undefined) {
          return {
            path: relPath,
            text: '',
            bytes: 0,
            truncated: false,
            problem: 'That folder is not one of this install’s spaces.',
          };
        }
        try {
          const absolute = await resolveInsideWorkspace(space.path, relPath);
          const handle = await open(absolute, 'r');
          try {
            const info = await handle.stat();
            if (!info.isFile()) {
              return {
                path: relPath,
                text: '',
                bytes: 0,
                truncated: false,
                problem: 'Not a regular file.',
              };
            }
            const MAX_PREVIEW_BYTES = 16_384;
            const toRead = Math.min(info.size, MAX_PREVIEW_BYTES);
            const buf = Buffer.alloc(toRead);
            await handle.read(buf, 0, toRead, 0);
            if (buf.subarray(0, Math.min(toRead, 4096)).includes(0)) {
              return {
                path: relPath,
                text: '',
                bytes: info.size,
                truncated: false,
                binary: true,
              };
            }
            return {
              path: relPath,
              text: buf.toString('utf8'),
              bytes: info.size,
              truncated: info.size > MAX_PREVIEW_BYTES,
            };
          } finally {
            await handle.close();
          }
        } catch (err) {
          return {
            path: relPath,
            text: '',
            bytes: 0,
            truncated: false,
            problem: err instanceof Error ? err.message : String(err),
          };
        }
      }

      case 'spaces.select': {
        await settingsStore().save({activeSpaceId: spaceId(input.spaceId)});
        return spacesInfo();
      }

      case 'spaces.rename': {
        const wanted = spaceId(input.spaceId);
        const name =
          typeof input.name === 'string' ? input.name.trim() : '';
        if (name.length === 0) {
          throw new Error('A folder needs a name.');
        }
        await settingsStore().renameSpace(wanted, name.slice(0, SPACE_NAME_MAX));
        return spacesInfo();
      }

      case 'spaces.move': {
        await settingsStore().moveSpace(
          spaceId(input.spaceId),
          typeof input.toIndex === 'number' ? input.toIndex : 0,
        );
        return spacesInfo();
      }

      case 'spaces.reveal': {
        /*
         * The path comes out of the document, never from the window: the window has no
         * filesystem, and "show me this path" is the one call where a path from the
         * renderer would be worth abusing.
         */
        const current = await settingsStore().load();
        const space = current.spaces.find(
          (entry) => entry.id === spaceId(input.spaceId),
        );
        if (space === undefined) {
          throw new Error('That folder is not one of this install’s spaces.');
        }
        shell.showItemInFolder(space.path);
        return undefined;
      }

      case 'spaces.remove': {
        const wanted = spaceId(input.spaceId);
        const current = await settingsStore().load();
        const space = current.spaces.find((entry) => entry.id === wanted);
        if (space === undefined) {
          return spacesInfo();
        }
        /*
         * Forgetting a folder asks first, and asks in numbers.
         *
         * It is the one action in the rail whose consequence cannot be seen: the
         * conversations stay where they are and lose their file tools, and the folder
         * can be added back only if it is still at that path — the id is derived from
         * it. The sentence names the path, the count and the fact that nothing is
         * deleted, because "Forget alpha" says none of the three.
         */
        const filed = (await sessionStore().list()).filter(
          (summary) => summary.spaceId === wanted,
        );
        const answer = await dialog.showMessageBox({
          type: 'warning',
          buttons: ['Forget the folder', 'Keep it'],
          defaultId: 1,
          cancelId: 1,
          message: `Forget ${space.name}?`,
          detail:
            `${space.path}\n\n` +
            (filed.length === 0
              ? 'No conversation is filed under it.'
              : `${String(filed.length)} conversation${filed.length === 1 ? '' : 's'} stay where they are under "No folder" and lose their file tools until this path is added again.`) +
            '\n\nNothing on disk is removed.',
        });
        if (answer.response !== 0) {
          return spacesInfo();
        }
        await settingsStore().removeSpace(wanted);
        return spacesInfo();
      }

      case 'settings.get':
        return refreshSettings();

      case 'settings.save': {
        const saved = await settingsStore().save({
          ...(typeof input.modelUrl === 'string'
            ? {modelUrl: input.modelUrl}
            : {}),
          ...(typeof input.samplingMode === 'string'
            ? {samplingMode: input.samplingMode}
            : {}),
          ...(typeof input.budgets === 'object' && input.budgets !== null
            ? {budgets: input.budgets as BudgetSettings}
            : {}),
          ...(themeFrom(input.theme) === undefined
            ? {}
            : {theme: themeFrom(input.theme)}),
          ...(panesFrom(input.panes) === undefined
            ? {}
            : {panes: panesFrom(input.panes)}),
        });
        settingsCache = saved;
        /* The window answers a theme change by itself — `prefers-color-scheme` moves — so
           there is nothing to broadcast and nothing for the window to apply. */
        applyTheme(saved);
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

      case 'plugins.list':
        return reconcilePlugins(false);

      case 'plugins.setEnabled': {
        const name =
          typeof input.name === 'string' ? input.name.trim() : '';
        const requestedKey =
          typeof input.key === 'string' ? input.key.trim() : '';
        if (name.length === 0 && requestedKey.length === 0) {
          throw new Error('Plugin name is required.');
        }
        const current = await settingsStore().load();
        const isBuiltin = BUILTIN_PLUGINS.some(
          (spec) => spec.plugin.name === name || spec.plugin.name === requestedKey,
        );
        let preferenceKey = requestedKey.length > 0 ? requestedKey : name;
        let discovered: DiscoveredPlugin | undefined;
        if (!isBuiltin) {
          const all = await discoverAllPlugins();
          discovered =
            requestedKey.length > 0
              ? all.find((item) => pluginPreferenceKey(item) === requestedKey)
              : all.find((item) => item.name === name);
          if (discovered !== undefined) {
            preferenceKey = pluginPreferenceKey(discovered);
          }
        }
        const prev =
          current.plugins?.[preferenceKey] ??
          (preferenceKey === name ? current.plugins?.[name] : undefined);
        const enabled = input.enabled === true;
        const approving = input.approve === true;
        const approved = approving ? true : prev?.approved;
        /*
         * Record the hash only when approval is actually granted. Saving the current
         * hash while toggling an already-approved but since-edited plugin off would
         * silently bless the edited file for the next enable.
         */
        const fingerprint =
          approving && discovered?.requiresApproval === true
            ? discovered.entryHash
            : prev?.fingerprint;
        const nextConfig =
          typeof input.config === 'object' &&
          input.config !== null &&
          !Array.isArray(input.config)
            ? (input.config as Record<string, unknown>)
            : prev?.config;
        const saved = await settingsStore().save({
          plugins: {
            [preferenceKey]: {
              enabled,
              ...(approved === undefined ? {} : {approved}),
              ...(fingerprint === undefined ? {} : {fingerprint}),
              ...(nextConfig === undefined ? {} : {config: nextConfig}),
            },
          },
        });
        settingsCache = saved;
        return reconcilePlugins(input.config !== undefined);
      }

      case 'plugins.reload':
        return reconcilePlugins(true);

      case 'channels.list': {
        const current = await settingsStore().load();
        await syncChannelAdapters(current);
        const token = await secretVault().resolve('keychain:discord');
        return {
          bindings: current.channels ?? [],
          adapters: pluginHost.channels.listAdapters(),
          discordTokenSaved: token !== undefined && token.length > 0,
        };
      }

      case 'channels.save': {
        const rawBindings = Array.isArray(input.bindings)
          ? (input.bindings as ChannelBinding[])
          : [];
        const rawToken =
          typeof input.discordToken === 'string' ? input.discordToken.trim() : '';
        let pluginPatch: Settings['plugins'] | undefined;
        if (rawToken.length > 0) {
          await secretVault().set('discord', rawToken);
          const current = await settingsStore().load();
          const prev = current.plugins?.[DISCORD_PLUGIN_NAME];
          pluginPatch = {
            [DISCORD_PLUGIN_NAME]: {
              enabled: prev?.enabled ?? true,
              ...(prev?.approved === undefined ? {} : {approved: prev.approved}),
              config: {
                ...(prev?.config ?? {}),
                authRef: 'keychain:discord',
              },
            },
          };
        }
        const saved = await settingsStore().save({
          channels: rawBindings,
          ...(pluginPatch === undefined ? {} : {plugins: pluginPatch}),
        });
        settingsCache = saved;
        await reconcilePlugins(rawToken.length > 0);
        const token = await secretVault().resolve('keychain:discord');
        return {
          bindings: saved.channels ?? [],
          adapters: pluginHost.channels.listAdapters(),
          discordTokenSaved: token !== undefined && token.length > 0,
        };
      }

      case 'endpoints.upsert': {
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        const url = typeof input.url === 'string' ? input.url.trim() : '';
        const rawId =
          typeof input.id === 'string' && input.id.trim().length > 0
            ? input.id.trim()
            : undefined;
        let authRef =
          typeof input.authRef === 'string' && input.authRef.trim().length > 0
            ? input.authRef.trim()
            : undefined;
        const rawKey =
          typeof input.apiKey === 'string' && input.apiKey.trim().length > 0
            ? input.apiKey.trim()
            : undefined;
        const firstPass = await settingsStore().upsertEndpoint({
          ...(rawId === undefined ? {} : {id: rawId}),
          name,
          url,
          ...(typeof input.model === 'string' ? {model: input.model} : {}),
          ...(authRef === undefined ? {} : {authRef}),
          ...(typeof input.maxConcurrent === 'number'
            ? {maxConcurrent: input.maxConcurrent}
            : {}),
          ...(typeof input.samplingMode === 'string'
            ? {samplingMode: input.samplingMode}
            : {}),
        });
        if (rawKey !== undefined) {
          const ep = firstPass.endpoints?.find(
            (e) => (rawId !== undefined ? e.id === rawId : e.name === name),
          );
          if (ep !== undefined) {
            authRef = await secretVault().set(`endpoint:${ep.id}`, rawKey);
            settingsCache = await settingsStore().upsertEndpoint({
              ...ep,
              authRef,
            });
            return settingsCache;
          }
        }
        settingsCache = firstPass;
        return firstPass;
      }

      case 'endpoints.remove': {
        const epId =
          typeof input.id === 'string' ? input.id.trim() : '';
        await secretVault().delete(`endpoint:${epId}`).catch(() => undefined);
        settingsCache = await settingsStore().removeEndpoint(epId);
        return settingsCache;
      }

      case 'endpoints.setDefault': {
        const epId =
          typeof input.id === 'string' ? input.id.trim() : '';
        settingsCache = await settingsStore().setDefaultEndpoint(epId);
        return {settings: settingsCache, status: await modelStatus(epId)};
      }

      case 'endpoints.test': {
        const epId =
          typeof input.id === 'string' ? input.id.trim() : undefined;
        return modelStatus(epId);
      }

      case 'bots.list':
        return {bots: await botStore().list(), templates: BOT_TEMPLATES};

      case 'bots.create':
        return botStore().create(input as unknown as CreateBotInput);

      case 'bots.update': {
        const botId =
          typeof input.botId === 'string' ? input.botId.trim() : '';
        return botStore().update(
          botId,
          (input.patch ?? {}) as UpdateBotPatch,
        );
      }

      case 'bots.remove': {
        const botId =
          typeof input.botId === 'string' ? input.botId.trim() : '';
        const target = await botStore().get(botId);
        if (target === undefined) {
          return botStore().list();
        }
        const confirm = await dialog.showMessageBox({
          type: 'warning',
          buttons: [`Delete ${target.name}`, 'Keep it'],
          defaultId: 1,
          cancelId: 1,
          message: `Delete bot "${target.name}"?`,
          detail:
            'Its profile and private memory file will be removed. Past conversations stay readable in the rail.',
        });
        if (confirm.response === 0) {
          await botStore().remove(botId);
        }
        return botStore().list();
      }

      case 'bots.memoryGet': {
        const botId =
          typeof input.botId === 'string' ? input.botId.trim() : DEFAULT_BOT_ID;
        const mem = botStore().memoryStoreFor(botId);
        return {text: await mem.read(), path: mem.filePath()};
      }

      case 'bots.memorySet': {
        const botId =
          typeof input.botId === 'string' ? input.botId.trim() : DEFAULT_BOT_ID;
        const mem = botStore().memoryStoreFor(botId);
        await mem.save(typeof input.text === 'string' ? input.text : '');
        return {text: await mem.read()};
      }

      case 'rooms.create': {
        const created = await teamOrchestrator().createRoom(
          input as unknown as CreateRoomInput,
        );
        broadcast({type: 'session.changed', sessionId: created.sessionId});
        return created;
      }

      case 'rooms.memoryGet': {
        const sessionId = id(input.sessionId);
        const mem = teamOrchestrator().roomMemoryFor(sessionId);
        return {text: await mem.read(), path: mem.filePath()};
      }

      case 'rooms.memorySet': {
        const sessionId = id(input.sessionId);
        const mem = teamOrchestrator().roomMemoryFor(sessionId);
        await mem.save(typeof input.text === 'string' ? input.text : '');
        return {text: await mem.read()};
      }

      case 'spaces.add': {
        /*
         * The picker is the main process's, not the window's: the window has no
         * filesystem, and a path is only trusted once it has been read by the
         * process that will confine every tool to it.
         */
        const picked = await dialog.showOpenDialog({
          title: 'Add a folder Moss may work in',
          properties: ['openDirectory', 'createDirectory'],
        });
        const chosen = picked.filePaths[0];
        if (picked.canceled || chosen === undefined) {
          return spacesInfo();
        }
        await settingsStore().addSpace(chosen);
        return spacesInfo();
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

/**
 * Light, dark, or whatever the desktop is set to.
 *
 * Electron's own `themeSource` is the switch `prefers-color-scheme` answers to, so the
 * palettes the stylesheet already keeps — one block on `:root`, one in the light media
 * query — follow this without a class on the document and without a second copy of every
 * colour. It also takes the native side with it: menus, dialogs and scrollbars.
 */
function applyTheme(current: Settings): void {
  nativeTheme.themeSource = current.theme ?? 'system';
}

/**
 * Hands a public address to the desktop's browser, and nothing else to anything.
 *
 * One function for the three ways a link is activated — a click, a middle-click, a key
 * held down — because a second copy of the scheme rule is the copy that drifts. `http` and
 * `https` only: a scheme is a program the operating system may run, and an answer is
 * other people's text. Returns the reason on refusal so the window can say it rather than
 * appear to have worked.
 */
async function openPublicUrl(raw: unknown): Promise<{ok: boolean; message?: string}> {
  const address = typeof raw === 'string' ? raw.trim() : '';
  if (address.length === 0) {
    return {ok: false, message: 'That link has no address.'};
  }
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    return {ok: false, message: `That is not an address: ${address.slice(0, 120)}`};
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      message: `Only http and https links open from an answer, not ${parsed.protocol}`,
    };
  }
  try {
    await shell.openExternal(parsed.toString());
    return {ok: true};
  } catch (error) {
    return {ok: false, message: String((error as Error).message)};
  }
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 940,
    minHeight: 560,
    // Painted before the window is shown, so the first frame is not a white flash
    // on a machine whose theme is dark. The other way round for one whose theme is
    // light: this was hard-coded to the dark background, so the window flashed dark
    // and then drew itself white.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#101510' : '#F6FBF3',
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

  /*
   * The window is the app, and it never navigates away from it.
   *
   * A link in an answer is the one thing in the renderer that would try: the window's own
   * click handler asks for the browser, and these two catch the activations that do not go
   * through it — a middle-click, or a key held down — so the worst case is a page opened
   * beside the conversation rather than a window that has become somebody's website with
   * no way back. Electron puts a new window up by default, which here would be a second
   * window with the same preload and none of the app.
   */
  window.webContents.setWindowOpenHandler(({url}) => {
    void openPublicUrl(url);
    return {action: 'deny'};
  });
  window.webContents.on('will-navigate', (event, url) => {
    /*
     * The app reloading itself is not a navigation away: Vite asks for that in a source
     * run, and refusing it would break the one reload that is wanted. Anything else is an
     * address, and an address goes to the browser.
     */
    if (url === window?.webContents.getURL()) {
      return;
    }
    event.preventDefault();
    void openPublicUrl(url);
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

/*
 * The application menu.
 *
 * Without one, Electron installs its own: a View submenu with Reload on `Ctrl`/`Cmd`+`R`
 * and Developer Tools on `Ctrl`/`Cmd`+`Shift`+`I`, neither of which this app wants. A
 * reload mid-turn drops the draft in the composer and loses the stream, and the shortcut
 * for it sits one keystroke away from the one a person actually reaches for. It also
 * carries the Edit roles, which are what make copy and paste work at all inside a
 * Chromium window on macOS.
 *
 * So: the clipboard it needs, no reload, and the app's own two shortcuts where a person
 * can find them. Both are sent to the renderer over the event channel it already has,
 * because there is exactly one of those and this is not a reason for a second.
 */
function installMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin'
      ? [{role: 'appMenu'} as MenuItemConstructorOptions]
      : []),
    {
      label: 'Conversations',
      submenu: [
        {
          label: 'New conversation',
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            broadcast({type: 'app.command', command: 'new-conversation'});
          },
        },
        {
          label: 'Command palette',
          accelerator: 'CmdOrCtrl+K',
          click: () => {
            broadcast({type: 'app.command', command: 'command-palette'});
          },
        },
        {
          label: 'Filter conversations',
          accelerator: 'CmdOrCtrl+F',
          click: () => {
            broadcast({type: 'app.command', command: 'find-conversation'});
          },
        },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        {role: 'undo'},
        {role: 'redo'},
        {type: 'separator'},
        {role: 'cut'},
        {role: 'copy'},
        {role: 'paste'},
        {role: 'selectAll'},
      ],
    },
    {
      label: 'View',
      submenu: [
        {role: 'resetZoom'},
        {role: 'zoomIn'},
        {role: 'zoomOut'},
        /* Present where it is useful and absent where it is a way to break the build
           under somebody's hands. */
        ...(app.isPackaged
          ? []
          : [{role: 'toggleDevTools'} as MenuItemConstructorOptions]),
      ],
    },
    {role: 'windowMenu'},
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

void app.whenReady().then(async () => {
  /*
   * Read and applied before the window exists, because the first frame is painted in the
   * theme it was created with: a window created under the desktop's dark setting and then
   * set to light would show the wrong background before it drew itself. A settings file
   * that cannot be read leaves the desktop's own choice, which is what it would have been.
   */
  applyTheme(await settingsStore().load());
  installMenu();
  void reconcilePlugins(false);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  void pluginHost.disposeAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
