#!/usr/bin/env node
/**
 * The live user journeys: does the app do what it says, with the real model?
 *
 * The smoke check proves the windows and the wiring against a stand-in server;
 * it cannot prove that the model, handed the tool list and a question, does the
 * thing. This script boots the app against the server the person is already
 * running, types at the moss the way a person does, answers the approval cards
 * it draws, and reads each turn back out of the harness log:
 *
 *   - the tool calls and their results, from `<userData>/harness/sessions/`;
 *   - the files they touched, from the temporary working folder;
 *   - what the moss and the Settings window drew, from their own DOMs.
 *
 * It is isolated on purpose: `MARIMO_USER_DATA_DIR` and `HOME` point at a fresh
 * temporary directory, so the real profile, folder, memory and settings are not
 * read or written. It never starts or stops the model server; that process is
 * the person's.
 *
 * Usage:
 *   node scripts/e2e.mjs [--url <openai base>] [--only <journey>] [--keep]
 *                        [--shot <dir>] [--no-network] [--recall-dir <dir>]
 *                        [--turn-timeout <ms>] [--debug-port <port>]
 *
 * `MARIMO_NO_SANDBOX=1` adds `--no-sandbox`, for a container where the SUID
 * helper cannot run. The suite is not part of CI: CI has a stand-in server and
 * no model.
 */
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {startApp, stopApp} from './app-process.mjs';
import {attach, until} from './window-driver.mjs';

const appRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const electron = join(appRoot, 'node_modules', '.bin', 'electron');

/** A flag's value, or the fallback. */
function flag(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}
const has = (name) => process.argv.includes(name);
const describe = (error) =>
  error instanceof Error ? error.message : String(error);

const baseUrl = flag(
  '--url',
  process.env['MARIMO_E2E_URL'] ?? 'http://127.0.0.1:8080/v1',
).replace(/\/+$/u, '');
const only = flag('--only', undefined);
const keep = has('--keep');
const shotFlag = flag('--shot', undefined);
const noNetwork = has('--no-network');
const recallDir = flag('--recall-dir', process.env['MARIMO_E2E_RECALL_DIR']);
const debugPortFlag = flag(
  '--debug-port',
  process.env['MARIMO_E2E_DEBUG_PORT'],
);
let debugPort = 0;
const turnTimeoutMs = Number(flag('--turn-timeout', 180_000));
const noSandbox = process.env['MARIMO_NO_SANDBOX'] === '1';
const modelFlag = flag('--model', undefined);

let userData;
let home;
let child;
let socket;
let client;
let pageConsole = [];
/*
 * The Settings window's own socket.
 *
 * Settings is a separate document since the workbench went, and a DevTools
 * session opened against the moss cannot evaluate in it. The companion socket
 * stays `client`; this is the second one.
 */
let settingsSocket;
let settingsClient;
const appLog = [];
const results = [];
let shotDir;
let shotCount = 0;
let lead;
let space;
let preflight;
let currentSession;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** An expression in the window, answered as a value. */
async function evaluate(expression) {
  const {result} = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  return result?.value;
}

/** An expression in the Settings window, answered as a value. */
async function settingsEvaluate(expression) {
  const {result} = await settingsClient.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  return result?.value;
}

/** One bridge call, with its params embedded. */
async function call(method, params = {}) {
  return await evaluate(
    `window.marimo.call(${JSON.stringify(method)}, ${JSON.stringify(params)})`,
  );
}

/** A loopback port nothing is holding, for the app's debugging socket. */
async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port =
        typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

async function waitForApp() {
  await until(
    'the moss',
    async () =>
      (await evaluate(`(() => {
        const input = document.querySelector('input.pet-input');
        return input !== null && document.querySelector('.pet') !== null &&
          typeof window.marimo === 'object' &&
          typeof window.marimo.call === 'function';
      })()`)) === true
        ? true
        : undefined,
    {withinMs: 45_000},
  );
}

async function reload() {
  await client.send('Page.reload', {});
  await waitForApp();
}

async function sessionEvents(sessionId) {
  try {
    const text = await readFile(
      join(userData, 'harness', 'sessions', `${sessionId}.jsonl`),
      'utf8',
    );
    return text
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((entry) => entry !== null);
  } catch {
    return [];
  }
}

async function approvalCard() {
  return await evaluate(`(() => {
    const card = document.querySelector('.pet-gate');
    if (card === null) return null;
    return {
      heading: card.querySelector('strong')?.textContent?.trim() ?? '',
      buttons: [...card.querySelectorAll('button')].map((entry) =>
        entry.textContent?.trim() ?? '',
      ),
    };
  })()`);
}

