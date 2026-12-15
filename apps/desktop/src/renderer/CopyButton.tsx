/**
 * Copying something, and saying that it happened.
 *
 * `copyText` returned nothing, so the two "Copy the command" buttons in this window
 * reported success and failure identically — which is to say they reported nothing, and
 * a person who pressed one had to paste somewhere else to find out. One component for
 * every copy in the window, because a second copy of this would be the copy that
 * forgot to say.
 *
 * Two shapes, one behaviour. With a `label` it draws that label as its own words, which
 * is what a command worth pasting needs. With `icon` it is a glyph and the label becomes
 * its name, because a message row has no room for the word "Copy" and forty of them are
 * forty words the eye has to skip.
 */
import {useEffect, useRef, useState} from 'react';

import {copyText} from './copy';
import {CheckIcon, CopyIcon} from './icons';

export function CopyButton({
  text,
  label,
  icon = false,
}: {
  text: string;
  label: string;
  /** Draw a glyph instead of the label, and name the button with the label. */
  icon?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timer.current !== undefined) {
        clearTimeout(timer.current);
      }
    };
  }, []);

  return (
    /*
     * The confirmation is announced from *outside* the button. A button's children are
     * presentational, so a live region inside one is not reliably announced — and this
     * component used to put it there.
     */
    <span className="copy-wrap">
      <button
        type="button"
        className={
          icon
            ? 'button-quiet copy-button copy-button-icon'
            : 'button-quiet copy-button'
        }
        /*
         * An icon-only button is named by its label: several buttons whose name is the
         * word "Copy" are indistinguishable to a screen reader, and this one says what
         * it copies instead.
         */
        aria-label={icon ? label : undefined}
        /*
         * Read by the stylesheet rather than by this component: a message row shows its
         * copy button on hover and keeps it visible while the confirmation is up, so the
         * pointer leaving does not take the answer with it.
         */
        data-copied={copied ? '' : undefined}
        onClick={() => {
          copyText(text);
          setCopied(true);
          if (timer.current !== undefined) {
            clearTimeout(timer.current);
          }
          timer.current = setTimeout(() => {
            setCopied(false);
          }, 1500);
        }}
      >
        {icon ? (
          copied ? (
            <CheckIcon />
          ) : (
            <CopyIcon />
          )
        ) : (
          label
        )}
      </button>
      {/*
       * Announced either way, and drawn only where there is room for it: a glyph button
       * already changes shape to a tick, and words beside it would move the row it sits
       * in when they appear.
       */}
      <span className={icon ? 'sr-only' : 'copy-state'} role="status">
        {copied ? 'Copied' : ''}
      </span>
    </span>
  );
}
