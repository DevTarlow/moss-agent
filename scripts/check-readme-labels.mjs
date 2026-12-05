#!/usr/bin/env node
/**
 * Keeps the guide's quoted UI labels honest.
 *
 * README.md is read as the current state of the app, and a label is a promise:
 * if Settings draws "Read Only" and the guide says "Locked", a reader looks for
 * a control that is not there. The labels are read from the code that draws them
 * rather than copied here, so renaming one turns this check red until the guide
 * is renamed with it.
 *
 * The approval modes are checked the same way: the three labels the composer
 * draws are read from `permission-copy.ts`, and each must be quoted in the
 * guide's approval-mode sentence. A renamed mode is a mode a reader cannot find.
 *
 * It runs in CI on every code change. A prose-only change skips CI, which is
 * fine: it is the code moving that can leave the guide behind.
 */
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

const failures = new Set();

function fail(message) {
  failures.add(message);
}

async function read(path) {
  return await readFile(join(root, path), 'utf8');
}

function normalizeSpace(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function requireMatch(text, pattern, what, file) {
  const match = pattern.exec(text);
  if (match === null) {
    fail(
      `Could not read ${what} from ${file}. This guard anchors on the code ` +
        'that draws it; update the guard with the new shape.',
    );
    return undefined;
  }
  return match[1];
}

const [
  readme,
  documents,
  settings,
  protocol,
  permissionCopy,
  shortcuts,
  companionMenu,
  setup,
  setupServer,
] = await Promise.all([
  read('README.md'),
  read('apps/desktop/src/renderer/components/Documents.tsx'),
  read('apps/desktop/src/renderer/components/Settings.tsx'),
  read('packages/protocol/src/index.ts'),
  read('apps/desktop/src/renderer/permission-copy.ts'),
  read('apps/desktop/src/shared/shortcuts.ts'),
  read('apps/desktop/src/main/companion-menu.ts'),
  read('apps/desktop/src/renderer/components/Setup.tsx'),
  read('apps/desktop/src/renderer/components/SetupModelServer.tsx'),
]);

/* -------------------------------------------------------------------------- */
/* Labels the window draws                                                     */
/* -------------------------------------------------------------------------- */

/*
 * "Keep this chat" in the drawer. The button's text is read from the markup
 * around the handler, so a rename cannot leave the guide pointing at a button
 * nobody can find.
 */
const drawerHandler = documents.search(/beginNaming\([^)]*'chat'[^)]*\)/);
let drawerTitle;
if (drawerHandler < 0) {
  fail(
    "Could not find the drawer's save-chat call in Documents.tsx. This guard " +
      'reads the button label from beginNaming(... chat); update the guard if ' +
      'the call moved.',
  );
} else {
  const buttonEnd = documents.indexOf('</button>', drawerHandler);
  const tagEnd = documents.lastIndexOf('>', buttonEnd);
  if (buttonEnd < 0 || tagEnd < drawerHandler) {
    fail(
      "Could not read the drawer's save-chat button in Documents.tsx. This " +
        'guard reads the label from the button around beginNaming(... chat); ' +
        'update the guard if the button moved.',
    );
  } else {
    drawerTitle = normalizeSpace(documents.slice(tagEnd + 1, buttonEnd));
  }
}
const readmeDrawer = requireMatch(
  readme,
  /\*\*([^*]+)\*\* in the drawer writes the conversation/,
  'the sentence naming the drawer button',
  'README.md',
);
if (
  drawerTitle !== undefined &&
  readmeDrawer !== undefined &&
  drawerTitle !== readmeDrawer
) {
  fail(
    `The drawer button says “${drawerTitle}”, but README.md says ` +
      `“${readmeDrawer}”. Rename it in the guide.`,
  );
}

const commandsAt = protocol.indexOf('export const COMMANDS');
const learnAt = protocol.indexOf('\n  learn: {', commandsAt);
const learnEnd = protocol.indexOf('\n  },', learnAt);
const learnBlock =
  learnAt < 0 || learnEnd < learnAt ? '' : protocol.slice(learnAt, learnEnd);
const commandTitle = requireMatch(
  learnBlock,
  /label:\s*'([^']+)'/,
  "the Learn command's label",
  'packages/protocol/src/index.ts',
);
if (commandTitle !== undefined && !readme.includes(`**${commandTitle}**`)) {
  fail(
    `The Learn command is labelled “${commandTitle}”, but README.md does not ` +
      'quote that label. Name the control the person can actually choose.',
  );
}

/* -------------------------------------------------------------------------- */
/* The cards on the one settings screen                                        */
/* -------------------------------------------------------------------------- */

/*
 * The five areas and the footer, read from the component that draws them. A
 * renamed card is a section of the guide nobody can find on the screen, so the
 * title in README must be the title in Settings.
 */
