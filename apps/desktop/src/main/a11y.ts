/**
 * The accessibility tree: what a desktop app has on screen, by name.
 *
 * The pixel driver in `computer.ts` is the fallback of last resort — it cannot
 * say what it clicked and a model asked to "open the third tab" has to guess at
 * coordinates. Linux exposes the same information the screen reader uses, and
 * reading it is a name and a role rather than a guess.
 *
 * **It shells out to `pyatspi`, not to raw D-Bus.** The accessibility bus needs a
 * second connection and one call per property per node; a recursive walk as
 * `gdbus` spawns would take seconds and time out on a real desktop. `pyatspi` is
 * the standard client library, it is one process, and its absence is a sentence
 * the card can say — the same arrangement `xdotool` already has for input.
 *
 * **The parse is not here.** `normaliseTree` is pure and fixture-tested in
 * `tests/a11y.test.ts`, because the shape of what `pyatspi` reports is the part
 * that cannot be verified without a live session, and a pure function is the only
 * part of it that can be proved.
 */
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';

import type {A11yNode, A11yPort, A11yRead} from '@marimo/agent';

/** How long one read or click may take. A walk of a busy desktop is slow. */
const TIMEOUT_MS = 12_000;

/**
 * The walk, as a script with no arguments.
 *
 * Depth and breadth are capped: a browser with twenty tabs and a menu open is
 * thousands of nodes, and a model does not need the menu's ninth checkbox. What
 * is cut is reported as cut, so the tree never claims to be complete.
 */
const READ_SCRIPT = `
import json
import pyatspi

MAX_DEPTH = 5
MAX_CHILDREN = 40
MAX_NODES = 800
count = [0]

def node(n, depth):
    if count[0] >= MAX_NODES:
        return None
    count[0] += 1
    try:
        name = n.name or ''
    except Exception:
        name = ''
    try:
        role = n.getRoleName()
    except Exception:
        role = ''
    try:
        path = n.path
    except Exception:
        path = ''
    kids = []
    if depth > 0:
        try:
            total = n.childCount
        except Exception:
            total = 0
        for i in range(min(total, MAX_CHILDREN)):
            try:
                child = node(n[i], depth - 1)
            except Exception:
                child = None
            if child is not None:
                kids.append(child)
    return {'role': role, 'name': name, 'path': path, 'children': kids}

desktop = pyatspi.Registry.getDesktop(0)
apps = []
for application in desktop:
    if application is None:
        continue
    walked = node(application, MAX_DEPTH)
    if walked is not None:
        apps.append(walked)
    if count[0] >= MAX_NODES:
        break
print(json.dumps({'nodes': apps, 'truncated': count[0] >= MAX_NODES}))
`;

/** One node of the tree, as the tool reads it. */
export type {A11yNode} from '@marimo/agent';

/**
 * `pyatspi`'s JSON, reduced to the four fields a model can use.
 *
 * Defensive on purpose: this is data from another process and a version of a
 * library nobody here controls. A node with no role and no name is dropped —
 * it is a container the person cannot see — and the cap is applied again here so
 * a script that reported more than it promised cannot flood the context.
 */
export function normaliseTree(input: unknown): {
  apps: A11yNode[];
  truncated: boolean;
} {
  const record = isRecord(input) ? input : {};
  const raw = Array.isArray(record['nodes']) ? record['nodes'] : [];
  const apps: A11yNode[] = [];
  for (const entry of raw) {
    const node = normaliseNode(entry, 0);
    if (node !== null) {
      apps.push(node);
    }
  }
  return {apps, truncated: record['truncated'] === true};
}

