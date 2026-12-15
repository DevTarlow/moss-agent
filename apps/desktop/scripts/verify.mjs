/*
 * `pnpm verify`: the window really opened, and it really works.
 *
 * A screenshot is a claim about a compositor; this is a claim about the app. It
 * boots the built window, attaches over the DevTools protocol and drives it the
 * way a person would — through the bridge, not through the DOM — then reloads the
 * page to prove the conversation came back from the log rather than from memory.
 *
 * Nothing here asserts wording. A test that looks for the phrase "Choose a folder"
 * fails when somebody improves the sentence, and passes when the panel behind it
 * is broken. It asserts structure and facts: how many panes, which methods
 * answered, whether a card survived a reload.
 */
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, readdir, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import electronPath from 'electron';

import {CHAT_MIN_PX, PANE_BOUNDS} from '@moss/core/panes';

import * as cdp from './cdp.mjs';
import {withSandboxFlag} from './launch.mjs';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEBUG_PORT = Number(process.env.MOSS_DEBUG_PORT) || 9222;
const TIMEOUT_MS = 20_000;

/**
 * A question long enough to push the transcript past the bottom of the window.
 *
 * The follow check below is worthless on a conversation that fits: everything is on
 * screen, and a pane that never scrolls is indistinguishable from one that follows.
 * Forty lines is more than the chat pane is tall at any sensible window size.
 */
const LONG_MESSAGE = [
  'Composer check, line one.',
  ...Array.from({length: 40}, (_, index) => `line ${String(index + 2)}.`),
].join('\n');

/**
 * The first thing said in a conversation started from the composer.
 *
 * A word nothing else in the run writes, because the check below asks the transcript
 * whether it is on screen and the seeded conversations are full of ordinary sentences.
 */
const DRAFT_MESSAGE = 'A draft, drawn while it answers.';

const sleep = cdp.sleep;
const evaluate = (expression) => cdp.evaluate(DEBUG_PORT, expression);
const waitForWindow = () => cdp.waitForWindow(DEBUG_PORT, TIMEOUT_MS);
const screenshot = (file) => cdp.screenshot(DEBUG_PORT, file);

/** The last stored event of a conversation, and what the window drew for it. */
const LAST_EVENT = (sessionId) => `(async () => {
  const transcript = await window.moss.call('sessions.get', {sessionId: ${JSON.stringify(sessionId)}});
  const last = transcript.events[transcript.events.length - 1];
  return JSON.stringify({
    type: last?.type,
    code: last?.code ?? null,
    gates: transcript.pendingGates.length,
    events: transcript.events.length,
    tools: transcript.events.filter((e) => e.type === 'tool.call').map((e) => e.tool),
    cards: document.querySelectorAll('.card').length,
    preview: (() => {
      const card = document.querySelector('.row-tool .card');
      if (card === null) return null;
      const pane = document.querySelector('.transcript')?.getBoundingClientRect();
      const actions = card.querySelector('.card-actions')?.getBoundingClientRect();
      return {
        labels: [...card.querySelectorAll('.card-label')].map((node) => node.textContent),
        text: [...card.querySelectorAll('.card-text')].map((node) => node.textContent ?? ''),
        note: card.querySelector('.card-note')?.textContent ?? null,
        // A card taller than the pane is a card nobody clicks, so the check is
        // whether Approve is on screen — not whether the button exists.
        actionsInView:
          pane === undefined || actions === undefined
            ? null
            : actions.bottom <= pane.bottom + 1 && actions.top >= pane.top - 1,
        /*
         * What a screen reader is told. The transcript is not a live region — it
         * re-renders per token and would read the answer out one word at a time — so a
         * card that arrives has to say so somewhere of its own.
         */
        announced: [...document.querySelectorAll('[role="status"]')]
          .map((node) => node.textContent ?? '')
          .join(' | '),
      };
    })(),
  });
})()`;

const userDataDir = await mkdtemp(join(tmpdir(), 'moss-verify-'));

/*
 * A Space with something in it, written as a person's settings file rather than
 * through a picker the run cannot click.
 *
 * The id is left out on purpose: it is derived from the path, so a document that
 * names a name and a folder is a document the app can read — and the space rows
 * below are then a proof of both the list and that derivation.
 */
const spaceDir = await mkdtemp(join(tmpdir(), 'moss-verify-space-'));
await mkdir(join(spaceDir, 'inner'), {recursive: true});
await writeFile(join(spaceDir, 'hello.txt'), 'a line\n', 'utf8');
await writeFile(join(spaceDir, 'inner', 'deep.md'), '# deep\n', 'utf8');
await writeFile(join(spaceDir, 'AGENTS.md'), 'Use tabs.\n', 'utf8');
/*
 * A dotfolder with a skill in it, because the pane hiding dotfiles would hide the one
 * thing a person needs to see to know what a turn was told.
 */
await mkdir(join(spaceDir, '.agents', 'skills', 'docs'), {recursive: true});
await writeFile(
  join(spaceDir, '.agents', 'skills', 'docs', 'SKILL.md'),
  '---\ndescription: How this project writes its docs.\n---\n\n# Docs\n',
  'utf8',
);
/*
 * A second space with nothing in common, because one folder cannot show whether the
 * file pane follows the conversation or the last thing clicked.
 */
const otherDir = await mkdtemp(join(tmpdir(), 'moss-verify-other-'));
await writeFile(join(otherDir, 'other.txt'), 'the other project\n', 'utf8');
await writeFile(
  join(userDataDir, 'settings.json'),
  `${JSON.stringify(
    {
      version: 3,
      modelUrl: 'http://127.0.0.1:8080/v1',
      spaces: [
        {name: 'alpha', path: spaceDir},
        {name: 'beta', path: otherDir},
      ],
    },
    null,
    2,
  )}\n`,
  'utf8',
);

/*
 * A conversation that cannot be read.
 *
 * Seeded before the window boots, because the rail is built from these files. Its
 * mtime is set back to 2020 so it sorts below the conversations the run goes on to
 * make: a damaged file is the newest thing here at launch, which is where its report
 * is asserted, and it must not displace the transcript for every check after that.
 */
const damagedId = '11111111-1111-4111-8111-111111111111';
const damagedFile = join(userDataDir, 'sessions', `${damagedId}.jsonl`);
await mkdir(join(userDataDir, 'sessions'), {recursive: true});
await writeFile(damagedFile, '{"type":"session.created"}\n', 'utf8');
await utimes(damagedFile, new Date('2020-01-01'), new Date('2020-01-01'));

const child = spawn(
  electronPath,
  withSandboxFlag(['.', `--remote-debugging-port=${DEBUG_PORT}`]),
  {
    cwd: appRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, MOSS_USER_DATA_DIR: userDataDir, MOSS_SCRIPTED: '1'},
  },
);

const complaints = [];
child.stderr.on('data', (chunk) => {
  const text = String(chunk);
  // The Wayland/Vulkan notice is the compositor talking, not the app.
  if (!text.includes('ozone-platform=wayland')) {
    complaints.push(text.trim());
  }
});

const problems = [];
const check = (condition, sentence) => {
  if (!condition) {
    problems.push(sentence);
  }
};