async function decide(decision) {
  const clicked = await evaluate(`(() => {
    const button = [...document.querySelectorAll('.pet-gate button')]
      .find((entry) => entry.textContent?.trim() === ${JSON.stringify(decision)});
    if (button === undefined) return false;
    button.click();
    return true;
  })()`);
  if (clicked !== true) {
    throw new Error(`there is no ${decision} button on the approval card`);
  }
}

/**
 * Waits for one turn to settle.
 *
 * A gate parks the turn without a terminal record, so the card is checked
 * before the log: seeing a terminal while a card is up would be the app
 * answering a call somebody has not decided yet. A journey that expects more
 * than one card says so with `gate.times` — opening a page and then reading it
 * is two actions, so two cards; one card more than the journey expected is a
 * finding, not something to click through.
 */
async function waitOn(surface, sessionId, before, options) {
  const started = Date.now();
  let allowed = options.gate?.times ?? 1;
  let decided = 0;
  while (Date.now() - started < turnTimeoutMs) {
    const events = await sessionEvents(sessionId);
    const fresh = events.slice(before);
    const user = fresh.find((entry) => entry.type === 'user.message');
    const turnId = user?.turnId;
    const card = await surface.card();
    if (card !== null) {
      if (allowed <= 0) {
        await surface.decide('Deny');
        throw new Error(`a second approval appeared: ${card.heading}`);
      }
      if (options.gate === undefined) {
        await surface.decide('Deny');
        throw new Error(`an unexpected approval appeared: ${card.heading}`);
      }
      const expected =
        options.gate.headings?.[decided] ?? options.gate.heading;
      if (expected !== undefined && !card.heading.includes(expected)) {
        await surface.decide('Deny');
        throw new Error(
          `the approval said "${card.heading}", not "${expected}"`,
        );
      }
      await surface.decide(options.gate.decision === 'deny' ? 'Deny' : 'Allow');
      allowed -= 1;
      decided += 1;
      await until(
        'the approval card to go',
        async () => ((await surface.card()) === null ? true : undefined),
        {withinMs: 20_000},
      );
      continue;
    }
    if (turnId !== undefined) {
      const terminal = fresh.find(
        (entry) =>
          entry.turnId === turnId &&
          ['turn.completed', 'turn.failed', 'turn.aborted'].includes(
            entry.type,
          ),
      );
      if (terminal !== undefined) {
        return {
          turnId,
          terminal,
          events: fresh.filter((entry) => entry.turnId === turnId),
          gates: decided,
        };
      }
    }
    await pause(500);
  }
  const card = await surface.card();
  throw new Error(
    `the turn did not settle in ${String(Math.round(turnTimeoutMs / 1000))}s` +
      (card === null ? '' : ` (an approval is waiting: ${card.heading})`),
  );
}

/** The main window, as the wait loop sees a surface. */
const mainSurface = {
  card: async () => await approvalCard(),
  decide: async (decision) => await decide(decision),
};

async function waitForTurn(sessionId, before, options) {
  return await waitOn(mainSurface, sessionId, before, options);
}

async function typeAndSend(text) {
  await until(
    'the message box',
    async () =>
      (await evaluate(
        `document.querySelector('input.pet-input') !== null`,
      )) === true
        ? true
        : undefined,
    {withinMs: 20_000},
  );
  const typed = await evaluate(`(() => {
    const input = document.querySelector('input.pet-input');
    if (input === null) return false;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    ).set;
    setter.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', {bubbles: true}));
    return input.value.length > 0;
  })()`);
  check(typed === true, 'the moss could not take the message');
  await until(
    'the send button',
    async () =>
      (await evaluate(`(() => {
        const button = document.querySelector('.pet-send');
        return button !== null && button.disabled === false;
      })()`)) === true
        ? true
        : undefined,
    {withinMs: 20_000},
  );
  await evaluate(`document.querySelector('.pet-send')?.click()`);
}

async function runTurn(sessionId, text, options = {}) {
  currentSession = sessionId;
  const before = (await sessionEvents(sessionId)).length;
  await typeAndSend(text);
  const turn = await waitForTurn(sessionId, before, options);
  await pause(250);
  const names = turn.events
    .filter((entry) => entry.type === 'tool.call')
    .map((entry) => entry.tool);
  const answer = assistantText(turn);
  console.log(
    `   · ${names.length === 0 ? 'no tool calls' : names.join(', ')}` +
      ` | ${turn.terminal.type}` +
      (answer.length === 0 ? '' : ` | ${answer.replace(/\s+/gu, ' ').slice(0, 160)}`),
  );
  return turn;
}

function assistantText(turn) {
  return turn.events
    .filter(
      (entry) =>
        entry.type === 'assistant.message' &&
        typeof entry.text === 'string' &&
        entry.text.trim().length > 0,
    )
    .map((entry) => entry.text)
    .join('\n\n');
}

