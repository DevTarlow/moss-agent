/**
 * Where the Settings window should look.
 *
 * There are two ways in and they have to agree: the query string the window is
 * *loaded* with, and a `settings.route` event for a window that is already
 * open. The first is what makes a cold start land on the right card — an event
 * sent before the renderer subscribes is an event nobody hears, which is the
 * defect this window exists to fix — and the second is what makes a second
 * press of the moss's cog, the tray or the shortcut move an open window.
 *
 * Parsed here rather than in the entry point so the two paths share one
 * reading, and so the rules are testable without a DOM.
 */
import type {SettingsRoute} from '@marimo/protocol';

/** What the window is showing. */
export interface SettingsView {
  /**
   * The card to expand and bring into view, by the title the settings file
   * stores it under (`Model server`, `Memory`, …). Absent is the plain screen.
   */
  section?: string;
  /** Whether the Recall panel is up over the screen. */
  search: boolean;
}

/** The screen with nothing asked of it. */
export const DEFAULT_VIEW: SettingsView = {search: false};

/**
 * The view a loaded document was asked for.
 *
 * `search=1` and `search=true` both mean yes, because the value is written by
 * the main process rather than typed by a person; a blank section is the same
 * as no section, because a route that names nothing has asked for nothing.
 */
export function viewFromQuery(query: string): SettingsView {
  const params = new URLSearchParams(query);
  const section = params.get('section')?.trim() ?? '';
  return {
    ...(section.length === 0 ? {} : {section}),
    search: params.get('search') === '1' || params.get('search') === 'true',
  };
}

/**
 * The view after a route event, applied to what is on screen.
 *
 * Absent fields change nothing: the tray's **Settings…** and the moss's cog
 * carry no route, and a window left on the Memory card should still be there
 * when it is focused again. A named card wins over an open search panel,
 * because somebody who was sent to a card asked to read it rather than to look
 * at the thing they were just searching.
 */
export function applyRoute(
  current: SettingsView,
  route: SettingsRoute,
): SettingsView {
  const section = route.section?.trim() ?? '';
  const search = route.search ?? current.search;
  if (section.length === 0) {
    return {...current, search};
  }
  return {section, search: route.search ?? false};
}

/**
 * The query string that asks for a view.
 *
 * The other half of `viewFromQuery`: the main process builds the load URL with
 * it, and a round trip through both has to come back unchanged.
 */
export function queryFor(view: SettingsView): string {
  const params = new URLSearchParams();
  if (view.section !== undefined) {
    params.set('section', view.section);
  }
  if (view.search) {
    params.set('search', '1');
  }
  const query = params.toString();
  return query.length === 0 ? '' : `?${query}`;
}