function normaliseNode(input: unknown, depth: number): A11yNode | null {
  if (!isRecord(input) || depth > 6) {
    return null;
  }
  const role = typeof input['role'] === 'string' ? input['role'].trim() : '';
  const name = typeof input['name'] === 'string' ? input['name'].trim() : '';
  const path = typeof input['path'] === 'string' ? input['path'].trim() : '';
  const children: A11yNode[] = [];
  const raw = Array.isArray(input['children']) ? input['children'] : [];
  for (const child of raw) {
    const made = normaliseNode(child, depth + 1);
    if (made !== null) {
      children.push(made);
    }
  }
  /*
   * Nothing to say and nothing to click is a layout box, not a control. Keeping
   * it would be the whole point of the tool lost in indentation.
   */
  if (role.length === 0 && name.length === 0 && children.length === 0) {
    return null;
  }
  return {role: role.length === 0 ? 'unknown' : role, name, path, children};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * What to install and turn on, in the words of the person's own distribution.
 *
 * The failure this replaces was one machine's answer: a Fedora or Arch user was
 * told to run `sudo apt install`. AT-SPI is the same bus everywhere and the
 * package name is the only thing that moves, so the sentence reads
 * `/etc/os-release` — the file every Linux distribution writes — and names the
 * command that applies. A non-Linux machine gets the truth: this build reads
 * Linux's tree, and the screen tools are the fallback there.
 */
export function screenTreeInstallHint(
  platform: NodeJS.Platform,
  osRelease: string,
): string {
  if (platform !== 'linux') {
    return (
      'The screen tree reads Linux desktops through AT-SPI in this build; on ' +
      'macOS and Windows the screen tools are the fallback. Turn accessibility ' +
      'on for the app you mean first.'
    );
  }
  const fields = parseOsRelease(osRelease);
  const family = `${fields['ID'] ?? ''} ${fields['ID_LIKE'] ?? ''}`.toLowerCase();
  let command = 'install the python3-pyatspi package';
  if (/\b(debian|ubuntu|linuxmint|pop)\b/u.test(family)) {
    command = 'sudo apt install python3-pyatspi';
  } else if (/\b(fedora|rhel|centos)\b/u.test(family)) {
    command = 'sudo dnf install python3-pyatspi';
  } else if (/\b(arch|manjaro|endeavouros)\b/u.test(family)) {
    command = 'sudo pacman -S python-pyatspi';
  } else if (/\b(opensuse|suse|sles)\b/u.test(family)) {
    command = 'sudo zypper install python3-pyatspi';
  }
  return (
    `The screen tree needs Python 3 and the AT-SPI bindings (${command}), and ` +
    'accessibility turned on in your desktop’s settings. Turn it on for the ' +
    'app you mean; on GNOME it is Settings → Accessibility, or ' +
    '`gsettings set org.gnome.desktop.interface toolkit-accessibility true`.'
  );
}

/** The `KEY=value` lines of `/etc/os-release`, with quotes stripped. */
function parseOsRelease(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Z_]+)=(.*)$/u.exec(line.trim());
    if (match === null || match[1] === undefined || match[2] === undefined) {
      continue;
    }
    fields[match[1]] = match[2].replace(/^["']|["']$/gu, '');
  }
  return fields;
}

/**
 * The adapter: `pyatspi` behind the port the tool reads.
 *
 * `probe()` is separate from the first read so the Settings card can say whether
 * this machine has a tree at all without walking one.
 */
export class DesktopA11y implements A11yPort {
  private available: boolean | undefined;

  async probe(): Promise<{available: boolean; detail: string}> {
    if (process.platform !== 'linux') {
      return {
        available: false,
        detail: screenTreeInstallHint(process.platform, ''),
      };
    }
    if (this.available === true) {
      return {available: true, detail: 'The accessibility tree is readable.'};
    }
    const result = await run([
      '-c',
      'import pyatspi; print("ok")',
    ]).catch(() => undefined);
    this.available = result !== undefined && result.stdout.trim() === 'ok';
    if (this.available) {
      return {available: true, detail: 'The accessibility tree is readable.'};
    }
    const osRelease = await readFile('/etc/os-release', 'utf8').catch(
      () => '',
    );
    return {
      available: false,
      detail: `This machine has no accessibility tree to read. ${screenTreeInstallHint(
        process.platform,
        osRelease,
      )} Until then, the screen tools are the fallback.`,
    };
  }