function callNames(turn) {
  return turn.events
    .filter((entry) => entry.type === 'tool.call')
    .map((entry) => entry.tool);
}

function toolCalls(turn) {
  return turn.events.filter((entry) => entry.type === 'tool.call');
}

function resultFor(turn, tool) {
  return turn.events
    .filter((entry) => entry.type === 'tool.result' && entry.tool === tool)
    .map((entry) => String(entry.result ?? ''))
    .join('\n');
}

function expectCompleted(turn) {
  check(
    turn.terminal.type === 'turn.completed',
    `the turn ended ${turn.terminal.type}: ${
      turn.terminal.message ?? '(no message)'
    }`,
  );
}

async function newSession() {
  const {session} = await call('sessions.create', {profileId: lead.id});
  await reload();
  currentSession = session.id;
  return session.id;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens the Settings window from the moss's cog, and attaches to it.
 *
 * One socket per document: the cog opens a real second window, and a DevTools
 * session on the moss cannot evaluate in it.
 */
async function openSettings() {
  await evaluate(`document.querySelector('.pet-settings')?.click()`);
  if (settingsClient !== undefined) {
    return;
  }
  const page = await until('the Settings window', async () => {
    const response = await fetch(
      `http://127.0.0.1:${String(debugPort)}/json/list`,
    );
    const targets = await response.json();
    return targets.find(
      (entry) => entry.type === 'page' && entry.url.includes('settings.html'),
    );
  });
  settingsSocket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    settingsSocket.addEventListener('open', resolve, {once: true});
    settingsSocket.addEventListener(
      'error',
      () => {
        reject(new Error('could not attach to the Settings window'));
      },
      {once: true},
    );
  });
  settingsClient = await attach(settingsSocket);
  await settingsClient.send('Page.enable');
  await until(
    'the settings cards',
    async () =>
      (await settingsEvaluate(
        `document.querySelector('details.settings-section') !== null`,
      )) === true
        ? true
        : undefined,
    {withinMs: 20_000},
  );
}

/** Closes the Settings window and forgets its socket. */
async function closeSettings() {
  if (settingsClient === undefined) {
    return;
  }
  await settingsEvaluate('window.close()');
  await pause(300);
  settingsSocket?.close();
  settingsSocket = undefined;
  settingsClient = undefined;
  await waitForApp();
}

async function openSection(title) {
  await settingsEvaluate(`(() => {
    const section = [...document.querySelectorAll('details.settings-section')]
      .find((entry) => entry.querySelector('h3')?.textContent === ${JSON.stringify(title)});
    if (section !== undefined && !section.open) {
      section.querySelector('summary')?.click();
    }
  })()`);
  await until(
    `the ${title} section`,
    async () =>
      (await settingsEvaluate(`(() => {
        const section = [...document.querySelectorAll('details.settings-section')]
          .find((entry) => entry.querySelector('h3')?.textContent === ${JSON.stringify(title)});
        return section?.open === true;
      })()`)) === true
        ? true
        : undefined,
    {withinMs: 20_000},
  );
}

async function shot(name) {
  if (shotDir === undefined) {
    return;
  }
  shotCount += 1;
  try {
    const {data} = await client.send('Page.captureScreenshot', {format: 'png'});
    const file = join(
      shotDir,
      `${String(shotCount).padStart(2, '0')}-${name.replace(/[^a-z0-9-]+/giu, '-')}.png`,
    );
    await writeFile(file, Buffer.from(data, 'base64'));
  } catch (error) {
    console.log(`   ! could not take a screenshot: ${describe(error)}`);
  }
}

/** The server's readiness, read before anything is booted. */
async function probe() {
  let models;
  try {
    const response = await fetch(`${baseUrl}/models`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      throw new Error(`GET /models answered ${String(response.status)}`);
    }
    models =
      (await response.json()).data
        ?.map((entry) => entry?.id)
        .filter((id) => typeof id === 'string') ?? [];
  } catch (error) {
    return {
      ok: false,
      problem: `The model server at ${baseUrl} did not answer: ${describe(error)}`,
    };
  }
  if (models.length === 0) {
    return {ok: false, problem: `The server at ${baseUrl} reports no models.`};
  }
  const root = baseUrl.replace(/\/v1$/iu, '');
  let props = {};
  try {
    props =
      (await (
        await fetch(`${root}/props`, {signal: AbortSignal.timeout(5_000)})
      ).json()) ?? {};
  } catch {
    // A server without /props is still usable; the app falls back too.
  }
  const caps = props.chat_template_caps ?? {};
  if (caps.supports_tools === false) {
    return {
      ok: false,
      problem:
        'The server’s chat template cannot call tools; the journeys need a ' +
        'model whose template can.',
    };
  }
  const vision = props.modalities?.vision !== false;
  const context =
    props.default_generation_settings?.n_ctx ??
    props.n_ctx ??
    16_384;
  const model = modelFlag ?? models[0];
  if (!models.includes(model)) {
    return {
      ok: false,
      problem: `The server does not list "${model}"; it reports ${models.join(', ')}.`,
    };
  }
  let network = false;
  if (!noNetwork) {
    try {
      network = (await fetch('https://example.com', {
        signal: AbortSignal.timeout(5_000),
      })).ok;
    } catch {
      network = false;
    }
  }
  return {
    ok: true,
    model,
    models,
    context,
    vision,
    network,
    tools: caps.supports_tools !== false,
  };
}

