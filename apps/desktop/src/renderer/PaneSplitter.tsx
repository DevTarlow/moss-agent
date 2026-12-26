/**
 * The line between two panes, which is a control.
 *
 * A drag handle is not decoration on a border: it is the only way to make the rail wider,
 * so it is a `separator` with a value the way a slider has one — focusable, readable as
 * "Resize the rail, 260, minimum 180, maximum 460", and operable with the arrow keys,
 * because a width only a mouse can set is a width half the people cannot set.
 *
 * Two details are the difference between a drag that feels right and one that does not.
 * The pointer is *captured* on the way down, so the drag survives the cursor crossing the
 * transcript, leaving the window, or travelling faster than the reflow — without it, a fast
 * drag hands the moves to whatever is under the pointer and the pane stops following.
 * And nothing re-renders while the drag runs: the width is written straight to the grid as a
 * custom property, and only the number that survives the gesture is handed back as a change,
 * because a re-render per pointer move would redraw the answer that is streaming beside it.
 */
import {useRef, useState} from 'react';
import type {
  PointerEvent as ReactPointerEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from 'react';

import type {PaneSide} from '@moss/core/panes';

/** How far one arrow press moves a pane, and how far a Shift press does. */
const STEP_PX = 16;
const BIG_STEP_PX = 64;

export function PaneSplitter({
  side,
  width,
  min,
  max,
  ceiling,
  onResize,
  onCommit,
  onReset,
}: {
  side: PaneSide;
  /** What the pane is drawn at now, for the value a screen reader reads. */
  width: number;
  min: number;
  max: number;
  /** The widest this pane may be on this window, which is the room the chat leaves. */
  ceiling: number;
  /** Written while the drag runs: no re-render, no state, no save. */
  onResize: (width: number) => void;
  /** The width the gesture settled on. */
  onCommit: (width: number) => void;
  /** Back to the width the stylesheet chose, for a window nobody has dragged. */
  onReset: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const start = useRef({x: 0, width: 0, next: 0});
  /** Whether this gesture already settled, so a release that arrives twice commits once. */
  const settled = useRef(true);

  /* The rail grows to the right and the inspector to the left, so the same drag reads two
     ways: a delta is the width change for one side and its opposite for the other. */
  const sense = side === 'rail' ? 1 : -1;
  const limit = Math.max(min, Math.min(max, Math.round(ceiling)));

  const settle = (next: number): number =>
    Math.max(min, Math.min(limit, Math.round(next)));

  /** Ends the gesture once: the width it settled on becomes the pane's. */
  const finish = (): void => {
    if (settled.current) {
      return;
    }
    settled.current = true;
    setDragging(false);
    onCommit(start.current.next);
  };

  return (
    <div
      className={`splitter splitter-${side}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={side === 'rail' ? 'Resize the rail' : 'Resize the inspector'}
      /* Clamped, because a pane measured at nothing before the first frame would otherwise
         report a value under its own minimum. */
      aria-valuenow={Math.round(Math.max(min, Math.min(limit, width)))}
      aria-valuemin={min}
      aria-valuemax={limit}
      /* The hint a person gets before trying it, since the cursor is the only other tell. */
      title={`Drag, or press the arrow keys, to resize. Double-click for the default width.`}
      tabIndex={0}
      data-dragging={dragging ? '' : undefined}
      onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) {
          return;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = {x: event.clientX, width, next: width};
        settled.current = false;
        setDragging(true);
      }}
      onPointerMove={(event: ReactPointerEvent<HTMLDivElement>) => {
        if (!dragging) {
          return;
        }
        const next = settle(
          start.current.width + (event.clientX - start.current.x) * sense,
        );
        start.current.next = next;
        onResize(next);
      }}
      onPointerUp={(event: ReactPointerEvent<HTMLDivElement>) => {
        finish();
        /* Guarded rather than assumed: a release the element never captured — a pointer
           pressed somewhere else, a second finger — throws here and takes the commit with it. */
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      /*
       * The gesture's real ending, whichever way it ends.
       *
       * A drag that leaves the window can deliver its release somewhere else, and then the
       * width would be applied and never saved — measured on a drag 2000px past the right
       * edge, which is what a person does when they mean "as wide as it goes". Losing the
       * capture is the one event that always arrives.
       */
      onLostPointerCapture={() => {
        finish();
      }}
      /* A cancelled gesture is a width the person never chose, so it is put back. */
      onPointerCancel={() => {
        start.current.next = start.current.width;
        finish();
        onResize(start.current.width);
      }}
      onDoubleClick={() => {
        onReset();
      }}
      onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
        const step = event.shiftKey ? BIG_STEP_PX : STEP_PX;
        const next =
          event.key === 'ArrowLeft'
            ? settle(width - step * sense)
            : event.key === 'ArrowRight'
              ? settle(width + step * sense)
              : event.key === 'Home'
                ? min
                : event.key === 'End'
                  ? limit
                  : undefined;
        if (next === undefined) {
          return;
        }
        /* The arrow keys belong to the pane being resized, and to the window otherwise. */
        event.preventDefault();
        onResize(next);
        onCommit(next);
      }}
    />
  );
}
