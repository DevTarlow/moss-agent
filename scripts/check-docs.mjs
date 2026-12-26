/**
 * Checks that every backticked repo path in README.md, AGENTS.md, NOTICE, and
 * docs/design-system.md names a tracked file (or a tracked directory). A rename
 * that leaves a stale reference in the prose fails here, including on a
 * docs-only change that the app CI skips.
 */
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const docs = ['README.md', 'AGENTS.md', 'NOTICE', 'docs/design-system.md'];

let tracked;
try {
  tracked = execFileSync('git', ['-C', root, 'ls-files', '-z'], {
    encoding: 'utf8',
  })
    .split('\0')
    .filter((file) => file.length > 0);
} catch (error) {
  console.error(
    `Could not list tracked files with git: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exit(1);
}

const trackedFiles = new Set(tracked);
const trackedDirs = new Set();
const topLevel = new Set();
for (const file of tracked) {
  topLevel.add(file.split('/')[0]);
  let dir = dirname(file);
  while (dir !== '.' && dir.length > 0) {
    trackedDirs.add(dir);
    dir = dirname(dir);
  }
}

/*
 * Build and runtime outputs are mentioned as paths but are intentionally not
 * tracked. Everything else that starts with a tracked top-level entry is a claim
 * about a file in this repository.
 */
const ignoredSegments = new Set([
  'node_modules',
  'dist',
  'release',
  'eval-runs',
  '.pnpm-store',
  '.pnpm-home',
  '.npmcache',
  '.moss-verify',
  '.moss-e2e',
  '.marimo-check',
  '.marimo-e2e-shots',
]);

function isIgnoredSegment(segment) {
  return ignoredSegments.has(segment) || segment.startsWith('.xdg-');
}

function candidate(raw) {
  let token = raw.trim();
  // Allow `path/to/file.ts:12-34` references.
  token = token.replace(/:\d+(?:-\d+)?$/u, '');
  if (token.length === 0 || /\s/u.test(token)) {
    return undefined;
  }
  if (/[<>*?{}[\]|$~]/u.test(token)) {
    return undefined;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(token) || token.startsWith('/')) {
    return undefined;
  }
  if (token.startsWith('./')) {
    token = token.slice(2);
  }
  if (token.endsWith('/')) {
    token = token.slice(0, -1);
  }
  if (token.length === 0) {
    return undefined;
  }
  const segments = token.split('/');
  if (segments.some(isIgnoredSegment)) {
    return undefined;
  }
  if (!topLevel.has(segments[0])) {
    return undefined;
  }
  return token;
}

function existsInRepo(token) {
  const tracked = trackedFiles.has(token) || trackedDirs.has(token);
  return tracked && existsSync(resolve(root, token));
}

let failures = 0;
for (const doc of docs) {
  const lines = readFileSync(resolve(root, doc), 'utf8').split('\n');
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      const token = candidate(match[1]);
      if (token === undefined || existsInRepo(token)) {
        continue;
      }
      console.error(
        `${doc}:${String(index + 1)}: \`${match[1]}\` does not name a tracked repo path.`,
      );
      failures += 1;
    }
  });
}

if (failures > 0) {
  console.error(
    `\n${String(failures)} stale path reference${failures === 1 ? '' : 's'} in docs.`,
  );
  process.exit(1);
}
console.log(`Checked ${docs.join(', ')}: all backticked repo paths exist.`);
