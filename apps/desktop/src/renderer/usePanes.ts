/**
 * The two side panes: how wide they are, whether they are open, and what holds a width.
 *
 * Three decisions are worth knowing before changing any of this. The width is **measured
 * off the drawn pane** rather than recomputed from the settings document, because the
 * stylesheet owns the default and its two responsive steps — a formula here would be a
 * second answer to "how wide is the rail", and the two would disagree the first time the
 * window was narrow. A drag writes the width **straight to the grid** as a custom property
 * and never through React, so resizing does not redraw the answer streaming beside it; only
 * the width a gesture settles on becomes state. And the width the person chose is **held to
 * what the window leaves**, so a wide rail on a narrow window stops where it would start
 * eating the conversation instead of at its own maximum.
 */
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {CSSProperties} from 'react';

/*
 * The pane facts come from their own module, not from the package root: the root pulls the
 * harness in — engine, plugins, `node:crypto` — and the window needs three numbers and a
 * clamp. Importing them from `@moss/core` grew this bundle by a hundred kilobytes and made
 * Vite warn about a dynamic import that only ever runs in the main process.
 */
import {CHAT_MIN_PX, PANE_BOUNDS, paneWidth} from '@moss/core/panes';
import type {PaneSettings, PaneSide} from '@moss/core/panes';
import type {Settings} from '@moss/core';

/** The props one drag line needs, without the side it is on. */
export interface SplitterHandle {
  width: number;
  min: number;
  max: number;
  ceiling: number;
  onResize: (width: number) => void;
  onCommit: (width: number) => void;
  onReset: () => void;
}

/** A custom property in an inline style, which `CSSProperties` does not admit. */
type Styled = CSSProperties & Record<`--${string}`, string>;

/** What the panes were measured at, read from the boxes rather than from the document. */
interface Measurements {
  container: number;
  rail: number;
  inspector: number;
  /** The width of one drag line, taken from the stylesheet rather than repeated here. */
  track: number;
}

/** The custom property a side's width is drawn from. */
const variable = (side: PaneSide): `--${string}` =>
  side === 'rail' ? '--rail-width' : '--inspector-width';

const NOTHING_MEASURED: Measurements = {
  container: 0,
  rail: 0,
  inspector: 0,
  track: 0,
};