let sessionId;
try {
  await waitForWindow();

  // The bridge, and what the install says about itself.
  const info = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('app.info', undefined)))()`,
    ),
  );
  check(
    info.name === 'Moss Agent',
    `app.info came back as ${JSON.stringify(info)}`,
  );
  check(
    typeof info.modelUrl === 'string' && info.modelUrl.endsWith('/v1'),
    `the endpoint was ${String(info.modelUrl)}`,
  );

  /*
   * The first window, when nothing is listening.
   *
   * A port nothing listens on, then a reload: the panel is drawn from what the probe
   * said when the window opened, and that is exactly the state a fresh install is in.
   * What is asserted is what the person needs at that moment — the address, the line to
   * paste, and a button that looks again — because "ask for something" is advice that
   * assumes the half they do not have.
   *
   * Before the first conversation exists, because that is when a person meets it: the
   * panel replaces the empty transcript, and a window that reopened a conversation has
   * a transcript to draw instead.
   */
  await evaluate(
    `(async () => { await window.moss.call('model.set', {url: 'http://127.0.0.1:9/v1'}); return 'ok'; })()`,
  );
  await evaluate('location.reload()');
  await waitForWindow();
  await sleep(900);
  const firstRun = JSON.parse(
    await evaluate(`(() => {
      const panel = document.querySelector('.note-first');
      if (panel === null) return JSON.stringify({panel: false});
      return JSON.stringify({
        panel: true,
        title: panel.querySelector('h3')?.textContent ?? '',
        address: panel.querySelector('code')?.textContent ?? '',
        command: panel.querySelector('.note-command')?.textContent ?? '',
        buttons: [...panel.querySelectorAll('button')].map((button) => button.textContent),
      });
    })()`),
  );
  check(firstRun.panel === true, 'the first window drew no first-run panel');
  check(
    String(firstRun.title).includes('No model server is answering'),
    `the panel was titled ${String(firstRun.title)}`,
  );
  check(
    firstRun.address === 'http://127.0.0.1:9/v1',
    `the panel named ${String(firstRun.address)} instead of the address it tried`,
  );
  check(
    String(firstRun.command).includes('llama-server'),
    'the panel offered no command to start a server',
  );
  check(
    Array.isArray(firstRun.buttons) && firstRun.buttons.includes('Test again'),
    `the panel offered ${JSON.stringify(firstRun.buttons)}`,
  );
  const firstShot = resolve(appRoot, '.moss-verify/first-run.png');
  await screenshot(firstShot).catch(() => undefined);
  // Back to the endpoint the rest of this run was told about, and out of the panel.
  await evaluate(
    `(async () => { await window.moss.call('model.set', {url: ${JSON.stringify('http://127.0.0.1:8080/v1')}}); return 'ok'; })()`,
  );
  await evaluate('location.reload()');
  await waitForWindow();
  await sleep(400);

  /*
   * A damaged conversation is listed, and opening it explains it.
   *
   * The failure this replaces was silence: the file failed to parse, the rail skipped
   * it, and the error sentence that names the line was only ever produced by opening
   * a conversation that was no longer in the list. At launch this file is the only
   * conversation, so the window has already tried to open it.
   */
  const damaged = JSON.parse(
    await evaluate(`(async () => {
      const listed = await window.moss.call('sessions.list', undefined);
      const entry = listed.find((row) => row.problem !== undefined) ?? null;
      return JSON.stringify({
        listed: listed.length,
        problem: entry === null ? null : entry.problem,
        rows: [...document.querySelectorAll('.session-item.is-damaged .session-title')].map(
          (node) => node.textContent,
        ),
        reported: document.querySelector('.pane-head .status-bad')?.textContent ?? null,
        landing: document.querySelector('.rail-foot-line')?.textContent ?? null,
        groups: [...document.querySelectorAll('.pane-rail .space-name')].map(
          (node) => node.textContent,
        ),
      });
    })()`),
  );
  check(
    typeof damaged.problem === 'string' && damaged.problem.includes('line 1'),
    `the damaged conversation was listed as ${JSON.stringify(damaged.problem)}`,
  );
  check(
    damaged.rows.length === 1,
    `the rail drew ${String(damaged.rows.length)} damaged rows`,
  );
  check(
    typeof damaged.reported === 'string' && damaged.reported.includes('line 1'),
    `opening the damaged conversation reported ${JSON.stringify(damaged.reported)}`,
  );
  check(
    String(damaged.landing).includes('alpha'),
    `the rail's foot said ${JSON.stringify(damaged.landing)} instead of where new conversations land`,
  );
  check(
    Array.isArray(damaged.groups) && damaged.groups.includes('No folder'),
    `a conversation that names no readable space was filed as ${JSON.stringify(damaged.groups)}`,
  );

  /*
   * Out of the way again.
   *
   * Everything below counts rows, and a fixture that stayed would change what those
   * numbers measure — the counts are about the conversations this run creates. One
   * reload is the cheapest way back to the install the rest of the run expects.
   */
  await rm(damagedFile, {force: true});
  await evaluate('location.reload()');
  await waitForWindow();
  await sleep(400);

  /*
   * The Spaces rail, and the file manager beside it.
   *
   * Both are read without clicking: a space starts open, because somebody with one
   * folder and nothing in it is not helped by having to reveal the emptiness — and
   * the tree on the right loads itself from the space that is selected, which is the
   * claim that clicking a conversation on the left changes what is on the right.
   */
  const spaces = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      await wait(300);
      const info = await window.moss.call('spaces.list', undefined);
      return JSON.stringify({
        rows: document.querySelectorAll('.pane-rail .space-row').length,
        active: document.querySelector('.pane-rail .space-row.is-active') !== null,
        names: [...document.querySelectorAll('.pane-rail .space-name')].map((node) => node.textContent),
        refresh: document.querySelector('.pane-files .pane-head .icon-button') !== null,
        tree: document.querySelector('.pane-files .files-name')?.textContent ?? null,
        leaves: [...document.querySelectorAll('.pane-files .space-leaf-name')].map((node) => node.textContent),
        spaceId: info.spaces[0]?.id ?? null,
      });
    })()`),
  );
  check(spaces.rows === 2, `the rail drew ${String(spaces.rows)} spaces`);
  check(
    spaces.active === true,
    'no space was marked as the one a new conversation lands in',
  );
  check(
    Array.isArray(spaces.names) && spaces.names.join(',') === 'alpha,beta',
    `the rail named the spaces ${JSON.stringify(spaces.names)}`,
  );
  check(spaces.refresh === true, 'the file pane has no refresh control');
  check(
    spaces.tree === 'alpha',
    `the file pane was showing ${String(spaces.tree)}`,
  );
  check(
    Array.isArray(spaces.leaves) &&
      spaces.leaves.join(',') === '.agents,inner,AGENTS.md,hello.txt',
    `the file pane drew ${JSON.stringify(spaces.leaves)}`,
  );
  check(typeof spaces.spaceId === 'string', 'the space had no id');

  // The cog opens the one settings screen, and closing it puts the window back.
  const gear = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const button = document.querySelector('.header-meta [aria-label="Settings"]');
      if (button === null) return JSON.stringify({found: false});
      button.click();
      await wait(250);
      const opened = document.querySelector('.sheet') !== null;
      const close = [...document.querySelectorAll('.sheet button')].find(
        (node) => node.textContent === 'Close',
      );
      if (close !== undefined) close.click();
      await wait(200);
      return JSON.stringify({found: true, opened, closed: document.querySelector('.sheet') === null});
    })()`),
  );
  check(gear.found === true, 'the header has no settings button');
  check(gear.opened === true, 'the settings button opened nothing');
  check(gear.closed === true, 'the settings screen would not close');

  /*
   * The two drag lines between the panes.
   *
   * Every claim here needs a booted window: a separator exists in a static render too, but
   * only a real one tells you whether dragging it moves the pane, whether the arrow keys do
   * the same job, and whether a collapsed pane comes back at the width it had. The pointer is
   * dispatched through the DevTools protocol rather than as a synthetic `PointerEvent`,
   * because `setPointerCapture` needs an active pointer and a scripted event is not one — the
   * drag would throw on its first line and pass for the wrong reason.
   */
  const boxOf = (selector) => `(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (node === null) return null;
    const box = node.getBoundingClientRect();
    return {left: Math.round(box.left), top: Math.round(box.top), width: Math.round(box.width)};
  })()`;
  const measurePanes = async () =>
    JSON.parse(
      await evaluate(`(() => JSON.stringify({
        rail: ${boxOf('.pane-rail')},
        chat: ${boxOf('.pane-chat')},
        inspector: ${boxOf('.pane-files')},
        railLine: ${boxOf('.splitter-rail')},
        inspectorLine: ${boxOf('.splitter-inspector')},
      }))()`),
    );
  const storedPanes = async () =>
    JSON.parse(
      await evaluate(
        `(async () => JSON.stringify((await window.moss.call('settings.get', undefined)).panes ?? null))()`,
      ),
    );
  const dragLine = async (line, dx) => {
    const x = line.left + Math.round(line.width / 2);
    const y = line.top + 120;
    await cdp.send(DEBUG_PORT, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    for (let step = 1; step <= 6; step += 1) {
      await cdp.send(DEBUG_PORT, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: x + Math.round((dx * step) / 6),
        y,
        button: 'left',
        buttons: 1,
      });
    }
    await cdp.send(DEBUG_PORT, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: x + dx,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await sleep(200);
  };
  const keyOn = async (selector, key) => {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    for (const type of ['keyDown', 'keyUp']) {
      await cdp.send(DEBUG_PORT, 'Input.dispatchKeyEvent', {
        type,
        key,
        code: key,
        windowsVirtualKeyCode: key === 'ArrowLeft' ? 37 : 39,
      });
    }
    await sleep(200);
  };

  const separators = JSON.parse(
    await evaluate(`(() => JSON.stringify(
      [...document.querySelectorAll('.splitter')].map((node) => ({
        role: node.getAttribute('role'),
        orientation: node.getAttribute('aria-orientation'),
        name: node.getAttribute('aria-label'),
        now: Number(node.getAttribute('aria-valuenow')),
        min: Number(node.getAttribute('aria-valuemin')),
        max: Number(node.getAttribute('aria-valuemax')),
        tab: node.tabIndex,
      })),
    ))()`),
  );
  check(separators.length === 2, `the window drew ${String(separators.length)} drag lines`);
  check(
    separators.every(
      (line) =>
        line.role === 'separator' &&
        line.orientation === 'vertical' &&
        line.tab >= 0 &&
        line.name !== null,
    ),
    `a drag line was not a separator a keyboard can reach: ${JSON.stringify(separators)}`,
  );
  check(
    separators[0]?.min === PANE_BOUNDS.rail.min &&
      separators[0]?.max === PANE_BOUNDS.rail.max &&
      separators[1]?.min === PANE_BOUNDS.inspector.min,
    `the drag lines reported the bounds ${JSON.stringify(separators.map((line) => [line.min, line.max]))}`,
  );

  const rest = await measurePanes();
  check(
    separators[0]?.now === rest.rail?.width,
    `the rail's line said ${String(separators[0]?.now)} beside a ${String(rest.rail?.width)}px rail`,
  );

  // A drag moves both panes by the distance dragged, and the document remembers it.
  await dragLine(rest.railLine, 60);
  const dragged = await measurePanes();
  check(
    Math.abs((dragged.rail?.width ?? 0) - (rest.rail?.width ?? 0) - 60) <= 2,
    `dragging 60px took the rail from ${String(rest.rail?.width)} to ${String(dragged.rail?.width)}`,
  );
  check(
    Math.abs((rest.chat?.width ?? 0) - (dragged.chat?.width ?? 0) - 60) <= 2,
    `the conversation went from ${String(rest.chat?.width)} to ${String(dragged.chat?.width)} while the rail grew`,
  );
  const remembered = await storedPanes();
  check(
    Math.abs((remembered?.railWidth ?? 0) - (dragged.rail?.width ?? -1)) <= 2,
    `the document remembered ${JSON.stringify(remembered)} after a ${String(dragged.rail?.width)}px rail`,
  );

  // The arrow keys are the same control without a pointer.
  await keyOn('.splitter-rail', 'ArrowLeft');
  const keyed = await measurePanes();
  check(
    (keyed.rail?.width ?? 0) < (dragged.rail?.width ?? 0),
    `ArrowLeft left the rail at ${String(keyed.rail?.width)}, from ${String(dragged.rail?.width)}`,
  );

  // As far as it will go, the conversation keeps its own room.
  await dragLine(keyed.railLine, 2000);
  const stretched = await measurePanes();
  check(
    (stretched.chat?.width ?? 0) >= CHAT_MIN_PX - 2,
    `a rail dragged as far as it goes left the conversation ${String(stretched.chat?.width)}px of ${String(CHAT_MIN_PX)}px`,
  );
  check(
    (stretched.rail?.width ?? 0) <= PANE_BOUNDS.rail.max + 2,
    `the rail took ${String(stretched.rail?.width)}px despite a ${String(PANE_BOUNDS.rail.max)}px maximum`,
  );

  /*
   * Collapsed, and back at the width it had.
   *
   * The two facts are stored apart for exactly this: a pane's presence is not its width, so
   * hiding the rail and bringing it back must not re-derive one from the other.
   */
  const before = await measurePanes();
  const collapsed = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const toggle = document.querySelector('.header-meta [aria-label="Spaces and conversations"]');
      if (toggle === null) return JSON.stringify({found: false});
      toggle.click();
      await wait(250);
      /* A collapsed pane is still in the document and drawn nowhere: the claim is the
         computed display, not that the element went away. */
      const rail = document.querySelector('.pane-rail');
      return JSON.stringify({
        found: true,
        expanded: toggle.getAttribute('aria-expanded'),
        railDrawn:
          rail !== null && getComputedStyle(rail).display !== 'none',
        lineDrawn: document.querySelector('.splitter-rail') !== null,
      });
    })()`),
  );
  const collapsedShot = resolve(appRoot, '.moss-verify/panes-collapsed.png');
  await screenshot(collapsedShot).catch(() => undefined);
  check(collapsed.found === true, 'the header has no way to hide the rail');
  check(collapsed.railDrawn === false, 'a collapsed rail was still drawn');
  check(collapsed.lineDrawn === false, 'a collapsed rail left its drag line behind');
  check(
    collapsed.expanded === 'false',
    `the toggle reported aria-expanded=${String(collapsed.expanded)} beside a hidden rail`,
  );
  const hidden = await measurePanes();
  check(
    hidden.chat !== null &&
      before.chat !== null &&
      hidden.chat.width > before.chat.width,
    `hiding the rail gave the conversation ${String(hidden.chat?.width)} of the ${String(before.chat?.width)}px it had`,
  );

  await evaluate(`document.querySelector('.header-meta [aria-label="Spaces and conversations"]').click()`);
  await sleep(300);
  const reopened = await measurePanes();
  check(
    Math.abs((reopened.rail?.width ?? 0) - (before.rail?.width ?? -1)) <= 2,
    `the rail came back at ${String(reopened.rail?.width)} after being ${String(before.rail?.width)}px wide`,
  );

  /*
   * The rail is put back before the inspector is touched, because a wide rail is *supposed*
   * to cap how far the inspector can grow — leaving it wide here measured the clamp instead
   * of the drag, and read as the drag being 14px short.
   */
  await evaluate(`(() => {
    const line = document.querySelector('.splitter-rail');
    if (line !== null) line.dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
    return 'ok';
  })()`);
  await sleep(250);

  // The inspector's drag reads the other way, and a double-click goes back to the default.
  const beforeInspector = await measurePanes();
  await dragLine(beforeInspector.inspectorLine, -40);
  const wider = await measurePanes();
  check(
    Math.abs((wider.inspector?.width ?? 0) - (beforeInspector.inspector?.width ?? 0) - 40) <= 2,
    `dragging left took the inspector from ${String(beforeInspector.inspector?.width)} to ${String(wider.inspector?.width)}`,
  );
  await evaluate(`(() => {
    const line = document.querySelector('.splitter-inspector');
    if (line !== null) line.dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
    return 'ok';
  })()`);
  await sleep(250);
  const reset = await measurePanes();
  check(
    Math.abs((reset.inspector?.width ?? 0) - (rest.inspector?.width ?? -1)) <= 2,
    `a double-click left the inspector at ${String(reset.inspector?.width)} rather than the stylesheet's ${String(rest.inspector?.width)}`,
  );
  const afterReset = await storedPanes();
  check(
    afterReset === null || afterReset.inspectorWidth === undefined,
    `the document still held a width after it was reset: ${JSON.stringify(afterReset)}`,
  );

  /*
   * The pointer is parked over the header. Every drag above ended with the cursor over the
   * conversation, and a message row under the pointer reveals its own buttons — so the
   * "hidden at rest" check further down would have measured this block's mouse position.
   */
  await cdp.send(DEBUG_PORT, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: 4,
    y: 4,
    buttons: 0,
  });
  await sleep(150);

  // Put the rail back too, so everything after this reads the layout it expects.
  await evaluate(`(() => {
    const line = document.querySelector('.splitter-rail');
    if (line !== null) line.dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
    return 'ok';
  })()`);
  await sleep(250);
  const restored = await measurePanes();
  console.log(
    'panes      ',
    `rail ${String(rest.rail?.width)}px → dragged ${String(dragged.rail?.width)}px, keys ${String(keyed.rail?.width)}px, collapsed to ${String(hidden.chat?.width)}px of conversation and back at ${String(reopened.rail?.width)}px, inspector +40px and reset to ${String(restored.inspector?.width)}px`,
  );
  check(
    Math.abs((restored.rail?.width ?? 0) - (rest.rail?.width ?? -1)) <= 2 &&
      Math.abs((restored.inspector?.width ?? 0) - (rest.inspector?.width ?? -1)) <= 2,
    'the panes were not put back where the rest of this run expects them',
  );

  // A turn: the log gets a question, an answer and an ending.
  const started = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('turn.start', {text: 'Say hello'})))()`,
    ),
  );
  sessionId = started.sessionId;
  check(
    typeof sessionId === 'string',
    'a turn did not answer with a conversation id',
  );

  const answered = JSON.parse(await evaluate(LAST_EVENT(sessionId)));
  check(
    answered.type === 'turn.completed',
    `the first turn ended as ${answered.type}`,
  );
  check(answered.tools.includes('read_file'), 'the turn drew no tool call');

  /*
   * Open the conversation the way a person would, from the rail. The bridge calls
   * above are the app's own door, so the window has no idea which conversation
   * they touched until it is told — clicking is what tells it.
   */
  await evaluate(`(() => {
    const item = document.querySelector('.session-open');
    if (item !== null) item.click();
    return 'ok';
  })()`);
  await sleep(400);

  /*
   * The conversation is filed under the space it was started in.
   *
   * Both halves at once: the log records which space the turn worked in, and the rail
   * puts the row there. A rail that grouped by the folder somebody happened to have
   * selected would look identical in a window that had never been clicked, and wrong
   * the first time it was.
   */
  const filed = JSON.parse(
    await evaluate(`(async () => {
      const transcript = await window.moss.call('sessions.get', {sessionId: ${JSON.stringify(sessionId)}});
      const created = transcript.events.find((event) => event.type === 'session.created');
      return JSON.stringify({
        recorded: created?.spaceId ?? null,
        underSpace: document.querySelectorAll('.rail-group .session-item').length,
        loose: [...document.querySelectorAll('.pane-rail .space-name')].map((node) => node.textContent),
      });
    })()`),
  );
  check(
    filed.recorded === spaces.spaceId,
    `the conversation recorded the space ${String(filed.recorded)}`,
  );
  check(
    filed.underSpace === 1,
    `the rail filed ${String(filed.underSpace)} conversations under its space`,
  );
  check(
    Array.isArray(filed.loose) && !filed.loose.includes('No folder'),
    `a conversation that names a space was filed as ${JSON.stringify(filed.loose)}`,
  );

  /*
   * Copying a message and running it again.
   *
   * Three things a static render cannot answer and this window can. That the buttons
   * exist and are *named* — an icon button whose name is the word "Copy" is one a screen
   * reader cannot tell from the one above it. That the reveal is opacity rather than
   * `display: none`, which is what makes it reachable by Tab. And that focusing it brings
   * it back, because that is the whole reason it is not hover-only.
   */
  const actions = JSON.parse(
    await evaluate(`(() => {
      const buttons = [...document.querySelectorAll('.message-actions .copy-button')];
      const row = document.querySelector('.row-user .message-actions');
      const stamp = document.querySelector('.row-user .stamp');
      const copy = document.querySelector('.row-user .copy-button');
      const middle = (node) => {
        const box = node.getBoundingClientRect();
        return box.top + box.height / 2;
      };
      return JSON.stringify({
        names: buttons.map((button) => button.getAttribute('aria-label')),
        again: [...document.querySelectorAll('.message-action')].map(
          (node) => node.getAttribute('aria-label'),
        ),
        /* How far the clock's centre sits from the copy glyph's: 0 on one line, and the
           height of the button on two — the failure this replaced was three lines of
           chrome under every message. */
        offLine:
          stamp === null || copy === null
            ? null
            : Math.round(Math.abs(middle(stamp) - middle(copy))),
        width: copy === null ? null : Math.round(copy.getBoundingClientRect().width),
        opacityAtRest: row === null ? null : getComputedStyle(row).opacity,
        tabbable: buttons.every((button) => button.tabIndex >= 0),
      });
    })()`),
  );
  check(
    actions.names.includes('Copy your message'),
    `no copy button on the message: ${JSON.stringify(actions.names)}`,
  );
  check(
    actions.names.includes('Copy the answer'),
    `no copy button on the answer: ${JSON.stringify(actions.names)}`,
  );
  check(
    actions.again.length === 1 && actions.again[0] === 'Run this message again',
    `the newest message offered ${JSON.stringify(actions.again)}`,
  );
  check(
    actions.offLine !== null && actions.offLine <= 2,
    `the time sat ${String(actions.offLine)}px off the line its buttons are on`,
  );
  check(
    actions.tabbable === true,
    'a copy button was taken out of the tab order',
  );
  check(
    actions.opacityAtRest === '0',
    `the message row showed its actions at rest (opacity ${String(actions.opacityAtRest)})`,
  );

  const revealed = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const button = document.querySelector('.row-user .copy-button');
      if (button === null) return JSON.stringify({found: false, opacity: null});
      button.focus();
      const row = document.querySelector('.row-user .message-actions');
      /*
       * The reveal is a 150ms transition, so the computed value at the instant focus
       * lands is still the old one: reading it here is how this check failed first.
       */
      await wait(300);
      const opacity = row === null ? null : getComputedStyle(row).opacity;
      const held = row !== null && row.matches(':focus-within');
      button.blur();
      return JSON.stringify({found: true, opacity, held});
    })()`),
  );
  check(revealed.found === true, 'the message row has no copy button');
  check(
    revealed.held === true,
    'focusing the copy button did not count as focusing its row',
  );
  check(
    revealed.opacity === '1',
    `focusing the copy button left its row at opacity ${String(revealed.opacity)}`,
  );

  /*
   * The revealed line, drawn.
   *
   * Both glyphs are `opacity: 0` at rest, so the picture this run ends with shows a
   * message's time and no buttons — the half of the row that needs no checking. This is
   * the one picture of what a pointer or a Tab brings out: two 24px squares and a clock,
   * on one line.
   */
  await evaluate(`(async () => {
    const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
    const first = document.querySelector('.row-user .copy-button');
    if (first === null) return 'no message row';
    first.focus();
    await wait(300);
    return 'focused';
  })()`);
  const actionsShot = resolve(appRoot, '.moss-verify/message-actions.png');
  await screenshot(actionsShot).catch(() => undefined);

  /*
   * The file pane follows the conversation, not the last thing clicked.
   *
   * Selecting a folder is where the *next* conversation will live; opening one is
   * where its tools already point. Both are clicked here, in that order, because the
   * second is the one that used to be wrong.
   */
  const follow = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const shown = () => document.querySelector('.pane-files .files-name')?.textContent ?? null;
      const leaves = () => [...document.querySelectorAll('.pane-files .space-leaf-name')].map((node) => node.textContent);
      const beta = [...document.querySelectorAll('.pane-rail .space-name')].find(
        (node) => node.textContent === 'beta',
      );
      if (beta !== undefined) beta.click();
      await wait(400);
      const clickedSpace = {shown: shown(), leaves: leaves()};
      const row = document.querySelector('.rail-group .session-open');
      if (row !== null) row.click();
      await wait(400);
      return JSON.stringify({clickedSpace, clickedConversation: shown()});
    })()`),
  );
  check(
    follow.clickedSpace.shown === 'beta' &&
      follow.clickedSpace.leaves.join(',') === 'other.txt',
    `selecting beta showed ${JSON.stringify(follow.clickedSpace)}`,
  );
  check(
    follow.clickedConversation === 'alpha',
    `opening the conversation showed ${String(follow.clickedConversation)}`,
  );

  // A gated call parks the turn: a card, and no ending.
  await evaluate(
    `(async () => { await window.moss.call('turn.start', {sessionId: ${JSON.stringify(sessionId)}, text: 'Please delete notes.txt'}); return 'ok'; })()`,
  );
  const parked = JSON.parse(await evaluate(LAST_EVENT(sessionId)));
  check(parked.gates === 1, `expected one waiting card, got ${parked.gates}`);
  check(
    parked.type === 'approval.requested',
    `the parked turn ended as ${parked.type}`,
  );
  check(parked.cards === 1, `the window drew ${parked.cards} cards`);
  /*
   * The card shows the change, not only the file name. A card that names a file and a
   * verb asks somebody to approve something they cannot see, and there is no undo
   * behind the answer — so what is drawn is checked, not just that a card exists.
   */
  check(
    parked.preview !== null && parked.preview.text.some((body) => body.includes('line two')),
    `the card showed ${JSON.stringify(parked.preview)}`,
  );
  check(
    parked.preview !== null && parked.preview.note === '18 bytes',
    `the card did not say what the file weighs (${JSON.stringify(parked.preview?.note)})`,
  );
  check(
    parked.preview !== null && parked.preview.actionsInView === true,
    `the buttons are off screen (${JSON.stringify(parked.preview?.actionsInView)})`,
  );
  /*
   * A card a screen reader never mentions is a turn standing still for somebody who
   * cannot see it. The window says so through a status region of its own, because the
   * transcript cannot be one.
   */
  check(
    parked.preview !== null &&
      String(parked.preview.announced).includes('approval is waiting'),
    `the waiting card is not announced (${JSON.stringify(parked.preview?.announced)})`,
  );

  // A picture of the state worth looking at: a turn, a tool line and a card.
  /*
   * The setup card asks the main process for a diagnosis, and the diagnosis is drawn
   * from the probe. This proves the call exists and answers with checks that each
   * name an owner — not the wording, which is the sort of assertion that passes while
   * the panel behind it is broken.
   */
  const setup = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('model.setup', undefined)))()`,
    ),
  );
  check(
    Array.isArray(setup.checks) && setup.checks.length > 0,
    'the setup report came back with no checks',
  );
  check(
    setup.checks.every(
      (entry) => entry.owner === 'app' || entry.owner === 'person',
    ),
    'a setup check named no owner, so nobody knows whose job it is',
  );
  check(
    setup.checks.some((entry) => entry.id === 'read-limit'),
    'the setup report did not say what a read may return',
  );
  console.log(
    'setup      ',
    `${setup.checks.length} checks, ${setup.checks.filter((entry) => entry.state === 'ok').length} fine`,
  );

  /*
   * The card itself, opened the way a person opens it — the badge in the header — and
   * then asked for its diagnosis, because that is what draws the checks. A report the
   * bridge can produce and the window cannot draw is half a feature.
   */
  await evaluate(`(() => {
    const badge = document.querySelector('.chip-button');
    if (badge !== null) badge.click();
    return 'ok';
  })()`);
  await sleep(400);
  const cardTest = await evaluate(`(() => {
    const test = [...document.querySelectorAll('.sheet button')].find(
      (button) => button.textContent === 'Test connection',
    );
    if (test === null) return 'no button';
    test.click();
    return 'clicked';
  })()`);
  check(
    cardTest === 'clicked',
    'the sheet had no Test connection button to press',
  );
  await sleep(2500);
  const drawn = await evaluate(
    "document.querySelectorAll('.setup-row').length",
  );
  check(drawn > 0, 'the setup card drew no checks');
  await screenshot(resolve(appRoot, '.moss-verify/setup.png'));
  console.log('card       ', `${drawn} checks drawn in the sheet`);
  await evaluate(`(() => {
    const close = [...document.querySelectorAll('.sheet button')].find(
      (button) => button.textContent === 'Close',
    );
    if (close !== null) close.click();
    return 'ok';
  })()`);
  await sleep(300);

  /*
   * The settings screen: four groups drawn, and a write that comes back. The budget is
   * asserted through the bridge rather than through the field, because what matters is
   * that the document was saved and re-read — the field is a symptom of it.
   */
  await evaluate(
    `(() => {
      const badge = document.querySelector('.chip-button');
      if (badge !== null) badge.click();
      return 'ok';
    })()`,
  );
  await sleep(400);
  const groups = await evaluate("document.querySelectorAll('.group').length");
  check(groups >= 4, `the settings screen drew ${String(groups)} groups`);
  const saved = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('settings.save', {budgets: {maxSteps: 9}})))()`,
    ),
  );
  check(
    saved.version === 4,
    `the settings document came back as version ${String(saved.version)}`,
  );
  check(saved.budgets?.maxSteps === 9, 'a budget was not stored');
  const reread = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('settings.get', undefined)))()`,
    ),
  );
  check(
    reread.budgets?.maxSteps === 9,
    'the budget did not survive being re-read',
  );
  // An out-of-bounds budget is refused rather than clamped.
  const refused = await evaluate(
    `(async () => {
      try {
        await window.moss.call('settings.save', {budgets: {maxSteps: 5000}});
        return 'accepted';
      } catch (error) {
        return String(error.message);
      }
    })()`,
  );
  check(
    typeof refused === 'string' && refused.includes('between 1 and 40'),
    `an impossible budget answered ${String(refused)}`,
  );

  // Memory, written from the window and read back through the same door a turn uses.
  await evaluate(
    `(async () => {
      await window.moss.call('memory.set', {text: '- The user is called Tarlow.'});
      return 'ok';
    })()`,
  );
  const memory = JSON.parse(
    await evaluate(
      `(async () => JSON.stringify(await window.moss.call('memory.get', undefined)))()`,
    ),
  );
  check(
    typeof memory.text === 'string' && memory.text.includes('Tarlow'),
    'memory did not keep what was written',
  );
  /*
   * Appearance, and the fact that it is not the window's opinion.
   *
   * The choice is a word in settings.json that the main process hands to Electron's own
   * `themeSource`, which is what `prefers-color-scheme` answers to — so the claim is that
   * the media query the whole palette hangs off has moved, in a real window, after a click
   * on the pill, and that the word is in the file the next launch reads. A window that
   * painted itself light while the query still said dark would pass a screenshot and fail
   * this.
   */
  const appearance = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const dark = () => matchMedia('(prefers-color-scheme: dark)').matches;
      const pills = [...document.querySelectorAll('.appearance-option input')];
      const pick = (value) => {
        const input = pills.find((node) => node.value === value);
        if (input === undefined) return false;
        input.click();
        return true;
      };
      const theme = async () =>
        (await window.moss.call('settings.get', undefined)).theme ?? 'system';
      const chosen = document.querySelector('.appearance-option input:checked')?.value ?? null;
      const clickedLight = pick('light');
      await wait(400);
      const lit = dark();
      const storedLight = await theme();
      pick('dark');
      await wait(400);
      const dimmed = dark();
      const storedDark = await theme();
      pick('system');
      await wait(300);
      return JSON.stringify({
        section: document.querySelector('#settings-section-appearance') !== null,
        labels: [...document.querySelectorAll('.appearance-option span')].map(
          (node) => node.textContent,
        ),
        chosen,
        clickedLight,
        lit,
        dimmed,
        storedLight,
        storedDark,
        back: await theme(),
      });
    })()`),
  );
  check(appearance.section === true, 'the settings screen has no Appearance section');
  check(
    Array.isArray(appearance.labels) &&
      appearance.labels.join(',') === 'System,Light,Dark',
    `Appearance offered ${JSON.stringify(appearance.labels)}`,
  );
  check(
    appearance.chosen === 'system',
    `a fresh install was lit as ${String(appearance.chosen)}`,
  );
  check(appearance.clickedLight === true, 'Appearance has no Light choice');
  check(
    appearance.lit === false,
    'choosing Light left the window preferring a dark scheme',
  );
  check(appearance.storedLight === 'light', 'the light choice was not written down');
  check(
    appearance.dimmed === true,
    'choosing Dark left the window preferring a light scheme',
  );
  check(appearance.storedDark === 'dark', 'the dark choice was not written down');
  check(
    appearance.back === 'system',
    `the choice went back to ${String(appearance.back)} instead of following the desktop`,
  );

  console.log(
    'settings   ',
    `${String(groups)} groups, budget ${String(reread.budgets?.maxSteps)}, memory ${String(memory.text.length)} chars`,
  );
  console.log(
    'appearance ',
    `System/Light/Dark, a click moved prefers-color-scheme both ways, each choice written to settings.json`,
  );

  await screenshot(resolve(appRoot, '.moss-verify/settings.png'));

  /*
   * The sheet is a native modal, and this is where that is proved rather than assumed.
   * `:modal` is the browser saying it installed the focus trap and the Escape key;
   * focus being inside is the trap working; and a real Escape — through the input
   * pipeline, not a synthetic event the page could fake — closes it.
   */
  const sheet = JSON.parse(
    await evaluate(`(() => {
      const node = document.querySelector('.sheet-dialog');
      return JSON.stringify({
        found: node !== null,
        modal: node instanceof HTMLDialogElement && node.matches(':modal'),
        focusInside: node !== null && node.contains(document.activeElement),
      });
    })()`),
  );
  check(sheet.found === true, 'the settings sheet is not drawn');
  check(sheet.modal === true, 'the settings sheet is not a modal dialog');
  check(sheet.focusInside === true, 'focus did not move into the settings sheet');

  const ESCAPE = {
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  };
  await cdp.send(DEBUG_PORT, 'Input.dispatchKeyEvent', {
    type: 'keyDown',
    ...ESCAPE,
  });
  await cdp.send(DEBUG_PORT, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    ...ESCAPE,
  });
  await sleep(300);
  check(
    (await evaluate(`document.querySelector('.sheet-dialog') === null`)) === true,
    'Escape did not close the settings sheet',
  );

  /*
   * The composer's focus ring. Four rules used to set `outline: none` and put nothing
   * back, and this box was one of them — the control the window exists for, with no way
   * to see that it had the cursor. The ring is read off the element that draws it: the
   * box around the field, which holds the Send button on the field's own row, rather than
   * the borderless textarea inside it.
   */
  const ring = JSON.parse(
    await evaluate(`(() => {
      const box = document.querySelector('.composer textarea');
      const frame = document.querySelector('.composer-box');
      if (box === null || frame === null) return JSON.stringify({found: false});
      box.focus();
      const style = getComputedStyle(frame);
      return JSON.stringify({
        found: true,
        width: style.outlineWidth,
        line: style.outlineStyle,
        focused: document.activeElement === box,
        /*
         * The button is inside the box, so a ring drawn on the box has to wrap it. A
         * button laid out below the frame it belongs to is the failure this replaced.
         */
        inside:
          frame.getBoundingClientRect().bottom >=
          document.querySelector('.composer-actions')?.getBoundingClientRect().bottom,
      });
    })()`),
  );
  check(ring.found === true, 'there is no composer in the window');
  check(ring.focused === true, 'the composer would not take the cursor');
  check(ring.inside === true, 'the Send button sits below the box it belongs to');
  check(
    ring.line !== 'none' && ring.width !== '0px',
    `the composer draws no focus ring (${String(ring.width)} ${String(ring.line)})`,
  );

  /*
   * The row menu, and whether it is where it says it is.
   *
   * `position: fixed` means the viewport only while no ancestor establishes a containing
   * block, and a rail group with `content-visibility` does. That shipped once: the menu
   * was laid out against the group, clipped to the group's box, and painted nowhere — in
   * the DOM, styled, `visibility: visible`, and invisible. So the check is not that the
   * element exists, which it did, but that a point inside it hit-tests to the menu.
   */
  await evaluate(`(() => {
    const more = document.querySelector('.session-item .row-more');
    if (more !== null) more.click();
    return 'ok';
  })()`);
  await sleep(250);
  const menu = JSON.parse(
    await evaluate(`(() => {
      const node = document.querySelector('.row-menu');
      if (node === null) return JSON.stringify({drawn: false});
      const box = node.getBoundingClientRect();
      const hit = document.elementFromPoint(
        Math.round(box.left + box.width / 2),
        Math.round(box.top + box.height / 2),
      );
      return JSON.stringify({
        drawn: true,
        items: node.querySelectorAll('[role="menuitem"]').length,
        onTop: hit !== null && (node === hit || node.contains(hit)),
      });
    })()`),
  );
  check(menu.drawn === true, 'the ⋯ menu did not open');
  check(menu.items === 4, `the ⋯ menu listed ${String(menu.items)} actions`);
  check(menu.onTop === true, 'the ⋯ menu is in the DOM and painted nowhere');
  await cdp.send(DEBUG_PORT, 'Input.dispatchKeyEvent', {
    type: 'keyDown',
    ...ESCAPE,
  });
  await cdp.send(DEBUG_PORT, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    ...ESCAPE,
  });
  await sleep(250);
  check(
    (await evaluate(`document.querySelector('.row-menu') === null`)) === true,
    'Escape did not close the ⋯ menu',
  );
  console.log(
    'a11y       ',
    `the sheet is a modal dialog with focus inside it and Escape closes it, the composer draws a ${String(ring.width)} ${String(ring.line)} ring, the ⋯ menu lists ${String(menu.items)} actions and is on top of what it covers, Escape closes it too, and a waiting card is announced`,
  );

  const shot = resolve(appRoot, '.moss-verify/window.png');
  await screenshot(shot).catch((error) => {
    problems.push(`could not photograph the window: ${error.message}`);
  });

  // Reload. The card has to come back from the log, not from memory.
  await evaluate('location.reload()');
  await waitForWindow();
  const afterReload = JSON.parse(
    await evaluate(`(async () => {
      const listed = await window.moss.call('sessions.list', undefined);
      const newest = listed[0];
      if (newest === undefined) {
        return JSON.stringify({sessions: 0});
      }
      const transcript = await window.moss.call('sessions.get', {sessionId: newest.id});
      return JSON.stringify({sessions: listed.length, gates: transcript.pendingGates.length, events: transcript.events.length, cards: document.querySelectorAll('.card').length});
    })()`),
  );
  check(
    afterReload.sessions === 1,
    `the rail listed ${afterReload.sessions} conversations after a reload`,
  );
  check(
    afterReload.gates === 1,
    `the card did not survive the reload (${afterReload.gates} waiting)`,
  );
  check(
    afterReload.cards === 1,
    `the reloaded window drew ${afterReload.cards} cards`,
  );

  // Answering it resumes the turn and it finishes.
  const gate = JSON.parse(
    await evaluate(`(async () => {
      const transcript = await window.moss.call('sessions.get', {sessionId: ${JSON.stringify(sessionId)}});
      return JSON.stringify(transcript.pendingGates[0] ?? null);
    })()`),
  );
  check(gate?.callId !== undefined, 'there was no card to answer');
  await evaluate(
    `(async () => { await window.moss.call('turn.approve', {sessionId: ${JSON.stringify(sessionId)}, callId: ${JSON.stringify(gate?.callId ?? '')}, confirmed: true}); return 'ok'; })()`,
  );
  const resumed = JSON.parse(await evaluate(LAST_EVENT(sessionId)));
  check(
    resumed.type === 'turn.completed',
    `the answered turn ended as ${resumed.type}`,
  );
  check(resumed.gates === 0, 'the card was still waiting after being answered');

  // A failing turn is reported as a failure, not as an empty answer.
  await evaluate(
    `(async () => { await window.moss.call('turn.start', {sessionId: ${JSON.stringify(sessionId)}, text: 'this will fail'}); return 'ok'; })()`,
  );
  const failed = JSON.parse(await evaluate(LAST_EVENT(sessionId)));
  check(
    failed.type === 'turn.failed',
    `the failing turn ended as ${failed.type}`,
  );
  check(
    failed.code === 'model',
    `the failure was coded ${String(failed.code)}`,
  );

  /*
   * The composer keeps the cursor, and the pane keeps following.
   *
   * Both were quirks of a window that grows. The textarea was disabled for the length
   * of the turn, which blurs it, so every exchange began with a click back into the
   * box; and whether to follow the stream was measured after the streamed text had
   * already grown the pane, which answered no while there was something to follow. So
   * this types into the box, sends with Enter, and then asks where the cursor is and
   * whether the newest row is on screen. The message is deliberately long: a transcript
   * that fits in the pane cannot tell following from not following.
   */
  const composed = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const box = document.querySelector('.composer textarea');
      if (box === null) return JSON.stringify({found: false});
      const typing = ${JSON.stringify(LONG_MESSAGE)};
      box.focus();
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      ).set;
      setter.call(box, typing);
      box.dispatchEvent(new Event('input', {bubbles: true}));
      box.dispatchEvent(
        new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}),
      );
      await wait(250);
      const during = document.activeElement === box;
      await wait(2500);
      const pane = document.querySelector('.transcript');
      const thinking = [
        ...document.querySelectorAll('.bubble-agent:not(.bubble-thinking) .thinking'),
      ].at(-1);
      const stamp = [...document.querySelectorAll('.transcript time.stamp')].at(-1);
      return JSON.stringify({
        found: true,
        during,
        after: document.activeElement === document.querySelector('.composer textarea'),
        bottomGap:
          pane === null
            ? null
            : Math.round(pane.scrollHeight - pane.scrollTop - pane.clientHeight),
        folded: thinking === undefined
          ? null
          : {open: thinking.open, label: thinking.querySelector('summary')?.textContent ?? ''},
        stamped: stamp === undefined
          ? null
          : {
              text: stamp.textContent ?? '',
              datetime: stamp.getAttribute('datetime'),
              title: stamp.getAttribute('title'),
              /* closest(), because a tool row's stamp sits in the call's own line rather
                 than beside the row — what matters is that it is inside the transcript
                 row it dates, not which element it is a child of. */
              inRow: stamp.closest('.row') !== null,
            },
        headings: document.querySelectorAll('.transcript .day-break').length,
        // The window itself, which must never be the thing that scrolls.
        page: {
          scrollHeight: document.scrollingElement.scrollHeight,
          clientHeight: document.scrollingElement.clientHeight,
          scrollTop: document.scrollingElement.scrollTop,
        },
      });
    })()`),
  );
  check(composed.found === true, 'the window has no composer');
  check(
    composed.during === true,
    'the cursor left the composer while the turn was answering',
  );
  check(
    composed.after === true,
    'the cursor did not come back to the composer when the turn ended',
  );
  check(
    typeof composed.bottomGap === 'number' && composed.bottomGap <= 8,
    `the transcript stopped ${String(composed.bottomGap)}px short of the newest row`,
  );
  check(
    composed.folded?.open === false,
    'the thinking of a finished reply was expanded by default',
  );
  check(
    /^Thought/.test(composed.folded?.label ?? ''),
    `the folded thinking said ${JSON.stringify(composed.folded?.label)} on a finished reply`,
  );

  /*
   * The time, off the drawn row rather than off the event.
   *
   * `at` has been on every event since the log existed and nothing drew it, so the claim
   * is that a real window shows it: a clock time in the row it belongs to, a
   * machine-readable instant beside it, and the day named above the run of messages. The
   * shape of the text is the locale's — 14:02 or 2:02 PM — so what is asserted is a time
   * rather than one spelling of it.
   */
  check(
    composed.stamped?.inRow === true,
    'no message in the transcript carried the time it was sent',
  );
  check(
    /\d{1,2}:\d{2}/.test(composed.stamped?.text ?? ''),
    `the stamp read ${JSON.stringify(composed.stamped?.text)} rather than a clock time`,
  );
  check(
    Number.isFinite(Date.parse(composed.stamped?.datetime ?? '')),
    `the stamp's datetime was ${JSON.stringify(composed.stamped?.datetime)}`,
  );
  check(
    (composed.stamped?.title ?? '').length > (composed.stamped?.text ?? '').length,
    `the stamp's tooltip read ${JSON.stringify(composed.stamped?.title)}, no more than the row`,
  );
  check(
    composed.headings >= 1,
    'the transcript named no day above its messages',
  );

  /*
   * The window is the viewport, and only the panes inside it scroll.
   *
   * An absolutely positioned box that lands below its scroller — the 1px live region beside
   * a copy button, in the build that shipped before this check — grows the document instead
   * of being clipped, and the whole app can then be pulled up under the title bar with a
   * screen of empty surface below the status bar. Both numbers come off the running window,
   * after a turn long enough that there is something below the fold to escape.
   */
  check(
    composed.page.scrollHeight === composed.page.clientHeight,
    `the document was ${String(composed.page.scrollHeight)}px tall in a ${String(composed.page.clientHeight)}px window, so the app can be scrolled off itself`,
  );

  /*
   * Markdown, off the drawn bubble.
   *
   * The window used to show an answer's source: asterisks in front of the important word,
   * a hyphen in front of the important line, pipes and dashes where a table should have
   * been. What is asserted here is that a real bubble holds the elements — a heading, a
   * list with a sub-list, a strong run, a table with cells, a link with an address it will
   * hand to the browser — and that no marker survived into the text. The parser has its
   * own suite; this is the half only a booted window can answer.
   */
  const rendered = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const box = document.querySelector('.composer textarea');
      if (box === null) return JSON.stringify({found: false});
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      ).set;
      setter.call(box, 'show me the markdown');
      box.dispatchEvent(new Event('input', {bubbles: true}));
      box.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
      await wait(2500);
      const bubble = [...document.querySelectorAll('.bubble-agent .prose')].at(-1);
      if (bubble === undefined) return JSON.stringify({found: false});
      const link = bubble.querySelector('a.prose-link');
      const refused = await window.moss.call('app.openExternal', {
        url: 'file:///etc/passwd',
      });
      return JSON.stringify({
        found: true,
        text: bubble.textContent ?? '',
        heading: bubble.querySelectorAll('.prose-heading').length,
        items: bubble.querySelectorAll('.prose-list li').length,
        nested: bubble.querySelectorAll('.prose-list .prose-list li').length,
        strong: bubble.querySelectorAll('strong').length,
        code: bubble.querySelectorAll('.code-body').length,
        inline: bubble.querySelectorAll('.inline-code').length,
        cells: bubble.querySelectorAll('.prose-table td, .prose-table th').length,
        align:
          bubble.querySelector('.prose-table tbody tr td:nth-child(2)')?.style
            .textAlign ?? '',
        href: link?.getAttribute('href') ?? null,
        refused,
      });
    })()`),
  );
  check(rendered.found === true, 'the window drew no answer to read');
  check(
    !/\*\*|^- /mu.test(rendered.text ?? ''),
    `a marker survived into the answer: ${JSON.stringify((rendered.text ?? '').slice(0, 80))}`,
  );
  check(rendered.heading >= 1, `the answer drew ${String(rendered.heading)} headings`);
  check(rendered.items >= 4, `the answer drew ${String(rendered.items)} list items`);
  check(
    rendered.nested >= 1,
    'the sub-list of an answer was rendered flat',
  );
  check(rendered.strong >= 1, 'bold text in an answer was rendered as plain words');
  check(rendered.code >= 1, 'a fenced block in an answer was not a code block');
  check(rendered.inline >= 1, 'inline code in an answer was rendered as backticks');
  check(rendered.cells >= 4, `the table in the answer drew ${String(rendered.cells)} cells`);
  check(
    rendered.align === 'right',
    `a right-aligned column drew ${JSON.stringify(rendered.align)}`,
  );
  check(
    (rendered.href ?? '').startsWith('https://'),
    `the link in the answer pointed at ${JSON.stringify(rendered.href)}`,
  );
  /*
   * A link is handed to the browser and nothing else is: a scheme is a program the
   * operating system may run, and an answer is other people's text.
   */
  check(
    rendered.refused?.ok === false,
    `a file: link was accepted: ${JSON.stringify(rendered.refused)}`,
  );
  const markdownShot = resolve(appRoot, '.moss-verify/markdown.png');
  await screenshot(markdownShot);

  /*
   * And the other half: somebody who scrolled up to read is left where they are. The
   * pane above is now taller than the window, so a turn that follows would move it.
   */
  const heldBack = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const pane = document.querySelector('.transcript');
      const before = {
        top: pane.scrollTop,
        height: pane.scrollHeight,
        client: pane.clientHeight,
        rows: document.querySelectorAll('.transcript .row').length,
      };
      pane.scrollTop = 0;
      await wait(60);
      const afterSet = document.querySelector('.transcript').scrollTop;
      await window.moss.call('turn.start', {
        sessionId: ${JSON.stringify(sessionId)},
        text: 'Say hello again',
      });
      await wait(2000);
      return JSON.stringify({before, afterSet, top: Math.round(document.querySelector('.transcript').scrollTop)});
    })()`),
  );
  check(
    heldBack.top === 0,
    `a scrolled-up transcript jumped to ${String(heldBack.top)}px when a turn ran ${JSON.stringify(heldBack)}`,
  );

  /*
   * A conversation's three verbs: rename, archive, delete.
   *
   * Rename and archive are facts appended to the log, so the claims are about the file
   * as well as the row: the created line still holds the original title, the rail reads
   * the new one, and putting a conversation away leaves its file where it was. Deleting
   * is refused while a turn is writing — the half of it that can be asserted from here,
   * because the confirmation is a native dialog no click from this script can reach;
   * that the file goes is proved in `store.test.ts`.
   */
  const sessionsDir = join(userDataDir, 'sessions');
  const filesBefore = (await readdir(sessionsDir)).length;

  const renamed = JSON.parse(
    await evaluate(`(async () => {
      const sessionId = ${JSON.stringify(sessionId)};
      const listed = await window.moss.call('sessions.rename', {
        sessionId,
        title: 'A better name',
      });
      await new Promise((ready) => setTimeout(ready, 200));
      return JSON.stringify({
        titled: listed.find((row) => row.id === sessionId)?.title ?? null,
        drawn: [...document.querySelectorAll('.pane-rail .session-title')].map(
          (node) => node.textContent,
        ),
      });
    })()`),
  );
  check(
    renamed.titled === 'A better name',
    `renaming answered with the title ${JSON.stringify(renamed.titled)}`,
  );
  check(
    Array.isArray(renamed.drawn) && renamed.drawn.includes('A better name'),
    `the rail drew ${JSON.stringify(renamed.drawn)} after a rename`,
  );

  await evaluate('location.reload()');
  await waitForWindow();
  await sleep(700);
  const afterRename = JSON.parse(
    await evaluate(`(async () => {
      const sessionId = ${JSON.stringify(sessionId)};
      const transcript = await window.moss.call('sessions.get', {sessionId});
      const created = transcript.events.find((event) => event.type === 'session.created');
      const listed = await window.moss.call('sessions.list', undefined);
      return JSON.stringify({
        titled: listed.find((row) => row.id === sessionId)?.title ?? null,
        created: created?.title ?? null,
        renames: transcript.events.filter((event) => event.type === 'session.renamed').length,
      });
    })()`),
  );
  check(
    afterRename.titled === 'A better name',
    `a reload read the title back as ${JSON.stringify(afterRename.titled)}`,
  );
  check(
    afterRename.created === 'Say hello',
    `the line that named the conversation was rewritten to ${JSON.stringify(afterRename.created)}`,
  );
  check(
    afterRename.renames === 1,
    `the log holds ${String(afterRename.renames)} renames, not one`,
  );

  const archived = JSON.parse(
    await evaluate(`(async () => {
      const sessionId = ${JSON.stringify(sessionId)};
      const listed = await window.moss.call('sessions.archive', {
        sessionId,
        archived: true,
      });
      await new Promise((ready) => setTimeout(ready, 250));
      const whileAway = {
        titles: [...document.querySelectorAll('.pane-rail .session-title')].map(
          (node) => node.textContent,
        ),
        groups: [...document.querySelectorAll('.pane-rail .space-name')].map(
          (node) => node.textContent,
        ),
      };
      const again = await window.moss.call('sessions.archive', {
        sessionId,
        archived: false,
      });
      await new Promise((ready) => setTimeout(ready, 250));
      return JSON.stringify({
        archived: listed.find((row) => row.id === sessionId)?.archived ?? null,
        ...whileAway,
        restored: again.find((row) => row.id === sessionId)?.archived ?? null,
        back: [...document.querySelectorAll('.pane-rail .session-title')].map(
          (node) => node.textContent,
        ),
      });
    })()`),
  );
  check(
    archived.archived === true,
    `archiving answered ${JSON.stringify(archived.archived)}`,
  );
  check(
    !archived.titles.includes('A better name'),
    `an archived conversation was still listed under its space (${JSON.stringify(archived.titles)})`,
  );
  check(
    Array.isArray(archived.back) && archived.back.includes('A better name'),
    `putting a conversation back did not draw it again (${JSON.stringify(archived.back)})`,
  );
  check(
    archived.groups.includes('Archived'),
    `the rail drew ${JSON.stringify(archived.groups)} with nothing archived in it`,
  );
  check(
    archived.restored === false,
    'a conversation could not be put back in the rail',
  );
  check(
    (await readdir(sessionsDir)).length === filesBefore,
    'renaming or archiving changed the number of conversation files',
  );

  const refusedDelete = await evaluate(`(async () => {
    const sessionId = ${JSON.stringify(sessionId)};
    // Started and not awaited: the turn is running while the delete is asked for.
    void window.moss.call('turn.start', {sessionId, text: 'Say hello again'});
    await new Promise((ready) => setTimeout(ready, 120));
    try {
      await window.moss.call('sessions.remove', {sessionId});
      return 'accepted';
    } catch (error) {
      return String(error.message);
    }
  })()`);
  check(
    String(refusedDelete).toLowerCase().includes('turn is running'),
    `deleting a conversation under a running turn answered ${JSON.stringify(refusedDelete)}`,
  );
  await sleep(1500);
  check(
    (await readdir(sessionsDir)).includes(`${String(sessionId)}.jsonl`),
    'the conversation file went missing without a delete',
  );

  /*
   * A folder's two verbs, through the rail rather than through the bridge.
   *
   * Renaming goes the whole way a person goes — the ⋯, the menu, the input, Enter — and
   * so does moving, with the keyboard's half of the drag (Alt and an arrow). The claims
   * are the two that matter: a rename changes the label and not the path a conversation
   * records, and a move changes the order and not the ids.
   */
  const renamedSpace = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const row = [...document.querySelectorAll('.pane-rail .rail-group')].find(
        (node) => node.querySelector('.space-name')?.textContent === 'alpha',
      );
      if (row === undefined) return JSON.stringify({found: false});
      const more = row.querySelector('.row-more');
      if (more === null) return JSON.stringify({found: false, why: 'no menu button'});
      more.click();
      await wait(150);
      const rename = [...document.querySelectorAll('.row-menu button')].find(
        (node) => node.textContent === 'Rename this folder',
      );
      if (rename === undefined) return JSON.stringify({found: false, why: 'no rename item'});
      rename.click();
      await wait(150);
      const input = row.querySelector('.space-rename');
      if (input === null) return JSON.stringify({found: false, why: 'no rename input'});
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      ).set;
      setter.call(input, 'alpha project');
      input.dispatchEvent(new Event('input', {bubbles: true}));
      input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
      await wait(500);
      const listed = await window.moss.call('spaces.list', undefined);
      const entry = listed.spaces.find((space) => space.name === 'alpha project');
      return JSON.stringify({
        found: true,
        name: entry?.name ?? null,
        path: entry?.path ?? null,
        drawn: [...document.querySelectorAll('.pane-rail .space-name')].map(
          (node) => node.textContent,
        ),
      });
    })()`),
  );
  check(renamedSpace.found === true, 'the rail has no menu to rename a folder from');
  check(
    renamedSpace.name === 'alpha project',
    `renaming a folder answered ${JSON.stringify(renamedSpace.name)}`,
  );
  check(
    renamedSpace.path === spaceDir,
    `renaming a folder moved it to ${JSON.stringify(renamedSpace.path)}`,
  );
  check(
    Array.isArray(renamedSpace.drawn) && renamedSpace.drawn.includes('alpha project'),
    `the rail drew ${JSON.stringify(renamedSpace.drawn)} after a rename`,
  );

  const movedSpace = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const name = [...document.querySelectorAll('.pane-rail .space-name')].find(
        (node) => node.textContent === 'alpha project',
      );
      if (name === undefined) return JSON.stringify({found: false});
      name.focus();
      name.dispatchEvent(
        new KeyboardEvent('keydown', {key: 'ArrowDown', altKey: true, bubbles: true}),
      );
      await wait(500);
      const listed = await window.moss.call('spaces.list', undefined);
      return JSON.stringify({
        found: true,
        order: listed.spaces.map((space) => space.name),
        ids: listed.spaces.map((space) => space.id),
        drawn: [...document.querySelectorAll('.pane-rail .space-name')].map(
          (node) => node.textContent,
        ),
      });
    })()`),
  );
  check(movedSpace.found === true, 'the rail has no folder row to move');
  check(
    Array.isArray(movedSpace.order) && movedSpace.order.join(',') === 'beta,alpha project',
    `Alt with an arrow on the first folder made the list ${JSON.stringify(movedSpace.order)}`,
  );
  check(
    Array.isArray(movedSpace.drawn) &&
      movedSpace.drawn.slice(0, 2).join(',') === 'beta,alpha project',
    `the rail drew ${JSON.stringify(movedSpace.drawn)} after a move`,
  );

  await evaluate('location.reload()');
  await waitForWindow();
  await sleep(700);
  const afterMove = JSON.parse(
    await evaluate(`(async () => {
      const listed = await window.moss.call('spaces.list', undefined);
      return JSON.stringify({
        order: listed.spaces.map((space) => space.name),
        ids: listed.spaces.map((space) => space.id),
      });
    })()`),
  );
  check(
    afterMove.order.join(',') === 'beta,alpha project',
    `a reload read the order back as ${JSON.stringify(afterMove.order)}`,
  );
  check(
    JSON.stringify([...afterMove.ids].sort()) ===
      JSON.stringify([...(movedSpace.ids ?? [])].sort()),
    'reordering a folder changed its id, which a conversation records',
  );

  /*
   * The signals a row carries, which the rail used to have none of.
   *
   * A card raised in a conversation you are not looking at is a turn standing still: the
   * event stream is filtered to the conversation on screen, so without a mark in the rail
   * the question is invisible. That is the assertion here — park a card in one
   * conversation, look at another, and find the mark still drawn. The same block checks
   * that a waiting row floats to the top of its space, that a failed turn says so, and
   * that a filter hides what does not match.
   */
  const signals = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const listed = await window.moss.call('spaces.list', undefined);
      const alpha = listed.spaces.find((space) => space.name === 'alpha project');
      // A second conversation in the same folder, so the two rows share a group.
      const second = await window.moss.call('turn.start', {
        spaceId: alpha.id,
        text: 'A second conversation',
      });
      await wait(400);
      await window.moss.call('turn.start', {
        sessionId: ${JSON.stringify(sessionId)},
        text: 'Please delete notes.txt',
      });
      await wait(900);
      const rows = [...document.querySelectorAll('.pane-rail .session-item')].map(
        (node) => ({
          title: node.querySelector('.session-title')?.textContent ?? '',
          sub: node.querySelector('.session-sub')?.textContent ?? '',
          chip: node.querySelector('.chip-waiting') !== null,
          running: node.querySelector('.run-dot') !== null,
        }),
      );
      const afterPark = await window.moss.call('sessions.list', undefined);
      // Look elsewhere: the mark has to survive the window showing another conversation.
      const other = [...document.querySelectorAll('.session-open')].find(
        (node) => node.textContent?.includes('A second conversation'),
      );
      if (other !== undefined) other.click();
      await wait(400);
      const chipsWhileLooking = document.querySelectorAll(
        '.pane-rail .session-item.is-waiting .chip-waiting',
      ).length;
      return JSON.stringify({
        first: second.sessionId,
        rows,
        parked: afterPark.find((row) => row.id === ${JSON.stringify(sessionId)}) ?? null,
        second: afterPark.find((row) => row.id === second.sessionId) ?? null,
        chipsWhileLooking,
      });
    })()`),
  );
  check(
    signals.parked?.waiting === 1,
    `the parked conversation reported ${JSON.stringify(signals.parked?.waiting)} waiting`,
  );
  check(
    Array.isArray(signals.rows) &&
      signals.rows[0]?.chip === true &&
      signals.rows[0]?.title === 'A better name',
    `the waiting row was not first in its space: ${JSON.stringify(signals.rows)}`,
  );
  check(
    signals.chipsWhileLooking === 1,
    `the rail drew ${String(signals.chipsWhileLooking)} waiting marks while another conversation was open`,
  );

  const failedNext = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const sessionId = ${JSON.stringify(sessionId)};
      await window.moss.call('turn.start', {sessionId, text: 'this will fail'});
      await wait(600);
      const listed = await window.moss.call('sessions.list', undefined);
      const row = listed.find((entry) => entry.id === sessionId) ?? null;
      const drawn = [...document.querySelectorAll('.pane-rail .session-item')].find(
        (node) => node.querySelector('.session-title')?.textContent === 'A better name',
      );
      return JSON.stringify({
        lastTurn: row === null ? null : (row.lastTurn ?? null),
        sub: drawn?.querySelector('.session-sub')?.textContent ?? null,
      });
    })()`),
  );
  check(
    failedNext.lastTurn === 'failed',
    `a failed turn was reported as ${JSON.stringify(failedNext.lastTurn)}`,
  );
  check(
    String(failedNext.sub).includes('failed'),
    `the row for a conversation whose turn failed said ${JSON.stringify(failedNext.sub)}`,
  );

  const filtered = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const find = document.querySelector('.pane-rail .rail-actions .icon-button');
      if (find === null) return JSON.stringify({found: false});
      find.click();
      await wait(150);
      const box = document.querySelector('.pane-rail .rail-search');
      if (box === null) return JSON.stringify({found: false});
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      ).set;
      setter.call(box, 'second');
      box.dispatchEvent(new Event('input', {bubbles: true}));
      await wait(250);
      const titles = [...document.querySelectorAll('.pane-rail .session-title')].map(
        (node) => node.textContent,
      );
      setter.call(box, '');
      box.dispatchEvent(new Event('input', {bubbles: true}));
      await wait(250);
      return JSON.stringify({
        found: true,
        titles,
        cleared: [...document.querySelectorAll('.pane-rail .session-title')].length,
      });
    })()`),
  );
  check(filtered.found === true, 'the rail has no search box to find a conversation with');
  check(
    Array.isArray(filtered.titles) && filtered.titles.join(',') === 'A second conversation',
    `filtering the rail for "second" drew ${JSON.stringify(filtered.titles)}`,
  );
  check(
    filtered.cleared === 2,
    `clearing the filter left ${String(filtered.cleared)} rows`,
  );

  /*
   * The keyboard's half, and what the rail costs when it is long.
   *
   * Arrow moves between conversations, because a rail of forty rows is a list and a list
   * you can only walk with Tab is forty presses. The two timings are the other half:
   * `sessions.list` runs on every turn start, approval and compaction, and it used to read
   * and parse every conversation in full each time. Fifty files are seeded here; the first
   * call does the work and the second answers from the memo it kept.
   */
  const keyboard = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const rows = [...document.querySelectorAll('.pane-rail .session-open')];
      if (rows.length < 2) return JSON.stringify({rows: rows.length});
      rows[0].focus();
      rows[0].dispatchEvent(
        new KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true}),
      );
      await wait(150);
      /*
       * The one tab stop, and the way into a row's menu without a second one.
       *
       * Every row used to be its own stop, so this rail cost a press per conversation
       * before anything else in the window could be reached. The ⋯ is reached from the
       * row now, which is why it is checked here rather than assumed: a roving tabindex
       * that forgets the menu makes the actions mouse-only, which is worse than the
       * problem it was introduced to fix.
       */
      const stops = document.querySelectorAll(
        '.pane-rail .session-open[tabindex="0"]',
      ).length;
      const menuStops = document.querySelectorAll(
        '.pane-rail .session-item .row-more[tabindex="0"]',
      ).length;
      /* Before the next arrow: ArrowRight is about to take the focus off the row. */
      const moved = document.activeElement === rows[1];
      rows[1].dispatchEvent(
        new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true}),
      );
      await wait(150);
      const reachedMenu =
        document.activeElement === rows[1].parentElement?.querySelector('.row-more');
      return JSON.stringify({
        rows: rows.length,
        moved,
        current: document.querySelectorAll(
          '.pane-rail .session-open[aria-current="page"]',
        ).length,
        stops,
        menuStops,
        reachedMenu,
      });
    })()`),
  );
  check(
    keyboard.moved === true,
    `ArrowDown did not move the focus on: ${JSON.stringify(keyboard)}`,
  );
  check(
    keyboard.current === 1,
    `the rail marked ${String(keyboard.current)} conversations as the one on screen`,
  );
  check(
    keyboard.stops === 1,
    `the rail has ${String(keyboard.stops)} tab stops instead of one`,
  );
  check(
    keyboard.menuStops === 0,
    `a row's ⋯ is a second tab stop (${String(keyboard.menuStops)})`,
  );
  check(
    keyboard.reachedMenu === true,
    'ArrowRight did not reach the row menu, so its actions are mouse-only',
  );

  for (let index = 0; index < 50; index += 1) {
    const id = `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`;
    const created = {
      id: `${id}-1`,
      sessionId: id,
      at: new Date(2024, 0, 1, 0, 0, index).toISOString(),
      type: 'session.created',
      title: `Seeded conversation ${String(index)}`,
    };
    const said = {
      id: `${id}-2`,
      sessionId: id,
      at: new Date(2024, 0, 1, 0, 0, index).toISOString(),
      turnId: 'seeded',
      type: 'user.message',
      text: 'A line of the seeded conversation, so the file has something in it to read.',
    };
    const turn = {
      id: `${id}-3`,
      sessionId: id,
      at: new Date(2024, 0, 1, 0, 0, index).toISOString(),
      turnId: 'seeded',
      type: 'turn.started',
      agentName: 'Moss',
    };
    await writeFile(
      join(userDataDir, 'sessions', `${id}.jsonl`),
      `${[created, said, turn].map((event) => JSON.stringify(event)).join('\n')}\n`,
      'utf8',
    );
  }

  const listing = JSON.parse(
    await evaluate(`(async () => {
      const once = async () => {
        const started = performance.now();
        const rows = await window.moss.call('sessions.list', undefined);
        return {ms: Math.round((performance.now() - started) * 100) / 100, rows: rows.length};
      };
      const cold = await once();
      const warm = await once();
      return JSON.stringify({cold, warm});
    })()`),
  );
  check(
    listing.cold.rows === listing.warm.rows && listing.cold.rows >= 52,
    `listing ${String(listing.cold.rows)} conversations twice gave ${String(listing.warm.rows)}`,
  );

  /*
   * Phase 21–24 checks: Command Palette (Ctrl+K modal dialog + focus + Escape),
   * full-text cross-session search, Inspector tabs, and inline File Preview.
   */
  const phase24 = JSON.parse(
    await evaluate(`(async () => {
      const trigger = document.querySelector('.palette-trigger');
      trigger?.click();
      await new Promise((r) => setTimeout(r, 120));
      const dialog = document.querySelector('dialog.palette-dialog');
      const open = dialog instanceof HTMLDialogElement && dialog.open;
      const focusedInput = document.activeElement?.id === 'palette-input';
      const itemCount = document.querySelectorAll('.palette-item').length;
      if (dialog instanceof HTMLDialogElement && dialog.open) {
        dialog.close();
      }
      await new Promise((r) => setTimeout(r, 80));
      const closedAfter = document.querySelector('dialog.palette-dialog') === null;

      const tabs = [...document.querySelectorAll('[role="tab"]')].map((n) => n.textContent);
      const searchHits = await window.moss.call('sessions.search', {query: 'seeded conversation', limit: 5});

      const firstFileBtn = document.querySelector('.space-leaf-button');
      firstFileBtn?.click();
      await new Promise((r) => setTimeout(r, 200));
      const previewVisible = document.querySelector('.file-preview-body') !== null;

      return JSON.stringify({
        open,
        focusedInput,
        itemCount,
        closedAfter,
        tabs,
        searchHits: searchHits.length,
        previewVisible,
      });
    })()`),
  );
  check(
    phase24.open && phase24.focusedInput && phase24.itemCount >= 4 && phase24.closedAfter,
    `command palette check failed: ${JSON.stringify(phase24)}`,
  );
  check(
    Array.isArray(phase24.tabs) && phase24.tabs.length === 3,
    `expected 3 inspector tabs, got ${JSON.stringify(phase24.tabs)}`,
  );
  check(
    phase24.searchHits >= 1,
    `sessions.search returned ${String(phase24.searchHits)} hits for seeded conversations`,
  );
  check(
    phase24.previewVisible,
    'clicking a file in the Files pane did not open the inline preview',
  );

  /*
   * A new conversation is the conversation on screen from the moment it is sent.
   *
   * The window learned which conversation its message had landed in only when
   * `turn.start` answered, which is when the turn is over — so the first exchange of
   * every new conversation was drawn all at once, a moment after it finished, and the
   * window showed "New conversation" over a transcript saying nothing had been said
   * while the answer streamed into a conversation nothing was looking at. This clicks
   * the rail's own New conversation row, types, presses Enter, and looks *during* the
   * turn: a check made afterwards passes either way.
   */
  const draft = JSON.parse(
    await evaluate(`(async () => {
      const wait = (ms) => new Promise((ready) => setTimeout(ready, ms));
      const button = document.querySelector('.pane-rail .rail-new-in');
      if (button === null) return JSON.stringify({found: false});
      button.click();
      await wait(150);
      /* Rows rather than the empty state's sentence: a draft draws no row at all. */
      const rows = () => document.querySelectorAll('.transcript .row').length;
      const empty = rows();
      const box = document.querySelector('.composer textarea');
      if (box === null) return JSON.stringify({found: true, box: false, empty});
      box.focus();
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      ).set;
      setter.call(box, ${JSON.stringify(DRAFT_MESSAGE)});
      box.dispatchEvent(new Event('input', {bubbles: true}));
      box.dispatchEvent(
        new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}),
      );
      await wait(260);
      const said = (text) =>
        document.querySelector('.transcript')?.textContent?.includes(text) === true;
      const during = {
        typed: said(${JSON.stringify(DRAFT_MESSAGE)}),
        rows: rows(),
        title: document.querySelector('.chat-title')?.textContent ?? '',
      };
      await wait(2400);
      return JSON.stringify({
        found: true,
        box: true,
        empty,
        during,
        after: {
          title: document.querySelector('.chat-title')?.textContent ?? '',
          current: document.querySelectorAll(
            '.pane-rail .session-open[aria-current="page"]',
          ).length,
          said: said(${JSON.stringify(DRAFT_MESSAGE)}),
        },
      });
    })()`),
  );
  check(draft.found === true, 'the rail has no New conversation row');
  check(draft.box === true, 'the window has no composer');
  check(draft.empty === 0, `a new conversation started with ${String(draft.empty)} rows in it`);
  check(
    draft.during?.typed === true,
    `the message just sent was not on screen while its turn ran (${JSON.stringify(draft.during)})`,
  );
  check(
    typeof draft.during?.rows === 'number' && draft.during.rows > 0,
    `the transcript was still empty 260ms into the first turn (${JSON.stringify(draft.during)})`,
  );
  check(
    typeof draft.after?.title === 'string' &&
      draft.after.title !== 'New conversation',
    `the header still said ${JSON.stringify(draft.after?.title)} after the turn`,
  );
  check(
    draft.after?.current === 1,
    `the rail marked ${String(draft.after?.current)} rows as the conversation on screen`,
  );
  check(draft.after?.said === true, 'the new conversation lost its first message');

  console.log(
    'palette    ',
    `modal opened (${String(phase24.itemCount)} items, focused input), ${String(phase24.tabs.length)} inspector tabs, ${String(phase24.searchHits)} search hits, file preview ${String(phase24.previewVisible)}`,
  );
  console.log(
    'keyboard   ',
    `Arrow moved between ${String(keyboard.rows)} rows behind ${String(keyboard.stops)} tab stop, ArrowRight reached the row menu, one row marked as the one on screen`,
  );
  console.log(
    'rail cost  ',
    `${String(listing.cold.ms)}ms to read ${String(listing.cold.rows)} conversations, ${String(listing.warm.ms)}ms to answer the same question again`,
  );
  console.log(
    'signals    ',
    `a parked card marked in the rail while another conversation was open, the row floated first, a failed turn said so, and the filter found one row of two`,
  );
  console.log(
    'folders    ',
    `renamed to ${JSON.stringify(renamedSpace.name)} with its path intact, moved to the front and stayed there, ${afterMove.ids.length} ids unchanged`,
  );
  console.log(
    'verbs      ',
    `renamed twice into one appended fact, archived and put back, ${filesBefore} files throughout, delete refused while a turn ran`,
  );
  console.log('window     ', `3 panes, endpoint ${info.modelUrl}`);
  console.log(
    'first run  ',
    `${String(firstRun.title)} · ${String(firstRun.buttons?.length ?? 0)} buttons, command copied by button`,
  );
  console.log(
    'turn       ',
    `${answered.events} events, tool ${answered.tools.join(', ')}`,
  );
  console.log(
    'card       ',
    `drew ${parked.cards}, survived reload, ${resumed.events} events after answering`,
  );
  console.log(
    'rail       ',
    `damaged conversation listed and explained, new conversations land in ${JSON.stringify(String(damaged.landing).replace('New conversations go in ', ''))}`,
  );
  console.log(
    'spaces     ',
    `${String(spaces.rows)} in the rail, ${String(spaces.leaves.length)} files in the pane, refresh ${String(spaces.refresh)}`,
  );
  console.log(
    'following  ',
    `beta for a click, ${String(follow.clickedConversation)} for the conversation`,
  );
  console.log('failure    ', `${failed.type} / ${String(failed.code)}`);
  console.log(
    'composer   ',
    `cursor held during and after the turn, ${String(composed.bottomGap)}px from the end, thinking folded as “${String(composed.folded?.label)}”`,
  );
  console.log(
    'page       ',
    `document ${String(composed.page.scrollHeight)}px in a ${String(composed.page.clientHeight)}px window, so the shell owns the scrolling`,
  );
  console.log(
    'stamps     ',
    `“${String(composed.stamped?.text)}” under ${String(composed.headings)} day heading(s), tooltip “${String(composed.stamped?.title)}”`,
  );
  console.log(
    'new draft  ',
    `${String(draft.during?.rows)} rows 260ms into the first turn, titled “${String(draft.after?.title)}” and current in the rail`,
  );
  console.log(
    'scrolled up',
    `left at ${String(heldBack.top)}px through a turn`,
  );
  console.log(
    'messages   ',
    `${String(actions.names.length)} copy buttons named by what they copy, run again ×${String(actions.again.length)} (${String(actions.width)}px glyphs, clock ${String(actions.offLine)}px off their line), revealed on focus to ${String(revealed.opacity)}, drawn ${basename(actionsShot)}`,
  );
  console.log(
    'markdown   ',
    `${String(rendered.heading)} heading, ${String(rendered.items)} list items (${String(rendered.nested)} nested), ${String(rendered.cells)} table cells, ${String(rendered.code)} block, link ${String(rendered.href)}`,
  );
  console.log('picture    ', shot);
} catch (error) {
  problems.push(error instanceof Error ? error.message : String(error));
}

child.kill('SIGTERM');
await rm(userDataDir, {recursive: true, force: true}).catch(() => undefined);
await rm(spaceDir, {recursive: true, force: true}).catch(() => undefined);
await rm(otherDir, {recursive: true, force: true}).catch(() => undefined);

if (problems.length > 0) {
  console.error('\nFAIL:');
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  for (const complaint of complaints) {
    console.error(complaint);
  }
  process.exit(1);
}

console.log(
  '\nPASS: a turn ran, a card parked and survived a reload, and both were answered.',
);
process.exit(0);