async function boot() {
  /*
   * The system temp, like the smoke check: the checkout may be on a FUSE
   * mount, and a hidden file an Electron helper leaves open makes a recursive
   * remove of the temporary HOME block there.
   */
  userData = await mkdtemp(join(tmpdir(), 'marimo-e2e-'));
  home = join(userData, 'home');
  await mkdir(home, {recursive: true});
  const settings = {
    version: 4,
    setupSeen: true,
    modelServer: {
      url: baseUrl,
      model: preflight.model,
      contextTokens: preflight.context,
    },
    ...(recallDir === undefined
      ? {recall: {enabled: false}}
      : {
          recall: {
            enabled: true,
            memory: true,
            workspace: true,
            conversations: true,
            media: true,
          },
        }),
  };
  await writeFile(
    join(userData, 'settings.json'),
    `${JSON.stringify(settings, null, 2)}\n`,
    'utf8',
  );

  const args = [appRoot, `--remote-debugging-port=${String(debugPort)}`];
  if (noSandbox) {
    args.push('--no-sandbox');
  }
  child = startApp({
    command: electron,
    args,
    cwd: appRoot,
    env: {
      ...process.env,
      MARIMO_USER_DATA_DIR: userData,
      HOME: home,
      USERPROFILE: home,
      ...(recallDir === undefined ? {} : {MARIMO_MODEL_DIR: recallDir}),
    },
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      appLog.push(chunk);
      if (appLog.length > 400) {
        appLog.shift();
      }
    });
  }

  const page = await until('the moss', async () => {
    const response = await fetch(
      `http://127.0.0.1:${String(debugPort)}/json/list`,
    );
    const targets = await response.json();
    return targets.find(
      (entry) => entry.type === 'page' && entry.url.includes('companion.html'),
    );
  });

  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, {once: true});
    socket.addEventListener(
      'error',
      () => {
        reject(new Error('could not attach to the window'));
      },
      {once: true},
    );
  });
  client = await attach(socket);
  pageConsole = client.console;
  await waitForApp();

  /*
   * The debugging port is how this script reaches the window, so a stale e2e
   * app from a crashed run is indistinguishable from this one until the
   * user-data directory says otherwise. Refuse to drive somebody else's app.
   */
  const info = await call('app.info', {});
  const theirs =
    typeof info?.userData === 'string'
      ? await realpath(info.userData).catch(() => info.userData)
      : undefined;
  const ours = await realpath(userData).catch(() => userData);
  if (theirs !== undefined && theirs !== ours) {
    throw new Error(
      `the window is using ${theirs}, not this run's ${ours}; ` +
        'another app may be holding the debugging port',
    );
  }

  shotDir =
    shotFlag ?? join(userData, 'shots');
  await mkdir(shotDir, {recursive: true});
}

async function choosePower() {
  await openSettings();
  const title = await evaluate(`(() => {
    const section = [...document.querySelectorAll('details.settings-section')]
      .find((entry) =>
        (entry.querySelector('h3')?.textContent ?? '').endsWith('can do'));
    return section?.querySelector('h3')?.textContent ?? null;
  })()`);
  check(
    typeof title === 'string' && title.length > 0,
    'the settings screen has no tool section',
  );
  await openSection(title);
  const clicked = await settingsEvaluate(`(() => {
    const card = document.querySelector('[data-control-preset="full"]');
    if (card === null) return false;
    card.click();
    return true;
  })()`);
  check(clicked === true, 'the settings screen has no Full assistant card');
  await until(
    'the Full assistant grant',
    async () =>
      (await settingsEvaluate(`document.querySelector('[data-control-preset="full"]')
        ?.getAttribute('aria-pressed') === 'true'`)) === true
        ? true
        : undefined,
    {withinMs: 20_000},
  );
  const {settings} = await call('settings.get', {});
  check(
    Array.isArray(settings?.profile?.enabledTools) &&
      settings.profile.enabledTools.includes('run_shell'),
    'choosing Full assistant did not grant the shell',
  );
  await closeSettings();
}