  async read(): Promise<A11yRead> {
    const ready = await this.probe();
    if (!ready.available) {
      return {ok: false, text: ready.detail};
    }
    try {
      const result = await run(['-c', READ_SCRIPT]);
      const parsed: unknown = JSON.parse(result.stdout);
      const {apps, truncated} = normaliseTree(parsed);
      if (apps.length === 0) {
        return {
          ok: false,
          text:
            'The accessibility tree is empty. Accessibility may be off for the ' +
            'app you mean, or nothing has focus.',
        };
      }
      return {ok: true, apps, truncated};
    } catch (error) {
      return {
        ok: false,
        text: `The accessibility tree could not be read: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  async click(target: {path?: string; name?: string}): Promise<{
    ok: boolean;
    text: string;
  }> {
    const ready = await this.probe();
    if (!ready.available) {
      return {ok: false, text: ready.detail};
    }
    const script = target.path === undefined ? CLICK_BY_NAME : CLICK_BY_PATH;
    const args =
      target.path === undefined
        ? ['-c', script, target.name ?? '']
        : ['-c', script, target.path];
    try {
      const result = await run(args);
      const parsed = JSON.parse(result.stdout) as {ok?: unknown; text?: unknown};
      return {
        ok: parsed.ok === true,
        text:
          typeof parsed.text === 'string' ? parsed.text : 'The click was refused.',
      };
    } catch (error) {
      return {
        ok: false,
        text: `The click could not be made: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }
}

/** A click on the first node whose accessible name matches, at a shallow depth. */
const CLICK_BY_NAME = `
import json
import sys
import pyatspi

wanted = sys.argv[1].strip().lower()
found = [None]

def walk(n, depth):
    if found[0] is not None or depth < 0:
        return
    try:
        name = (n.name or '').strip().lower()
    except Exception:
        name = ''
    if wanted and name == wanted:
        found[0] = n
        return
    try:
        total = n.childCount
    except Exception:
        total = 0
    for i in range(min(total, 40)):
        try:
            walk(n[i], depth - 1)
        except Exception:
            continue

for application in pyatspi.Registry.getDesktop(0):
    if application is not None:
        walk(application, 6)
    if found[0] is not None:
        break

if found[0] is None:
    print(json.dumps({'ok': False, 'text': 'Nothing on screen is called that.'}))
else:
    try:
        action = found[0].queryAction()
        if action is None or action.nActions == 0:
            print(json.dumps({'ok': False, 'text': 'That thing cannot be clicked.'}))
        else:
            action.doAction(0)
            print(json.dumps({'ok': True, 'text': 'Clicked ' + sys.argv[1] + '.'}))
    except Exception as error:
        print(json.dumps({'ok': False, 'text': 'The click failed: ' + str(error)}))
`;

/** A click on one exact object path, for a node the model just read. */
const CLICK_BY_PATH = `
import json
import sys
import pyatspi

wanted = sys.argv[1]
found = [None]

def walk(n, depth):
    if found[0] is not None or depth < 0:
        return
    try:
        path = n.path
    except Exception:
        path = ''
    if path == wanted:
        found[0] = n
        return
    try:
        total = n.childCount
    except Exception:
        total = 0
    for i in range(min(total, 40)):
        try:
            walk(n[i], depth - 1)
        except Exception:
            continue

for application in pyatspi.Registry.getDesktop(0):
    if application is not None:
        walk(application, 6)
    if found[0] is not None:
        break

if found[0] is None:
    print(json.dumps({'ok': False, 'text': 'That part of the screen is gone.'}))
else:
    try:
        action = found[0].queryAction()
        if action is None or action.nActions == 0:
            print(json.dumps({'ok': False, 'text': 'That thing cannot be clicked.'}))
        else:
            action.doAction(0)
            print(json.dumps({'ok': True, 'text': 'Clicked it.'}))
    except Exception as error:
        print(json.dumps({'ok': False, 'text': 'The click failed: ' + str(error)}))
`;

/** One `python3` call, no shell, bounded, and never inheriting the app's stdio. */
function run(args: string[]): Promise<{stdout: string; stderr: string}> {
  return new Promise((resolve, reject) => {
    execFile(
      'python3',
      args,
      {timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024},
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(
            new Error(
              stderr.trim().length > 0
                ? stderr.trim().slice(0, 300)
                : error.message,
            ),
          );
          return;
        }
        resolve({stdout, stderr});
      },
    );
  });
}
