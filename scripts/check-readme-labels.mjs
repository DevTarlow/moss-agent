#!/usr/bin/env node
/**
 * Keeps the guide's quoted UI labels and its account of a harness restore
 * honest.
 *
 * README.md is read as the current state of the app, and a label is a promise:
 * if Settings draws "Learning" and the guide says "Growth", a reader looks for
 * a card that is not there. The labels are read from the code that draws them
 * rather than copied here, so renaming one turns this check red until the
 * guide is renamed with it.
 *
 * The Harness card's restore sentence is checked the same way, and as a set of
 * fields: "The Space, the icon, memory and the model endpoint are left alone"
 * and "It leaves the model endpoint, the Space, the icon and memory alone" are
 * the same promise in a different order, and both must name the same things.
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

/**
 * The things a sentence lists, as a set: "the Space, the icon and memory"
 * equals "memory, the icon and the Space". Order and the article are prose,
 * the fields are the promise.
 */
function listSet(text) {
  return new Set(
    normalizeSpace(text)
      .replace(/^(?:this bot['’]s|the bot['’]s)\s+/i, '')
      .split(/\s*,\s*|\s+and\s+/i)
      .map((item) =>
        item
          .replace(/^the\s+/i, '')
          .replace(/^along with\s+/i, '')
          .replace(/\.$/, '')
          .trim()
          .toLowerCase(),
      )
      .filter((item) => item.length > 0),
  );
}

function sameSet(left, right) {
  return left.size === right.size && [...left].every((item) => right.has(item));
}

function describe(set) {
  return [...set].join(', ');
}

const [readme, learning, settings, documents, protocol] = await Promise.all([
  read('README.md'),
  read('apps/desktop/src/renderer/components/Learning.tsx'),
  read('apps/desktop/src/renderer/components/Settings.tsx'),
  read('apps/desktop/src/renderer/components/Documents.tsx'),
  read('packages/protocol/src/index.ts'),
]);

/* -------------------------------------------------------------------------- */
/* Labels the window draws                                                     */
/* -------------------------------------------------------------------------- */

const learningTitle = requireMatch(
  learning,
  /<SettingsSection title="([^"]+)"/,
  'the Learning card title',
  'Learning.tsx',
);
const readmeLearning = [
  ...readme.matchAll(/request waits in \*\*([^*]+)\*\*/g),
].map((match) => match[1]);
if (readmeLearning.length === 0) {
  fail(
    'README.md no longer says where a request waits. The guard reads the ' +
      "Learning card's title from the code that draws it.",
  );
}
for (const label of readmeLearning) {
  if (learningTitle !== undefined && label !== learningTitle) {
    fail(
      `The Learning card is titled “${learningTitle}”, but README.md says ` +
        `“${label}” where a request waits. Rename it in the guide.`,
    );
  }
}

const harnessAt = settings.indexOf('<HarnessCard');
let harnessTitle;
if (harnessAt < 0) {
  fail(
    'Could not find <HarnessCard> in Settings.tsx. This guard reads the card ' +
      'title from the section that draws it; update the guard if the card moved.',
  );
} else {
  const sectionAt = settings.lastIndexOf('<SettingsSection title="', harnessAt);
  const sectionEnd = settings.indexOf('</SettingsSection>', sectionAt);
  if (sectionAt < 0 || sectionEnd < harnessAt) {
    fail(
      'Could not read the Settings section around <HarnessCard>. This guard ' +
        'anchors on the section that draws the card; update the guard if the ' +
        'card moved.',
    );
  } else {
    const titleAt = sectionAt + '<SettingsSection title="'.length;
    harnessTitle = settings.slice(titleAt, settings.indexOf('"', titleAt));
  }
}
const readmeHarness = [
  ...readme.matchAll(/Settings → \*\*([^*]+)\*\*, the bot's history card/g),
  ...readme.matchAll(/The bot's history card, \*\*([^*]+)\*\*/g),
].map((match) => match[1]);
if (readmeHarness.length === 0) {
  fail(
    "README.md no longer names the bot's history card. The guard reads the " +
      "Harness card's title from the section that draws it.",
  );
}
for (const label of readmeHarness) {
  if (harnessTitle !== undefined && label !== harnessTitle) {
    fail(
      `The Harness card is titled “${harnessTitle}”, but README.md says ` +
        `“${label}”. Rename it in the guide.`,
    );
  }
}

const saveChatAt = documents.search(/beginNaming\([^)]*'chat'[^)]*\)/);
let drawerTitle;
if (saveChatAt < 0) {
  fail(
    "Could not find the drawer's save-chat call in Documents.tsx. This guard " +
      'reads the button label from beginNaming(... chat); update the guard if ' +
      'the call moved.',
  );
} else {
  const buttonEnd = documents.indexOf('</button>', saveChatAt);
  const tagEnd = documents.lastIndexOf('>', buttonEnd);
  if (buttonEnd < 0 || tagEnd < saveChatAt) {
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
/* What a harness restore changes                                              */
/* -------------------------------------------------------------------------- */

const cardRestore =
  /Restoring puts back (.+?)\. The (.+?) are left alone\./s.exec(settings);
if (cardRestore === null) {
  fail(
    "Could not read the Harness card's restore sentence from Settings.tsx. " +
      'This guard compares its two lists with README.md; update the guard with ' +
      'the new shape.',
  );
} else {
  const restored = listSet(cardRestore[1]);
  const left = listSet(cardRestore[2]);

  const readmeRestored = [
    ...readme.matchAll(
      /restores? an earlier version of (?:its|the bot['’]s) (.+?)\./gs,
    ),
  ];
  const readmeLeft = [...readme.matchAll(/It leaves (.+?) alone\./gs)];

  if (readmeRestored.length === 0) {
    fail(
      'README.md no longer says what a harness restore puts back. The guard ' +
        "compares that list with the Harness card's sentence.",
    );
  }
  if (readmeLeft.length === 0) {
    fail(
      'README.md no longer says what a harness restore leaves alone. The ' +
        "guard compares that list with the Harness card's sentence.",
    );
  }

  for (const match of readmeRestored) {
    const said = listSet(match[1]);
    if (!sameSet(said, restored)) {
      fail(
        `README.md says a restore puts back ${describe(said)}, but the Harness ` +
          `card says ${describe(restored)}. Make the two lists agree.`,
      );
    }
  }
  for (const match of readmeLeft) {
    const said = listSet(match[1]);
    if (!sameSet(said, left)) {
      fail(
        `README.md says a restore leaves ${describe(said)} alone, but the ` +
          `Harness card says ${describe(left)}. Make the two lists agree.`,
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
    '\nA label the guide quotes, or the Harness restore sentence, moved. ' +
      'Update README.md in the same change.',
  );
  process.exitCode = 1;
} else {
  console.log('README UI labels and restore wording match the code.');
}
