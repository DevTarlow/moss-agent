/**
 * The four glyphs the window draws as shapes.
 *
 * They are drawn rather than typed: a gear character and a refresh arrow are
 * different shapes in every font that has them, and one of those fonts is on the
 * person's machine by accident. Both are built from the simplest thing that reads
 * as the thing at fifteen pixels — a ring of thick dashes around a hole is a cog,
 * and an arrowhead on an arc is a refresh.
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