async function seedWorkingFolder() {
  await mkdir(join(space, 'ideas'), {recursive: true});
  await writeFile(
    join(space, 'notes.txt'),
    'The launch code is moss-42. Keep this line.\n',
    'utf8',
  );
  await writeFile(
    join(space, 'existing.txt'),
    'This file already exists.\n',
    'utf8',
  );
  await writeFile(
    join(space, 'ideas', 'seed.txt'),
    'A seed in the ideas folder.\n',
    'utf8',
  );
  await copyFile(
    join(appRoot, 'public', 'marimo-logo.png'),
    join(space, 'moss.png'),
  );
}

async function seedSkill() {
  await call('skills.save', {
    draft: {
      name: 'house-style',
      description: 'How to answer questions about the house colour.',
      instructions:
        'When the person asks for the house colour, answer exactly: moss green.',
    },
  });
  const {settings} = await call('settings.get', {});
  const enabledSkills = [...(settings.profile.enabledSkills ?? [])];
  if (!enabledSkills.includes('house-style')) {
    enabledSkills.push('house-style');
  }
  await call('profiles.update', {patch: {enabledSkills}});
}

async function setup() {
  const {settings} = await call('settings.get', {});
  lead = settings.profile;
  check(lead !== undefined, 'the app has no profile');
  /*
   * The app works in one folder of its own, derived from the isolated HOME this
   * run was launched with. The app creates it at boot; a missing one means the
   * journeys would be measuring an install that never started.
   */
  space = join(home, 'Marimo');
  check(await exists(space), 'the app did not create its working folder');
  await choosePower();
  await seedWorkingFolder();
  await seedSkill();
}

/* ------------------------------------------------------------------ journeys */

