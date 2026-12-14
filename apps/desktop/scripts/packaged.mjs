/*
 * `pnpm packaged`: the binary an installer would ship, booted and interrogated.
 *
 * `verify` proves the app works out of the source tree, where every path is an
 * ordinary file and `node_modules` is one directory up. A packaged build is a
 * different claim: the code is inside an archive, the renderer is a `file://` URL
 * with no server behind it, and `app.isPackaged` is true, so the app reads and writes
 * the real user-data folder rather than the development one. Every one of those has
 * broken a release of some Electron app, and none of them is exercised by a source
 * run.
 *
 * It therefore runs against `release/linux-unpacked/moss-agent`, not the AppImage:
 * an AppImage is a squashfs image that mounts itself, so what it would test is
 * AppImage's own tooling rather than the app. The AppImage is built from exactly this
 * directory, which is why this is the half worth asserting.
 *
 *   node scripts/packaged.mjs [--shot dir]
 *
 * Nothing here touches real data: `MOSS_USER_DATA_DIR` is a throwaway folder, so a
 * check that fails leaves the person's conversations alone.
 */
import {spawn} from 'node:child_process';
import {access, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import * as cdp from './cdp.mjs';
import {withSandboxFlag} from './launch.mjs';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEBUG_PORT = 9224;
const TIMEOUT_MS = 30_000;

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined
    ? args[index + 1]
    : fallback;
};
const shotDir = flag('--shot', resolve(appRoot, '.moss-verify'));

const binary = resolve(appRoot, 'release/linux-unpacked/moss-agent');
try {
  await access(binary);
} catch {
  console.error(
    `No packaged build at ${binary}.\n` +
      'Run `pnpm --filter @moss/desktop package` first: this checks what that made.',
  );
  process.exit(1);
}

const problems = [];
const check = (condition, sentence) => {
  if (!condition) {
    problems.push(sentence);
  }
};

const userDataDir = await mkdtemp(join(tmpdir(), 'moss-packaged-'));
/*
 * The packaged binary carries its own `chrome-sandbox`, and a copy built under a
 * directory the person owns cannot use it on a machine without unprivileged user
 * namespaces: the kernel refuses the SUID helper and Electron aborts before the
 * window. That is a property of where the build sits, not of the app, so this check
 * takes `MOSS_NO_SANDBOX=1` the way `dev` and `verify` do.
 */
const launchArgs = withSandboxFlag([`--remote-debugging-port=${DEBUG_PORT}`]);

const child = spawn(binary, launchArgs, {
  cwd: appRoot,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {...process.env, MOSS_USER_DATA_DIR: userDataDir, MOSS_SCRIPTED: '1'},
});

const complaints = [];
child.stderr.on('data', (chunk) => {
  const text = String(chunk);
  /*
   * Two things arrive on stderr that are not the app complaining: the compositor
   * taking about its platform, and the DevTools endpoint this check asked for
   * announcing itself.
   */
  const noise =
    text.includes('ozone-platform=wayland') ||
    text.includes('DevTools listening on');
  if (!noise) {
    complaints.push(text.trim());
  }
});
child.stdout.on('data', () => undefined);