const areaTitles = [
  ...settings.matchAll(/<SettingsArea\s+title="([^"]+)"/gu),
].map((match) => match[1]);
if (areaTitles.length < 6) {
  fail(
    `Read ${String(areaTitles.length)} settings areas from Settings.tsx; the one ` +
      'screen has five areas and an Appearance & About footer. Update the guard ' +
      'with the new shape.',
  );
}
for (const title of areaTitles) {
  if (!readme.includes(`**${title}**`)) {
    fail(
      `The Settings area “${title}” is not quoted in bold in README.md. Name the ` +
        'screen the reader will see.',
    );
  }
}

/* -------------------------------------------------------------------------- */
/* The shortcuts and the moss's menu                                           */
/* -------------------------------------------------------------------------- */

/*
 * A shortcut the guide prints has to be the accelerator the process registers:
 * a key combination that is one character wrong is a control that does nothing.
 */
const accelerators = [
  ...shortcuts.matchAll(/:\s*'([^']*CommandOrControl[^']*)'/gu),
].map((match) => match[1]);
if (accelerators.length < 2) {
  fail(
    'Could not read the two shortcuts from shared/shortcuts.ts. Update the guard ' +
      'with the new shape.',
  );
}
for (const accelerator of accelerators) {
  /*
   * The guide prints the shortcut a person reads on their keyboard (`Ctrl+…`),
   * not Electron's accelerator spelling, so the comparison is the same
   * combination in its everyday form.
   */
  const printed = accelerator.replace(/^CommandOrControl/u, 'Ctrl');
  if (!readme.includes(printed)) {
    fail(
      `The shortcut “${accelerator}” is registered but README.md does not print ` +
        `“${printed}”.`,
    );
  }
}

/*
 * And the moss menu's items are named in the guide, because that menu is the
 * companion-first way into every control when no window is up. The toggle's two
 * labels are both checked: the menu says what pressing it will do, and the guide
 * has to print the words a person sees whichever state the moss is in.
 */
for (const label of [
  'Show Marimo',
  'Hide Marimo',
  'Switch Folder (Space)…',
  'Search Memory & Files',
  'Settings…',
  'Start at login',
]) {
  if (!companionMenu.includes(`'${label}'`)) {
    fail(
      `The moss menu no longer offers “${label}”. Update the guard and the guide.`,
    );
  } else if (!readme.includes(`**${label}**`)) {
    fail(`The moss menu offers “${label}”, but README.md does not name it.`);
  }
}

/* The first run's own labels, read from the flow that draws them. */
for (const label of ['Choose a folder…', 'Start chatting', 'Set this up later']) {
  if (!setup.includes(label) && !setupServer.includes(label)) {
    fail(`The first run no longer draws “${label}”. Update the guide.`);
  } else if (!readme.includes(`**${label}**`)) {
    fail(`The first run draws “${label}”, but README.md does not quote it.`);
  }
}

/* -------------------------------------------------------------------------- */
/* The approval modes                                                          */
/* -------------------------------------------------------------------------- */

const labelsAt = permissionCopy.indexOf('export const PERMISSION_LABELS');
const labelsEnd = permissionCopy.indexOf('};', labelsAt);
const labelsBlock =
  labelsAt < 0 || labelsEnd < labelsAt
    ? ''
    : permissionCopy.slice(labelsAt, labelsEnd);
const permissionLabels = [
  ...labelsBlock.matchAll(/^\s*'[a-z-]+':\s*'([^']+)'/gm),
].map((match) => match[1]);
if (permissionLabels.length === 0) {
  fail(
    'Could not read PERMISSION_LABELS from permission-copy.ts. This guard ' +
      'reads the labels from the file that draws them; update the guard with ' +
      'the new shape.',
  );
}

/*
 * Both README bullets name the three modes, and both are read by a person
 * deciding what a chat will do. Checking only the first would let a rename
 * leave the other sentence pointing at a label the window no longer draws.
 */
for (const [marker, what] of [
  ['**Approval modes:**', 'approval-mode bullet'],
  ['**Approvals:**', 'approvals bullet'],
]) {
  const at = readme.indexOf(marker);
  if (at < 0) {
    fail(
      `README.md no longer has the ${what}. The guard reads the approval ` +
        'modes it names from permission-copy.ts.',
    );
    continue;
  }
  const end = readme.indexOf('\n', at);
  const sentence = normalizeSpace(readme.slice(at, end < 0 ? undefined : end));
  for (const label of permissionLabels) {
    if (!sentence.includes(`**${label}**`)) {
      fail(
        `The approval mode is labelled “${label}”, but README.md's ${what} ` +
          'does not quote it in bold. Rename it in the guide.',
      );
    }
  }
}

if (failures.size > 0) {
  console.error('README.md and the window disagree:');
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  console.error(
    '\nA label the guide quotes moved. Update README.md in the same change.',
  );
  process.exitCode = 1;
} else {
  console.log('README UI labels match the code.');
}
