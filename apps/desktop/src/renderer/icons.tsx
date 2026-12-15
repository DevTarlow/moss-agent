/**
 * The glyphs the window draws as shapes.
 *
 * They are drawn rather than typed: a gear character and a refresh arrow are
 * different shapes in every font that has them, and one of those fonts is on the
 * person's machine by accident. Each is built from the simplest thing that reads as
 * the thing at fourteen pixels — a ring of thick dashes around a hole is a cog, and an
 * arrowhead on an arc is a refresh.
 */

/** A cog: the settings entry point in the header. */
export function GearIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3.3" strokeWidth="1.8" />
      <circle
        cx="12"
        cy="12"
        r="8.2"
        strokeWidth="2.4"
        strokeDasharray="2.5 3.3"
      />
    </svg>
  );
}

/** A plus: adds a folder to the rail. */
export function PlusIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M12 5.5v13" />
      <path d="M5.5 12h13" />
    </svg>
  );
}

/** A circular arrow: reads the folders again. */
export function RefreshIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 12a8 8 0 1 1-2.35-5.65" />
      <path d="M20 4.2v4.4h-4.4" />
    </svg>
  );
}

/**
 * A pane with its own edge drawn: shows or hides a side pane.
 *
 * Two glyphs rather than one mirrored shape, because the marked edge is the whole message —
 * the rail's line is on its right, where the conversation begins, and the inspector's is on
 * its left. A direction is not something to infer from which half of the header the button
 * was put in.
 */
export function RailIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <rect x="3.2" y="4.2" width="17.6" height="15.6" rx="2.6" />
      <path d="M9.6 4.2v15.6" />
    </svg>
  );
}

/** The same, marked on its left edge: the inspector. */
export function InspectorIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <rect x="3.2" y="4.2" width="17.6" height="15.6" rx="2.6" />
      <path d="M14.4 4.2v15.6" />
    </svg>
  );
}

/** A magnifier: finds a conversation in a rail that has grown past one screen. */
export function SearchIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="6.2" />
      <path d="M15.6 15.6 20 20" />
    </svg>
  );
}

/** A sheet behind a sheet: copies the words beside it. */
export function CopyIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="10.5" height="10.5" rx="2.2" />
      <path d="M15 6.2V5.6A2.1 2.1 0 0 0 12.9 3.5H6.1A2.1 2.1 0 0 0 4 5.6v6.8a2.1 2.1 0 0 0 2.1 2.1h.6" />
    </svg>
  );
}

/**
 * A tick: the copy landed.
 *
 * The icon changes as well as the words, because the words are announced and the tick
 * is what a person watching the button sees — a button that answers a click with
 * nothing looks like a button that did nothing.
 */
export function CheckIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12.6 9.6 17 19 7.2" />
    </svg>
  );
}
