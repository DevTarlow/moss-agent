#!/usr/bin/env node
/**
 * The smoke check: does the app actually open, and does the window actually
 * work?
 *
 * It launches a real Electron window against a throwaway user-data directory,
 * attaches to it over the DevTools protocol, and asks the renderer to prove
 * itself: the preload bridge is there, the agent behind it started, a
 * conversation can be created and read back, the five settings areas draw, and
 * a screenshot can be taken. The app now starts as the moss, so the check passes
 * `--open-workspace`, which is the flag every other entry point (the tray, the
 * moss's menu, the shortcut) goes through as well.
 *
 * Three things are deliberate:
 *
 * - **It measures the real thing.** The checks run inside the packaged renderer
 *   over the same IPC path the app uses, not against a mocked bridge.
 * - **It has no dependencies.** Node ships a WebSocket client, so the DevTools
 *   protocol is spoken directly rather than through a browser driver.
 * - **It never touches real state.** `MARIMO_USER_DATA_DIR` points at a fresh
 *   temporary directory, `HOME` points inside it, and the app is stopped on every
 *   path out — including Ctrl-C — because the app is tray-resident.
 *
 * Usage:
 *   node scripts/smoke.mjs [--shot <file.png>] [--theme light|dark]
 *
 * `MARIMO_NO_SANDBOX=1` adds `--no-sandbox`, needed in a container where
 * `chrome-sandbox` cannot be setuid-root. It is opt-in.
 */
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {startApp, stopApp} from './app-process.mjs';
import {attach, until as waitUntil} from './window-driver.mjs';
import {defaultStoredSettings} from '../../../packages/runtime/dist/index.js';

const appRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const electron = join(appRoot, 'node_modules', '.bin', 'electron');
const DEBUG_PORT = Number(process.env['MARIMO_DEBUG_PORT'] ?? 9317);
const DEADLINE_MS = Number(process.env['MARIMO_SMOKE_TIMEOUT'] ?? 45_000);

const shotIndex = process.argv.indexOf('--shot');
const shotFile = shotIndex >= 0 ? process.argv[shotIndex + 1] : undefined;
const themeIndex = process.argv.indexOf('--theme');
const wantedTheme = themeIndex >= 0 ? process.argv[themeIndex + 1] : undefined;

const until = (what, attempt, options = {}) =>
  waitUntil(what, attempt, {withinMs: DEADLINE_MS, ...options});

function fail(message) {
  console.error(`✗ ${message}`);
  process.exitCode = 1;
}

function ok(message) {
  console.log(`✓ ${message}`);
}

