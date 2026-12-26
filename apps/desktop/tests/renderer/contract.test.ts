/**
 * The two halves of the app, named the same way.
 *
 * The window reaches the backend through one string per call and reads one string per
 * event, and neither of those strings is checked by the compiler on the other side of the
 * process boundary: a handler renamed in `lib.rs` leaves the window calling a command that
 * does not exist, which fails at the moment a person clicks something and looks like that
 * click being broken. During the Tauri migration this class of bug had no test at all —
 * the Electron build proved it by booting a window, and the boot was deleted with Electron.
 *
 * So this reads the Rust sources as text and asserts what the two halves agree on. It is a
 * test about names rather than behaviour, which is exactly what a rename can break.
 */
import {readdirSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {describe, expect, it} from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', '..', '..');
const read = (relative: string): string =>
  readFileSync(join(repo, relative), 'utf8');

const libRs = read('apps/desktop/src-tauri/src/lib.rs');
const protocolRs = read('apps/desktop/src-tauri/src/protocol.rs');
const stateRs = read('apps/desktop/src-tauri/src/state.rs');
const bridgeTs = read('apps/desktop/src/renderer/tauri.ts');
const eventsTs = read('apps/desktop/src/renderer/events.ts');
const protocolTs = read('packages/core/src/protocol.ts');

/** The snake_case form Rust uses, from the camelCase form the window writes. */
function snake(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/** The camelCase form the window writes, from the snake_case form Rust uses. */
function camel(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_, letter: string) =>
    letter.toUpperCase(),
  );
}

/** The command names `generate_handler!` registers. */
function rustCommands(): string[] {
  const block = /generate_handler!\[([\s\S]*?)\]/.exec(libRs)?.[1] ?? '';
  return block
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && !name.startsWith('//'))
    .sort();
}

/** The command names the window can ask for. */
function windowCommands(): string[] {
  const block =
    /const COMMAND_MAP[^{]*{([\s\S]*?)\n};/.exec(bridgeTs)?.[1] ?? '';
  return [...block.matchAll(/:\s*'([a-z0-9_]+)'/g)]
    .map((m) => m[1] as string)
    .sort();
}

interface RustVariant {
  tag: string;
  fields: string[];
}

/** One enum's variants: their `#[serde(rename)]` tag and their field names, camelCased. */
function rustEnum(name: string, source: string): RustVariant[] {
  const head = source.indexOf(`pub enum ${name} {`);
  expect(head, `pub enum ${name} is not in the Rust source`).toBeGreaterThan(
    -1,
  );
  const body = source.slice(head + `pub enum ${name} {`.length);
  const end = body.search(/\n}/);
  const variants: RustVariant[] = [];
  let tag: string | undefined;
  let fields: string[] | undefined;
  const push = (): void => {
    if (tag !== undefined) {
      variants.push({tag, fields: fields ?? []});
    }
    tag = undefined;
    fields = undefined;
  };
  const fieldNames = (text: string): string[] =>
    text
      .split(',')
      .map((part) => /^\s*([a-z][a-z0-9_]*)\s*:/.exec(part)?.[1])
      .filter((field): field is string => field !== undefined)
      .map(camel);

  for (const line of body.slice(0, end).split('\n')) {
    const renamed = /#\[serde\(rename = "([^"]+)"/.exec(line);
    if (renamed !== null) {
      tag = renamed[1] as string;
      continue;
    }
    /* A variant whose body fits on one line: `TurnEvent { session_id: String },`. */
    const inline = /^\s{4}(\w+)\s*\{\s*(.*?)\s*\},?\s*$/.exec(line);
    if (inline !== null) {
      fields = fieldNames(inline[2] as string);
      push();
      continue;
    }
    /* A unit variant: `Normal,`. */
    const unit = /^\s{4}(\w+)\s*,?\s*$/.exec(line);
    if (unit !== null && tag !== undefined) {
      fields = [];
      push();
      continue;
    }
    /* A variant opening a block, whose fields follow on their own lines. */
    const opened = /^\s{4}(\w+)\s*\{\s*$/.exec(line);
    if (opened !== null) {
      fields = [];
      continue;
    }
    const field = /^\s{8}([a-z][a-z0-9_]*):\s/.exec(line);
    if (field !== null && fields !== undefined) {
      fields.push(camel(field[1] as string));
      continue;
    }
    if (/^\s{4}\},?\s*$/.test(line) && fields !== undefined) {
      push();
    }
  }
  return variants.sort((a, b) => a.tag.localeCompare(b.tag));
}

interface WindowVariant {
  tag: string;
  fields: string[];
}

/** `AgentUiEvent`, as the window declares it: a union of `{type, ...}` members. */
function windowUiEvents(): WindowVariant[] {
  const head = protocolTs.indexOf('export type AgentUiEvent =');
  expect(head, 'AgentUiEvent is not in the window protocol').toBeGreaterThan(
    -1,
  );
  const rest = protocolTs.slice(head);
  /* The union ends at the first `;` that closes it, outside any braces. */
  let depth = 0;
  let end = rest.length;
  for (let i = 0; i < rest.length; i += 1) {
    const char = rest[i];
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (char === ';' && depth === 0) {
      end = i;
      break;
    }
  }
  const body = rest.slice(0, end);
  const members: string[] = [];
  let current = '';
  depth = 0;
  for (const char of body) {
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (char === '|' && depth === 0) {
      members.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  members.push(current);
  return members
    .map((member) => member.trim())
    .filter((member) => member.startsWith('{'))
    .map((member) => {
      const tag = /type:\s*'([^']+)'/.exec(member)?.[1] ?? '';
      const fields = [...member.matchAll(/(\w+)\??:/g)]
        .map((m) => m[1] as string)
        .filter((field) => field !== 'type')
        .sort();
      return {tag, fields};
    })
    .sort((a, b) => a.tag.localeCompare(b.tag));
}

