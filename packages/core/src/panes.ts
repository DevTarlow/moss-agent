/**
 * The two side panes: how wide they may be, and what a document says they are.
 *
 * Its own module and not a corner of `settings.ts` for one reason: **it has no imports.**
 * The window needs these numbers at *runtime* — the drag clamps against the same bounds a
 * saved width is read with — and `settings.ts` imports `node:crypto` and `node:fs`. One
 * value import from there put a hundred kilobytes of the harness, built-ins included,
 * inside the renderer bundle, and Vite warned about a dynamic import in the plugin loader
 * that only ever runs in the main process. Import this file by its own subpath,
 * `@moss/core/panes`, and none of that follows.
 *
 * The numbers live here rather than beside the drag for the reason `BUDGET_BOUNDS` lives
 * beside the budgets: a file, a hand-edited document and a gesture have to be held to one
 * set of them, and the read is the one place all three go through.
 */

/** Which side of the conversation a pane sits on. */
export type PaneSide = 'rail' | 'inspector';

/**
 * How wide the two side panes are, and whether they are open.
 *
 * An absent width means "the stylesheet decides", which is also the responsive answer: a
 * window nobody has dragged keeps the three steps the container queries draw, and the first
 * drag replaces them with a number the person chose. Collapsed is stored separately from
 * wide so that hiding the rail and bringing it back returns the width it had, rather than a
 * width re-derived from zero.
 *
 * Additive, like the theme: a file written before this existed reads as a window that has
 * never been dragged, which is what it was.
 */
export interface PaneSettings {
  railWidth?: number;
  inspectorWidth?: number;
  railCollapsed?: boolean;
  inspectorCollapsed?: boolean;
}

/** The bounds a pane width is held to. */
export const PANE_BOUNDS = {
  rail: {min: 180, max: 460},
  inspector: {min: 200, max: 560},
} as const;

/** The conversation keeps this much, whatever the two side panes ask for. */
export const CHAT_MIN_PX = 380;

/**
 * A width a drag is allowed to produce.
 *
 * `room` is what is left of the window once the other pane, the drag lines and the
 * conversation's own minimum are taken out, so a wide rail on a narrow window stops where it
 * would start eating the chat rather than at its own maximum. The floor wins over the
 * ceiling: a window too narrow for one minimum-sized pane at least lays out the same way
 * every time, which a negative width would not.
 */
export function paneWidth(
  side: PaneSide,
  wanted: number,
  room: number,
): number {
  const {min, max} = PANE_BOUNDS[side];
  const ceiling = Math.max(min, Math.min(max, Math.round(room)));
  return Math.max(min, Math.min(ceiling, Math.round(wanted)));
}

/** A width from a document that may have been edited by hand. */
function paneWidthFrom(candidate: unknown): number | undefined {
  return typeof candidate === 'number' &&
    Number.isFinite(candidate) &&
    candidate > 0
    ? Math.round(candidate)
    : undefined;
}

/** The pane layout a document holds, or nothing when it says nothing. */
export function panesFrom(candidate: unknown): PaneSettings | undefined {
  if (typeof candidate !== 'object' || candidate === null) {
    return undefined;
  }
  const raw = candidate as Record<string, unknown>;
  const rail = paneWidthFrom(raw.railWidth);
  const inspector = paneWidthFrom(raw.inspectorWidth);
  const panes: PaneSettings = {
    ...(rail === undefined ? {} : {railWidth: rail}),
    ...(inspector === undefined ? {} : {inspectorWidth: inspector}),
    ...(typeof raw.railCollapsed === 'boolean'
      ? {railCollapsed: raw.railCollapsed}
      : {}),
    ...(typeof raw.inspectorCollapsed === 'boolean'
      ? {inspectorCollapsed: raw.inspectorCollapsed}
      : {}),
  };
  return Object.keys(panes).length === 0 ? undefined : panes;
}