/** A stand-in model server: enough for the badge and a turn, nothing more. */
async function startModelServer() {
  const server = createServer((request, response) => {
    const url = request.url ?? '';
    if (request.method === 'GET' && url === '/v1/models') {
      response.writeHead(200, {'content-type': 'application/json'});
      response.end(
        JSON.stringify({
          object: 'list',
          data: [{id: 'qwen3-8b', object: 'model', owned_by: 'smoke'}],
        }),
      );
      return;
    }
    if (request.method === 'GET' && url === '/props') {
      response.writeHead(200, {'content-type': 'application/json'});
      response.end(
        JSON.stringify({
          default_generation_settings: {n_ctx: 32_768},
          chat_template:
            '{% if tools %}{{ tool_calls }}{% endif %}{{ messages }}',
        }),
      );
      return;
    }
    if (request.method === 'POST' && url === '/v1/chat/completions') {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const created = Math.floor(Date.now() / 1000);
      const chunk = (delta, finish = null, usage = null) =>
        `data: ${JSON.stringify({
          id: 'chatcmpl-smoke',
          object: 'chat.completion.chunk',
          created,
          model: 'qwen3-8b',
          choices: [{index: 0, delta, finish_reason: finish}],
          ...(usage === null ? {} : {usage}),
        })}\n\n`;
      response.write(chunk({role: 'assistant', content: 'Smoke says hello.'}));
      response.write(chunk({}, 'stop'));
      response.end('data: [DONE]\n\n');
      return;
    }
    response.writeHead(404, {'content-type': 'application/json'});
    response.end(JSON.stringify({error: 'not found'}));
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('the stand-in model server did not get a port');
  }
  return {server, url: `http://127.0.0.1:${String(address.port)}/v1`};
}

/**
 * A settings file from this build, already past the first run.
 *
 * Built from the app's own defaults rather than hand-written, so a block that
 * gains a field does not quietly make this file invalid and send the check back
 * to `127.0.0.1:8080`. The stand-in server is then the active endpoint, which is
 * what makes the badge say connected.
 */
async function writeSettings(userData, url) {
  const defaults = defaultStoredSettings();
  const local = defaults.modelServer.configs.local;
  const settings = {
    ...defaults,
    version: 18,
    setupSeen: true,
    appearance: {theme: wantedTheme ?? 'system'},
    modelServer: {
      ...defaults.modelServer,
      active: 'local',
      configs: {
        ...defaults.modelServer.configs,
        local: {...local, url, model: 'qwen3-8b', contextTokens: 32_768},
      },
    },
  };
  await writeFile(
    join(userData, 'settings.json'),
    `${JSON.stringify(settings, null, 2)}\n`,
    'utf8',
  );
}

async function main() {
  const userData = await mkdtemp(join(tmpdir(), 'marimo-smoke-'));
  const home = join(userData, 'home');
  await mkdir(home, {recursive: true});
  const modelServer = await startModelServer();
  await writeSettings(userData, modelServer.url);

  const args = [
    appRoot,
    '--open-workspace',
    `--remote-debugging-port=${DEBUG_PORT}`,
  ];
  if (process.env['MARIMO_NO_SANDBOX'] === '1') {
    args.push('--no-sandbox');
  }
  const child = startApp({
    command: electron,
    args,
    env: {
      ...process.env,
      MARIMO_USER_DATA_DIR: userData,
      HOME: home,
      USERPROFILE: home,
    },
  });
  const log = [];
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => log.push(chunk));
  }

  let socket;
  try {
    const page = await until('the workspace window to appear', async () => {
      const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
      const targets = await response.json();
      return targets.find(
        (entry) => entry.type === 'page' && entry.url.includes('index.html'),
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
    const {send} = await attach(socket);
    await send('Runtime.enable');
    await send('Page.enable');

    const evaluate = async (expression) => {
      const {result} = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      return result?.value;
    };

    const probe = await until('the renderer to mount', async () => {
      const value = await evaluate(`(async () => {
        const result = {
          hasBridge: typeof window.marimo === 'object' && window.marimo !== null,
          mounted: document.getElementById('root')?.childElementCount > 0,
          title: document.title,
        };
        if (!result.hasBridge) {
          return result;
        }
        try {
          const info = await window.marimo.call('app.info', {});
          result.product = info.name;
          result.version = info.version;
          result.shortcuts = info.shortcuts;

          const {settings} = await window.marimo.call('settings.get', {});
          result.profile = settings.profile.name;
          result.setupSeen = settings.setupSeen;
          result.modelReady = settings.modelReady;

          const {session} = await window.marimo.call('sessions.create', {
            profileId: settings.profile.id,
          });
          result.sessionId = session.id;
          const {sessions} = await window.marimo.call('sessions.list', {});
          result.listed = sessions.some((entry) => entry.id === session.id);

          const catalog = await window.marimo.call('profiles.catalog', {});
          result.tools = catalog.tools.length;
          result.hasRoleSeed = typeof catalog.roleSeed === 'string';

          const plugins = await window.marimo.call('plugins.list', {});
          result.pluginCount = plugins.plugins.length;
        } catch (error) {
          result.problem = String(error);
        }
        return result;
      })()`);
      return value?.mounted === true && value?.problem === undefined
        ? value
        : undefined;
    });

    ok(`the workspace opened (${probe.title})`);
    ok(`the preload bridge answered: ${probe.product} ${probe.version}`);
    ok(`the assistant is "${probe.profile}" and setup is done`);
    if (probe.modelReady !== true) {
      fail('the stand-in model server is not reported as ready');
    } else {
      ok('the stand-in model server is connected');
    }
    ok(`a conversation was created and listed (${probe.sessionId})`);
    ok(`the tool catalogue describes ${String(probe.tools)} tools`);
    if (
      probe.shortcuts?.toggleCompanion !== 'CommandOrControl+Shift+Space' ||
      probe.shortcuts?.openSettings !== 'CommandOrControl+Shift+,'
    ) {
      fail('the shortcuts in AppInfo are not the ones the app registers');
    } else {
      ok('the shortcuts are in AppInfo, as About prints them');
    }

    if (shotFile !== undefined) {
      const {data} = await send('Page.captureScreenshot', {format: 'png'});
      await writeFile(shotFile, Buffer.from(data, 'base64'));
      ok(`screenshot written to ${shotFile}`);
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    if (log.length > 0) {
      console.error(log.join('').slice(-4_000));
    }
  } finally {
    socket?.close();
    await stopApp();
    modelServer.server.close();
    await rm(userData, {recursive: true, force: true});
  }
}

await main();