/** The stored-log event tags the shared protocol type declares. */
function coreEventTags(): string[] {
  const head = protocolTs.indexOf('export type SessionEvent =');
  expect(head, 'SessionEvent is not in the shared protocol').toBeGreaterThan(
    -1,
  );
  const rest = protocolTs.slice(head);
  const end = rest.indexOf('export type SessionEventType');
  const body = end === -1 ? rest : rest.slice(0, end);
  return [...body.matchAll(/type:\s*'([^']+)'/g)]
    .map((m) => m[1] as string)
    .sort();
}

describe('the window and the backend agree on what they call each other', () => {
  it('registers every command the window names, and nothing the window cannot name', () => {
    const registered = rustCommands();
    const named = windowCommands();
    expect(named.length).toBeGreaterThan(40);
    expect(named).toEqual(registered);
  });

  it('keeps the snake_case Rust names reachable from the camelCase window names', () => {
    /* The map is hand-written, so this is the rule it has to follow: `turn.start` is
     * `turn_start`, and a method that does not follow it cannot be found by name. */
    const pairs = /\s*'([a-zA-Z.]+)':\s*'([a-z0-9_]+)'/g;
    const block =
      /const COMMAND_MAP[^{]*{([\s\S]*?)\n};/.exec(bridgeTs)?.[1] ?? '';
    for (const [, method, command] of block.matchAll(pairs)) {
      expect(
        command,
        `the command for ${method} does not follow the naming rule`,
      ).toBe(snake((method as string).replaceAll('.', '_')));
    }
  });

  it('listens for the same event channel the backend emits on', () => {
    const listened = [...eventsTs.matchAll(/listen<[^>]*>\('([^']+)'/g)].map(
      (m) => m[1],
    );
    expect(listened).toEqual(['moss://event']);
    const emitted = new Set(
      [...`${libRs}\n${stateRs}`.matchAll(/emit\(\s*"([^"]+)"/g)].map(
        (m) => m[1],
      ),
    );
    expect([...emitted]).toEqual(['moss://event']);
  });

  it('sends the same UI events the window declares, with the same fields', () => {
    const rust = rustEnum('AgentUiEvent', protocolRs);
    const window = windowUiEvents();
    expect(rust.map((v) => v.tag)).toEqual(window.map((v) => v.tag));
    for (const [index, variant] of rust.entries()) {
      const declared = window[index] as WindowVariant;
      /* Order is not part of an object's shape, and neither is the order the two files
       * happen to write their fields in. */
      expect(
        [...variant.fields].sort(),
        `the window reads different fields from ${variant.tag}`,
      ).toEqual([...declared.fields].sort());
    }
  });

  it('stores the same conversation events the Rust log parses', () => {
    const rust = rustEnum('SessionEvent', protocolRs).map((v) => v.tag);
    expect(rust).toEqual(coreEventTags());
  });

  it('keeps the window on shared types and pane math, never the old harness', () => {
    const rendererDir = join(repo, 'apps', 'desktop', 'src', 'renderer');
    const files = readdirSync(rendererDir, {recursive: true}).filter((name) =>
      /\.(ts|tsx)$/.test(String(name)),
    );
    for (const name of files) {
      const source = readFileSync(join(rendererDir, String(name)), 'utf8');
      for (const [statement] of source.matchAll(
        /import\s+[^;]*?\s+from\s+['"]@moss\/core['"];/g,
      )) {
        expect(
          statement,
          `${String(name)} value-imports the old core harness`,
        ).toMatch(/^import\s+type\s/);
      }
      expect(
        source,
        `${String(name)} dynamically imports @moss/core`,
      ).not.toMatch(/import\(\s*['"]@moss\/core['"]\s*\)/);
    }
  });

  it('routes every Tauri invoke call through src/renderer/tauri.ts (Invariant 11)', () => {
    const rendererDir = join(repo, 'apps', 'desktop', 'src', 'renderer');
    const files = readdirSync(rendererDir, {recursive: true}).filter((name) =>
      /\.(ts|tsx)$/.test(String(name)),
    );
    for (const name of files) {
      const rel = String(name).replace(/\\/g, '/');
      if (rel === 'tauri.ts') {
        continue;
      }
      const source = readFileSync(join(rendererDir, String(name)), 'utf8');
      expect(
        source,
        `${rel} calls invoke() directly instead of going through tauri.ts`,
      ).not.toMatch(/\binvoke\s*(?:<[^>]*>)?\s*\(/);
      expect(
        source,
        `${rel} imports from @tauri-apps/api/core directly`,
      ).not.toMatch(/@tauri-apps\/api\/core/);
    }
  });
});