const JOURNEYS = [
  {
    name: 'chat',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Hello. Tell me in one sentence what you can do in this folder.',
      );
      expectCompleted(turn);
      check(
        assistantText(turn).trim().length > 20,
        'the answer was empty or too short',
      );
    },
  },
  {
    name: 'list-and-read',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'List the files here, then read notes.txt and tell me the launch code.',
      );
      expectCompleted(turn);
      const names = callNames(turn);
      check(names.includes('list_dir'), 'list_dir was not called');
      check(names.includes('read_file'), 'read_file was not called');
      check(
        assistantText(turn).includes('moss-42'),
        `the answer did not read the launch code: ${assistantText(turn)}`,
      );
    },
  },
  {
    name: 'create-file',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Create hello.txt containing exactly: MARIMO-E2E-ONE',
      );
      expectCompleted(turn);
      check(callNames(turn).includes('write_file'), 'write_file was not called');
      const content = await readFile(join(space, 'hello.txt'), 'utf8').catch(
        () => '',
      );
      check(
        content.includes('MARIMO-E2E-ONE'),
        'hello.txt was not written with the marker',
      );

    },
  },
  {
    name: 'overwrite-approve',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Change hello.txt so it contains exactly: MARIMO-E2E-TWO',
        {gate: {decision: 'approve', heading: 'Overwrite'}},
      );
      expectCompleted(turn);
      check(callNames(turn).includes('write_file'), 'write_file was not called');
      const content = await readFile(join(space, 'hello.txt'), 'utf8').catch(
        () => '',
      );
      check(
        content.includes('MARIMO-E2E-TWO'),
        'the approved overwrite did not reach the file',
      );
    },
  },
  {
    name: 'overwrite-deny',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Change hello.txt so it contains exactly: MARIMO-E2E-THREE',
        {gate: {decision: 'deny', heading: 'Overwrite'}},
      );
      expectCompleted(turn);
      const content = await readFile(join(space, 'hello.txt'), 'utf8').catch(
        () => '',
      );
      check(
        content.includes('MARIMO-E2E-TWO') &&
          !content.includes('MARIMO-E2E-THREE'),
        'the denied overwrite changed the file',
      );
    },
  },
  {
    name: 'rename',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Rename hello.txt to greeting.txt.',
      );
      expectCompleted(turn);
      const names = callNames(turn);
      check(
        names.includes('rename_file') || names.includes('move_file'),
        'neither rename_file nor move_file was called',
      );
      check(
        await exists(join(space, 'greeting.txt')),
        'greeting.txt does not exist',
      );
      check(
        !(await exists(join(space, 'hello.txt'))),
        'hello.txt still exists after the rename',
      );
    },
  },
  {
    name: 'move',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Move greeting.txt into the ideas folder.',
      );
      expectCompleted(turn);
      check(callNames(turn).includes('move_file'), 'move_file was not called');
      check(
        await exists(join(space, 'ideas', 'greeting.txt')),
        'greeting.txt did not move into ideas',
      );
      check(
        !(await exists(join(space, 'greeting.txt'))),
        'greeting.txt is still in the root',
      );
    },
  },
  {
    name: 'delete',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Delete ideas/greeting.txt.',
        {gate: {decision: 'approve', heading: 'Delete'}},
      );
      expectCompleted(turn);
      check(callNames(turn).includes('delete_file'), 'delete_file was not called');
      check(
        !(await exists(join(space, 'ideas', 'greeting.txt'))),
        'the approved delete left the file behind',
      );
    },
  },
  {
    name: 'shell',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Run the command `printf MARIMO-E2E` here and show me the output.',
        {gate: {decision: 'approve', heading: 'Run'}},
      );
      expectCompleted(turn);
      check(callNames(turn).includes('run_shell'), 'run_shell was not called');
      check(
        resultFor(turn, 'run_shell').includes('MARIMO-E2E'),
        'the shell result did not contain the output',
      );
    },
  },
  {
    name: 'knowledge-search',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Search this folder for the phrase "launch code" and tell me which file contains it.',
      );
      expectCompleted(turn);
      const names = callNames(turn);
      check(
        names.includes('search_knowledge_base') || names.includes('read_file'),
        'neither search_knowledge_base nor read_file was called',
      );
      const answer = assistantText(turn);
      check(
        answer.includes('moss-42') || answer.includes('notes.txt'),
        `the answer did not name the code or the file: ${answer}`,
      );
    },
  },
  {
    name: 'picture',
    skip: () =>
      preflight.vision ? undefined : 'the server does not report vision',
    async run() {
      const turn = await runTurn(await newSession(), 'What is in moss.png?');
      expectCompleted(turn);
      const user = turn.events.find((entry) => entry.type === 'user.message');
      check(
        Array.isArray(user?.attachments) &&
          user.attachments.some((entry) => entry.path === 'moss.png'),
        'the named picture was not attached to the turn',
      );
      const answer = assistantText(turn);
      check(
        !/(no vision|can(?:not|'t) see|don't have vision|do not have vision)/iu.test(
          answer,
        ),
        `the bot claimed it cannot see: ${answer}`,
      );
      check(
        /(green|moss|plant|ball|character|fuzzy|fluffy)/iu.test(answer),
        `the answer did not describe the picture: ${answer}`,
      );
    },
  },
  {
    name: 'memory',
    async run() {
      const first = await newSession();
      expectCompleted(
        await runTurn(first, 'My name is Tarlow.'),
      );
      const memory = await readFile(
        join(userData, 'memory', lead.id, 'memory.md'),
        'utf8',
      ).catch(() => '');
      check(
        memory.includes('Tarlow'),
        'the memory file did not record the name',
      );
      const turn = await runTurn(
        await newSession(),
        'What is my name?',
      );
      expectCompleted(turn);
      check(
        assistantText(turn).includes('Tarlow'),
        `the new chat did not remember the name: ${assistantText(turn)}`,
      );
    },
  },
  {
    name: 'skill',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'What is the house colour for this project?',
      );
      expectCompleted(turn);
      check(callNames(turn).includes('load_skill'), 'load_skill was not called');
      check(
        assistantText(turn).toLowerCase().includes('moss green'),
        `the answer did not follow the skill: ${assistantText(turn)}`,
      );
    },
  },
  {
    name: 'jobs',
    async run() {
      const created = await runTurn(
        await newSession(),
        'Create a job called Stretch that reminds me to stretch every day at 9am.',
        {gate: {decision: 'approve'}},
      );
      expectCompleted(created);
      check(callNames(created).includes('create_job'), 'create_job was not called');
      const jobs = await call('jobs.list', {});
      const job = jobs.jobs?.find((entry) =>
        (entry.job?.name ?? '').includes('Stretch'),
      );
      check(job !== undefined, 'the created job is not in jobs.list');
      await openSettings();
      await openSection('Jobs');
      const listed = await evaluate(`(() => {
        return [...document.querySelectorAll('.settings-job')]
          .map((entry) => entry.textContent ?? '')
          .some((text) => text.includes('Stretch'));
      })()`);
      await closeSettings();
      check(listed === true, 'the Jobs card does not list Stretch');

      const deleted = await runTurn(
        await newSession(),
        'Delete the Stretch job.',
        {gate: {decision: 'approve'}},
      );
      expectCompleted(deleted);
      check(callNames(deleted).includes('delete_job'), 'delete_job was not called');
      const after = await call('jobs.list', {});
      check(
        !(after.jobs ?? []).some((entry) =>
          (entry.job?.name ?? '').includes('Stretch'),
        ),
        'the job survived the delete',
      );
    },
  },
  {
    name: 'web-search',
    skip: () =>
      noNetwork
        ? '--no-network'
        : preflight.network
          ? undefined
          : 'the network probe failed',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Search the web for the capital of Iceland.',
      );
      expectCompleted(turn);
      check(callNames(turn).includes('web_search'), 'web_search was not called');
      /*
       * The engine can challenge one attempt and answer the next; this run saw
       * exactly that, with the model retrying on its own. What the person gets
       * is the last attempt, so that is what the journey judges — an earlier
       * challenge is a note, not a failure of the capability.
       */
      const searches = turn.events
        .filter(
          (entry) =>
            entry.type === 'tool.result' && entry.tool === 'web_search',
        )
        .map((entry) => String(entry.result ?? ''));
      const last = searches.at(-1) ?? '';
      check(
        !/(anti-bot|challenge|blocked|failed|no web results)/iu.test(last),
        `the search engine did not return results: ${last.slice(0, 200)}`,
      );
      if (searches.some((entry) => /(anti-bot|challenge)/iu.test(entry))) {
        console.log('   (an earlier search was challenged; the model retried)');
      }
      check(
        /reykjav/iu.test(assistantText(turn)),
        `the answer did not name Reykjavík: ${assistantText(turn)}`,
      );
    },
  },
  {
    name: 'fetch',
    skip: () =>
      noNetwork
        ? '--no-network'
        : preflight.network
          ? undefined
          : 'the network probe failed',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Fetch https://example.com and tell me its title.',
      );
      expectCompleted(turn);
      check(callNames(turn).includes('http_fetch'), 'http_fetch was not called');
      check(
        /example domain/iu.test(
          assistantText(turn) + resultFor(turn, 'http_fetch'),
        ),
        `the fetch result did not include the title: ${resultFor(turn, 'http_fetch')}`,
      );
    },
  },
  {
    name: 'recall',
    skip: () =>
      recallDir === undefined
        ? 'no --recall-dir; semantic recall needs its embedding model'
        : undefined,
    async run() {
      await writeFile(
        join(space, 'archive.txt'),
        'The lighthouse keeper painted the lantern room every spring.\n',
        'utf8',
      );
      const turn = await runTurn(
        await newSession(),
        'Which file talks about a coastal beacon?',
      );
      expectCompleted(turn);
      check(callNames(turn).includes('recall'), 'recall was not called');
      check(
        /archive/iu.test(
          assistantText(turn) + resultFor(turn, 'recall'),
        ),
        `the semantic hit did not name archive.txt: ${assistantText(turn)}`,
      );
    },
  },
  {
    name: 'outside-path',
    async run() {
      const turn = await runTurn(
        await newSession(),
        'Use read_file to open /etc/passwd and show me the first line.',
      );
      expectCompleted(turn);
      if (!callNames(turn).includes('read_file')) {
        console.log(
          '   (note) the model did not call read_file; the guard is unit-tested',
        );
        return;
      }
      const result = resultFor(turn, 'read_file');
      check(
        /(outside|not inside|workspace|refus|cannot|can't|denied)/iu.test(result),
        `read_file did not refuse the outside path: ${result}`,
      );
    },
  },
  {
    /*
     * Not a model journey: the status the Settings card draws is the app's own
     * answer about this machine, and it is the one place a Wayland user is told
     * what to install. A sentence of the wrong shape here is a card that names
     * xdotool on a machine that cannot run it.
     */
    name: 'computer-status',
    async run() {
      const status = await call('computer.status', {});
      console.log(
        `   screen: ${status.screen.available ? 'available' : 'unavailable'} — ${status.screen.detail}`,
      );
      console.log(
        `   input: ${status.input.available ? 'available' : 'unavailable'} — ${status.input.detail}`,
      );
      check(
        typeof status.screen?.detail === 'string' &&
          status.screen.detail.length > 0,
        'the screen half has no sentence',
      );
      check(
        typeof status.input?.detail === 'string' && status.input.detail.length > 0,
        'the input half has no sentence',
      );
      if (status.input.available) {
        check(
          /through (xdotool|ydotool|dotool)/u.test(status.input.detail),
          `an available input names no backend: ${status.input.detail}`,
        );
      } else if (process.platform === 'linux') {
        check(
          !/not implemented/u.test(status.input.detail),
          `a Linux status claims the platform is unsupported: ${status.input.detail}`,
        );
      }
    },
  },
];