try {
  await cdp.waitForWindow(DEBUG_PORT, TIMEOUT_MS);
  console.log('boot        the packaged window mounted');

  const info = JSON.parse(
    await cdp.evaluate(
      DEBUG_PORT,
      `(async () => JSON.stringify(await window.moss.call('app.info', undefined)))()`,
    ),
  );
  check(
    info.name === 'Moss Agent',
    `app.info came back as ${JSON.stringify(info)}`,
  );
  check(
    typeof info.dataDir === 'string' && info.dataDir.startsWith(userDataDir),
    `the packaged app used ${String(info.dataDir)} as its data folder`,
  );
  console.log(`identity    ${info.name} ${String(info.version)}`);

  /*
   * A turn, through the bridge. The scripted driver means this needs no model
   * server: what is being proved is that the packaged tree contains the core, the
   * preload and the renderer, and that all three can reach each other.
   */
  const started = JSON.parse(
    await cdp.evaluate(
      DEBUG_PORT,
      `(async () => JSON.stringify(await window.moss.call('turn.start', {text: 'Say hello'})))()`,
    ),
  );
  check(
    typeof started.sessionId === 'string',
    'a turn did not answer with a conversation id',
  );

  /*
   * Open the conversation the way a person would, from the rail. A turn started over
   * the bridge is a stored fact the window has not been told about; the click is what
   * puts it on screen, and the bubbles below are the proof that the renderer, the
   * preload and the log all survived being packed into an archive.
   *
   * The click lands on `.session-open`, which is the button inside the row. It used to
   * land on `.session-item`, the `<li>` around it — a click that has never done
   * anything, which made "the window drew no messages" fail against a window that was
   * working, and would have gone on passing if the row had been broken instead.
   */
  await cdp.evaluate(
    DEBUG_PORT,
    `(() => {
      const item = document.querySelector('.session-item .session-open');
      if (item !== null) item.click();
      return 'ok';
    })()`,
  );
  await cdp.sleep(600);

  const transcript = JSON.parse(
    await cdp.evaluate(
      DEBUG_PORT,
      `(async () => {
        const t = await window.moss.call('sessions.get', {sessionId: ${JSON.stringify(started.sessionId)}});
        const last = t.events[t.events.length - 1];
        return JSON.stringify({
          type: last?.type,
          tools: t.events.filter((e) => e.type === 'tool.call').map((e) => e.tool),
          events: t.events.length,
          bubbles: document.querySelectorAll('.bubble').length,
        });
      })()`,
    ),
  );
  check(
    transcript.type === 'turn.completed',
    `the turn ended as ${String(transcript.type)}`,
  );
  check(transcript.tools.includes('read_file'), 'the turn drew no tool call');
  check(transcript.bubbles > 0, 'the window drew no messages');
  console.log(
    `turn        ${String(transcript.events)} events, tools ${transcript.tools.join(',')}`,
  );

  // A reload has to come back from the log, exactly as in the source build: an
  // archive changes where the code lives, not where the conversation does.
  await cdp.evaluate(DEBUG_PORT, 'location.reload()');
  await cdp.waitForWindow(DEBUG_PORT, TIMEOUT_MS);
  const afterReload = JSON.parse(
    await cdp.evaluate(
      DEBUG_PORT,
      `(async () => {
        const t = await window.moss.call('sessions.get', {sessionId: ${JSON.stringify(started.sessionId)}});
        return JSON.stringify({
          events: t.events.length,
          bubbles: document.querySelectorAll('.bubble').length,
        });
      })()`,
    ),
  );
  check(
    afterReload.events === transcript.events,
    `the reload showed ${String(afterReload.events)} events instead of ${String(transcript.events)}`,
  );
  check(afterReload.bubbles > 0, 'the reloaded window drew no messages');
  console.log(
    `reload      ${String(afterReload.events)} events, ${String(afterReload.bubbles)} bubbles`,
  );

  const shot = join(shotDir, 'packaged.png');
  await cdp.screenshot(DEBUG_PORT, shot).catch((error) => {
    problems.push(`could not photograph the window: ${error.message}`);
  });
  console.log(`picture     ${shot}`);

  /*
   * A packaged app is the one place a missing file is invisible until it is needed:
   * everything else was proved in the source tree. So a complaint on stderr is a
   * failure here, except for the notices a compositor makes about itself.
   */
  for (const complaint of complaints) {
    problems.push(`the app complained: ${complaint}`);
  }
} catch (error) {
  problems.push(error.message);
} finally {
  child.kill('SIGTERM');
  await new Promise((ready) => setTimeout(ready, 500));
  child.kill('SIGKILL');
  await rm(userDataDir, {recursive: true, force: true}).catch(() => undefined);
}

if (problems.length > 0) {
  console.error('\nFAIL');
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  process.exit(1);
}

console.log(
  '\nPASS: the packaged build boots, answers, and reloads from its log.',
);
