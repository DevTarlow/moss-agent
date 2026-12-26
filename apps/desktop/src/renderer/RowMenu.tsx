import {useEffect, useRef, useState} from 'react';
import type {KeyboardEvent as ReactKeyboardEvent} from 'react';
import {createPortal} from 'react-dom';

/**
 * The ⋯ on a row, and the menu it opens.
 *
 * One component for both kinds of row: a conversation and a folder answer the same
 * question — what can I do with this — and two copies of the positioning arithmetic
 * would drift apart. The menu is fixed to the window rather than laid out inside the
 * row, because the rail is a scroller and a menu inside it is cut off at the bottom
 * exactly when it is opened on the last row of a long list.
 *
 * **And it is a portal, for the same reason one step further out.** `position: fixed`
 * means "the viewport" only while no ancestor establishes a containing block, and
 * several things do: `transform`, `filter`, `will-change`, and any layout or paint
 * containment such as the `content-visibility: auto` on a rail group. When one did, the
 * menu was laid out against the group instead of the window and then clipped to the
 * group's own box — in the DOM, styled, visible, and painted nowhere. The arithmetic
 * below is viewport coordinates, so the element has to live in the viewport's own tree.
 */
export function RowMenu({
  label,
  items,
  tabbable = true,
}: {
  label: string;
  items: Array<{text: string; onPick: () => void; danger?: boolean}>;
  /**
   * Whether the ⋯ is its own tab stop.
   *
   * A conversation row joins the rail's roving tabindex and reaches this with
   * `ArrowRight`, so it must not also be a stop of its own — one per row is what made a
   * rail of forty cost forty presses. A folder row is not in that set and keeps its stop,
   * because there is no other way to reach it.
   */
  tabbable?: boolean;
}) {
  const [at, setAt] = useState<{top: number; left: number}>();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  /*
   * Closed by Escape, a click, a resize or a scroll — and by nothing else.
   *
   * The listener used to close on *any* keydown, so the first Tab unmounted the menu it
   * had just been opened from, and every item behind `role="menuitem"` was reachable
   * only with a mouse. Escape closes and hands focus back to the `⋯`, which is where a
   * person looking at a closed menu expects to be.
   */
  useEffect(() => {
    if (at === undefined) {
      return;
    }
    const dismiss = (): void => {
      setAt(undefined);
      trigger.current?.focus();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        dismiss();
      }
    };
    window.addEventListener('click', dismiss);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('keydown', onKey);
    /* The first item takes focus, so the menu is usable the moment it opens. */
    menu.current?.querySelector('button')?.focus();
    return () => {
      window.removeEventListener('click', dismiss);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [at]);

  /* Arrows walk the items, Home and End go to the ends, Tab leaves. */
  const walk = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const entries = Array.from(
      event.currentTarget.querySelectorAll('button'),
    ) as HTMLButtonElement[];
    if (entries.length === 0) {
      return;
    }
    const index = entries.indexOf(document.activeElement as HTMLButtonElement);
    const step =
      event.key === 'ArrowDown'
        ? (index + 1) % entries.length
        : event.key === 'ArrowUp'
          ? (index <= 0 ? entries.length : index) - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? entries.length - 1
              : -1;
    if (step === -1) {
      return;
    }
    event.preventDefault();
    entries[step]?.focus();
  };

  return (
    <>
      <button
        type="button"
        className="row-more"
        ref={trigger}
        tabIndex={tabbable ? undefined : -1}
        aria-haspopup="menu"
        aria-expanded={at !== undefined}
        aria-label={label}
        title="More"
        onClick={(event) => {
          event.stopPropagation();
          if (at !== undefined) {
            setAt(undefined);
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          const height = items.length * MENU_ROW + 8;
          const below = rect.bottom + 4;
          setAt({
            top:
              below + height > window.innerHeight
                ? Math.max(4, rect.top - height - 4)
                : below,
            left: Math.max(4, rect.right - MENU_WIDTH),
          });
        }}
        onKeyDown={(event) => {
          /* ArrowDown from the trigger opens onto the first item, as a menu should. */
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            event.currentTarget.click();
          }
        }}
      >
        ⋯
      </button>
      {at === undefined
        ? null
        : createPortal(
            <div
              className="row-menu"
              ref={menu}
              role="menu"
              aria-label={label}
              style={{top: at.top, left: at.left}}
              onKeyDown={walk}
            >
              {items.map((item) => (
                <button
                  key={item.text}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={item.danger === true ? 'menu-danger' : undefined}
                  onClick={() => {
                    /*
                     * Focus goes back to the trigger before the action runs, so a menu
                     * item that does not open a field of its own leaves the person where
                     * they were rather than on a detached body. A rename input that mounts
                     * with `autoFocus` takes it back a moment later.
                     */
                    trigger.current?.focus();
                    setAt(undefined);
                    item.onPick();
                  }}
                >
                  {item.text}
                </button>
              ))}
            </div>,
            document.body,
          )}
    </>
  );
}

/* The menu's own measurements, so flipping it above a row is arithmetic, not a guess. */
const MENU_ROW = 28;
const MENU_WIDTH = 168;