export function usePanes({
  load,
  save,
}: {
  /** The settings document, read once for the widths it remembers. */
  load: () => Promise<Settings>;
  /** Writes the block back, whole: a width that was reset is one that is gone. */
  save: (panes: PaneSettings) => Promise<Settings>;
}) {
  const container = useRef<HTMLElement | null>(null);
  const [stored, setStored] = useState<PaneSettings>({});
  const [measured, setMeasured] = useState<Measurements>(NOTHING_MEASURED);

  const railOpen = stored.railCollapsed !== true;
  const inspectorOpen = stored.inspectorCollapsed !== true;

  /*
   * The remembered layout, read once. A document that cannot be read costs the window the
   * widths somebody chose, not the panes themselves — they are already on screen.
   */
  useEffect(() => {
    let live = true;
    void load()
      .then((document) => {
        if (live) {
          setStored(document.panes ?? {});
        }
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [load]);

  const persist = useCallback(
    (next: PaneSettings) => {
      void save(next).catch(() => undefined);
    },
    [save],
  );

  /*
   * What is on screen, measured.
   *
   * Runs when the window resizes, and again when a pane opens or closes — that changes the
   * panes' widths without changing the container's. `querySelector` rather than a ref
   * threaded through two more components because the question is "how wide is the drawn
   * rail", and the answer is the element the stylesheet drew.
   */
  const measure = useCallback(() => {
    const node = container.current;
    if (node === null) {
      return;
    }
    const widthOf = (selector: string): number => {
      const found = node.querySelector<HTMLElement>(selector);
      return found === null
        ? 0
        : Math.round(found.getBoundingClientRect().width);
    };
    setMeasured({
      container: Math.round(node.getBoundingClientRect().width),
      rail: widthOf('.pane-rail'),
      inspector: widthOf('.pane-files'),
      track:
        Number.parseFloat(
          getComputedStyle(node).getPropertyValue('--splitter-track'),
        ) || 0,
    });
  }, []);

  /*
   * The observer watches the container, and the effect runs again on every change that moves
   * a pane without moving the container: opening one, closing one, a width committed, a width
   * reset. Those are the cases that made a stale measurement a real bug — the inspector's
   * ceiling was computed from the rail's width *before* it was reset, so the inspector stopped
   * 14px short of where the drag put it. Watching the panes themselves would have caught it
   * too, and would also fire on every frame of a drag, which is the re-render this whole hook
   * exists to avoid.
   */
  useEffect(() => {
    const node = container.current;
    if (node === null) {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => {
      observer.disconnect();
    };
  }, [
    measure,
    railOpen,
    inspectorOpen,
    stored.railWidth,
    stored.inspectorWidth,
  ]);

  /** The most one side may take before it starts taking the conversation's own room. */
  const roomFor = useCallback(
    (side: PaneSide): number => {
      const lines =
        (railOpen ? measured.track : 0) + (inspectorOpen ? measured.track : 0);
      const other = side === 'rail' ? measured.inspector : measured.rail;
      return measured.container - other - lines - CHAT_MIN_PX;
    },
    [measured, railOpen, inspectorOpen],
  );

  /*
   * The widths on screen. Unset in the document means the stylesheet's, unclamped: a window
   * nobody has dragged keeps the responsive steps it always had, and the clamp only applies
   * to a number a person chose.
   */
  const applied = useMemo(
    () => ({
      rail:
        stored.railWidth === undefined
          ? measured.rail
          : paneWidth('rail', stored.railWidth, roomFor('rail')),
      inspector:
        stored.inspectorWidth === undefined
          ? measured.inspector
          : paneWidth('inspector', stored.inspectorWidth, roomFor('inspector')),
    }),
    [measured, roomFor, stored.inspectorWidth, stored.railWidth],
  );

  /** A width, written where the grid reads it — no state, no render, no save. */
  const write = useCallback((side: PaneSide, width: number) => {
    container.current?.style.setProperty(
      variable(side),
      `${Math.round(width)}px`,
    );
  }, []);

  /** A collapsed pane keeps its width in the document and none of it in the grid. */
  const toggle = useCallback(
    (side: PaneSide) => {
      const key = side === 'rail' ? 'railCollapsed' : 'inspectorCollapsed';
      const next = {...stored, [key]: stored[key] !== true};
      setStored(next);
      persist(next);
      if (next[key] === true) {
        container.current?.style.removeProperty(variable(side));
      }
    },
    [persist, stored],
  );

  const handleFor = (side: PaneSide): SplitterHandle => ({
    width: applied[side],
    min: PANE_BOUNDS[side].min,
    max: PANE_BOUNDS[side].max,
    ceiling: roomFor(side),
    onResize: (width) => {
      write(side, width);
    },
    onCommit: (width) => {
      const key = side === 'rail' ? 'railWidth' : 'inspectorWidth';
      const next = {...stored, [key]: width};
      setStored(next);
      persist(next);
    },
    onReset: () => {
      const next: PaneSettings = {...stored};
      if (side === 'rail') {
        delete next.railWidth;
      } else {
        delete next.inspectorWidth;
      }
      setStored(next);
      persist(next);
      container.current?.style.removeProperty(variable(side));
    },
  });

  const style: Styled = {
    ...(railOpen && stored.railWidth !== undefined
      ? {[variable('rail')]: `${applied.rail}px`}
      : {}),
    ...(inspectorOpen && stored.inspectorWidth !== undefined
      ? {[variable('inspector')]: `${applied.inspector}px`}
      : {}),
  };

  return {
    containerRef: container,
    style,
    railOpen,
    inspectorOpen,
    toggle,
    handleFor,
  };
}
