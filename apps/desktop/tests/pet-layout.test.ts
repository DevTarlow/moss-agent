/**
 * The order of the three things in the companion window, and the controls that
 * make it the app.
 *
 * Answers, then the moss, then the status pills, then the bar — and this exists
 * because the *brief* is exactly that and the failure is silent: every other
 * test in this app passes with the bar back above the moss, and the only symptom
 * is a bar sitting between the user and the answer they are waiting for.
 *
 * Asserted against the rendered source rather than a rendered DOM, like
 * `preload-channels.test.ts` and for the same reason: this package has no DOM
 * test environment, and the thing being protected is the structure of one
 * function. A jsdom dependency for a single order check would be a second
 * renderer to keep in step with the first.
 */
import {readFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {describe, expect, it} from 'vitest';

const appRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const pet = join(appRoot, 'src', 'renderer', 'Pet.tsx');
const companionCss = join(
  appRoot,
  'src',
  'renderer',
  'styles',
  'companion.css',
);

async function source(): Promise<string> {
  return await readFile(pet, 'utf8');
}

/** One rule from the companion's stylesheet, without its selector. */
async function cssRule(selector: string): Promise<string> {
  const css = await readFile(companionCss, 'utf8');
  const start = css.indexOf(`\n${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('\n}', start));
}

/** The markup from the root's class to the end, so comments cannot match first. */
function markupOf(file: string): string {
  return file.slice(file.lastIndexOf('className="pet"'));
}

describe('the companion window', () => {
  it('draws the conversation above the moss, the status pills, then the bar', async () => {
    const markup = markupOf(await source());

    const column = markup.indexOf('<div className="pet-column"');
    const moss = markup.indexOf('<div className="pet-moss"');
    const status = markup.indexOf('<div className="pet-status">');
    const bar = markup.indexOf('<div className="pet-bar">');

    expect(column).toBeGreaterThanOrEqual(0);
    expect(moss).toBeGreaterThan(column);
    expect(status).toBeGreaterThan(moss);
    expect(bar).toBeGreaterThan(status);
  });

  it('asks as the pet rather than as the window', async () => {
    const file = await source();
    const hook = await readFile(
      join(appRoot, 'src', 'renderer', 'hooks', 'useAgent.ts'),
      'utf8',
    );

    /*
     * The whole of the answer-length setting rests on this field: without it the
     * turn looks like any other and the agent answers at the typed length, which
     * is a setting that appears to do nothing. The moss sends through the
     * window's own `send` — that is what buys the local echo — and the voice and
     * learn paths state their own surface, so all three are asserted.
     */
    expect(file).toContain("'pet'");
    expect(file).toContain("'voice'");
    expect(hook).toContain("origin?: 'window' | 'pet'");
  });

  it('leads the bar with files and commands, then the box', async () => {
    const markup = markupOf(await source());
    const bar = markup.slice(markup.indexOf('<div className="pet-bar">'));
    const add = bar.indexOf('className="pet-add"');
    const input = bar.indexOf('className="pet-input"');
    expect(add).toBeGreaterThanOrEqual(0);
    // Leading edge: the user asked for the left of the input, and a control that
    // ended up on the right is the send button twice.
    expect(input).toBeGreaterThan(add);
    expect(bar.slice(add, input)).toContain(
      "aria-label=\"Add files, run a command or start a new conversation\"",
    );
  });

  it('answers Ctrl+K by opening Search, not by searching here', async () => {
    const file = await source();
    /*
     * Search is a panel in the Settings window. The moss's shortcut opens that
     * window on Search rather than growing a second search box in a 340-pixel
     * bubble — and it is window-scoped, because `Ctrl+K` belongs to every other
     * application on the machine too.
     */
    expect(file).toContain("event.key.toLowerCase() === 'k'");
    expect(file).toContain("companion.openSettings', {search: true}");
  });

  it('opens the history drawer, with a new chat inside it', async () => {
    const file = await source();
    /*
     * The drawer is the only way back to a reply that scrolled out of the
     * floating column, and it is inside `.pet` so click-through can see it as
     * something the pointer is over.
     */
    expect(file).toContain('className="pet-drawer"');
    expect(file).toContain('setHistoryOpen((open) => !open)');
    const drawer = file.slice(file.indexOf('className="pet-drawer"'));
    const newChat = drawer.indexOf('New conversation');
    expect(newChat).toBeGreaterThanOrEqual(0);
    expect(drawer.slice(0, newChat)).toContain('agent.newSession');
    // A new chat replaces the bubbles being read, so it waits for the turn.
    expect(drawer.slice(0, newChat)).toContain('disabled={busy');
  });

  it('offers a new conversation from the menu as well, last', async () => {
    const markup = markupOf(await source());
    const menu = markup.slice(markup.indexOf('anchor={addMenu}'));
    const item = menu.indexOf('New conversation');
    expect(item).toBeGreaterThanOrEqual(0);
    // The menu focuses its first item, so Enter must not start one by accident.
    expect(menu.indexOf('Add files…')).toBeLessThan(item);
    expect(menu.indexOf('COMMANDS.learn.label')).toBeLessThan(item);
    const opening = menu.slice(Math.max(0, item - 240), item);
    expect(opening).toContain('agent.newSession');
    expect(opening).toContain('disabled={busy');
  });

  it('keeps the menus and the picture out of the window drag region', async () => {
    /*
     * `.pet` is the drag handle, and a draggable area swallows pointer events:
     * a surface that does not opt out paints perfectly and cannot be clicked.
     * Every control in the bar says `no-drag`; the two drawn above everything
     * are the ones that are easy to forget, and the `+` menu was dead because
     * of it.
     */
    expect(await cssRule('.popover')).toContain(
      '-webkit-app-region: no-drag',
    );
    expect(await cssRule('.image-viewer')).toContain(
      '-webkit-app-region: no-drag',
    );
  });

  it('puts a settings cog beside the box, and opens the Settings window', async () => {
    const markup = markupOf(await source());
    const bar = markup.slice(markup.indexOf('<div className="pet-bar">'));

    const input = bar.indexOf('className="pet-input"');
    const cog = bar.indexOf('className="pet-settings"');
    const send = bar.indexOf('className="pet-send"');
    expect(cog).toBeGreaterThan(input);
    expect(send).toBeGreaterThan(cog);
    // A cog that opens nothing is worse than no cog: the button's one job is
    // the call that creates or focuses the Settings window.
    expect(bar.slice(cog, send)).toContain('companion.openSettings');
    expect(bar.slice(cog, send)).toContain('aria-label="Settings"');
  });

  it('offers the approval mode, and no folder control, without the old window', async () => {
    const file = await source();
    const status = file.slice(file.indexOf('<div className="pet-status">'));
    /*
     * The one per-conversation fact the deleted composer and rail used to carry.
     * Without it the moss sends under whatever mode the file happens to hold,
     * and there is no surface left to change it. The folder is the app's own and
     * is deliberately not a control.
     */
    expect(status).toContain('permissionLabel(agent.sessionPermission)');
    expect(status).toContain('companion.openSettings');
    expect(status).not.toContain('agent.workspaces');
    expect(file).not.toContain('workspaces.list');
  });

  it('sends a picked file with the message and keeps it on a refusal', async () => {
    const file = await source();
    expect(file).toContain("'files.pick'");
    expect(file).toContain('composeMessage(text, attached)');
    /*
     * `send` answers false for a refusal (a turn already running, an unknown
     * conversation); only acceptance clears the draft and the chips, or a
     * message that was never stored would leave the composer empty.
     */
    expect(file).toContain('if (ok) {');
    expect(file).toContain('setAttached([])');
  });
});