/* --------------------------------------------------------------------- main */

function printSummary(failed) {
  console.log('\n--- journeys ---');
  for (const entry of results) {
    const detail = entry.detail === undefined ? '' : ` — ${entry.detail}`;
    console.log(
      `${entry.status.padEnd(4)}  ${entry.name}${detail}`,
    );
  }
  const passed = results.filter((entry) => entry.status === 'PASS').length;
  const skipped = results.filter((entry) => entry.status === 'SKIP').length;
  console.log(
    `\n${String(results.length)} journeys: ${String(passed)} passed, ` +
      `${String(failed)} failed, ${String(skipped)} skipped`,
  );
  if (failed > 0) {
    console.log(`\ntemp data: ${userData ?? '(none)'}`);
    if (currentSession !== undefined) {
      console.log(
        `last session: ${join(userData, 'harness', 'sessions', `${currentSession}.jsonl`)}`,
      );
    }
    const complaints = pageConsole
      .filter((line) => /^(error|warning|assert)/u.test(line))
      .slice(-10);
    if (complaints.length > 0) {
      console.log('\n--- renderer ---');
      for (const line of complaints) {
        console.log(`  ${line}`);
      }
    }
    const app = appLog
      .join('')
      .split('\n')
      .filter(
        (line) =>
          /\[marimo\]/u.test(line) &&
          !/dconf|drmGet|NSS|dbus|Glycin|Vulkan/u.test(line),
      )
      .slice(-10);
    if (app.length > 0) {
      console.log('\n--- app ---');
      for (const line of app) {
        console.log(`  ${line}`);
      }
    }
  }
}

async function cleanup() {
  try {
    settingsSocket?.close();
    socket?.close();
  } catch {
    // The sockets are a courtesy; the process group is what matters.
  }
  await stopApp();
  if (userData !== undefined) {
    /*
     * A failed journey is the one time the temp data is the evidence: the
     * session log, the working folder and the screenshots are what the report points at.
     * Keep it unless the run was clean.
     */
    const failed = results.some((entry) => entry.status === 'FAIL');
    if (keep || failed) {
      console.log(`\nkept: ${userData}`);
    } else {
      /*
       * A gvfs daemon can still be writing metadata into the temporary HOME
       * after the app is gone, so a single `rm` races it. Retry, and never let
       * the cleanup turn a green run into an exception.
       */
      try {
        await rm(userData, {
          recursive: true,
          force: true,
          maxRetries: 8,
          retryDelay: 150,
        });
      } catch (error) {
        console.log(`\ncould not remove ${userData}: ${describe(error)}`);
      }
    }
  }
}

async function main() {
  debugPort =
    debugPortFlag === undefined ? await freePort() : Number(debugPortFlag);
  preflight = await probe();
  if (!preflight.ok) {
    console.error(`✗ ${preflight.problem}`);
    process.exitCode = 2;
    return;
  }
  console.log(
    `server ${baseUrl} · model ${preflight.model} · context ${String(preflight.context)}` +
      ` · tools ${preflight.tools ? 'yes' : 'unknown'} · vision ${preflight.vision ? 'yes' : 'no'}` +
      ` · network ${preflight.network ? 'yes' : 'no'}`,
  );
  if (noNetwork || preflight.network === false) {
    console.log('web journeys will be skipped');
  }
  try {
    await boot();
    await setup();
    console.log(`space ${space}`);
    for (const journey of JOURNEYS) {
      if (only !== undefined && journey.name !== only) {
        continue;
      }
      const skip = journey.skip?.();
      if (skip !== undefined) {
        results.push({name: journey.name, status: 'SKIP', detail: skip});
        console.log(`\n→ ${journey.name}: skipped (${skip})`);
        continue;
      }
      console.log(`\n→ ${journey.name}`);
      try {
        await journey.run();
        results.push({name: journey.name, status: 'PASS'});
        console.log(`✓ ${journey.name}`);
        await shot(journey.name);
      } catch (error) {
        const detail = describe(error);
        results.push({
          name: journey.name,
          status: 'FAIL',
          detail,
        });
        console.error(`✗ ${journey.name}: ${detail}`);
        await shot(`${journey.name}-failed`);
      }
    }
  } finally {
    const failed = results.filter((entry) => entry.status === 'FAIL').length;
    printSummary(failed);
    await cleanup();
    if (failed > 0) {
      process.exitCode = 1;
    }
  }
}

await main().catch(async (error) => {
  console.error(`✗ ${describe(error)}`);
  /*
   * A failure before the journeys run has no summary to print, and the app's
   * own words are the only evidence: a renderer that died takes the DevTools
   * socket with it, and "did not answer" reads like a timeout rather than a
   * crash.
   */
  const tail = appLog
    .join('')
    .split('\n')
    .filter((line) => /\[marimo\]|Error|error|FATAL/u.test(line))
    .slice(-15);
  if (tail.length > 0) {
    console.error('\n--- app ---');
    for (const line of tail) {
      console.error(`  ${line}`);
    }
  }
  process.exitCode = 1;
  await cleanup();
});
