/**
 * Copying something, and saying that it happened.
 *
 * `copyText` returned nothing, so the two "Copy the command" buttons in this window
 * reported success and failure identically — which is to say they reported nothing, and
 * a person who pressed one had to paste somewhere else to find out. One component for
 * both, because a second copy of this would be the copy that forgot to say.
 */
import {useEffect, useRef, useState} from 'react';

import {copyText} from './copy';

export function CopyButton({text, label}: {text: string; label: string}) {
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
    <button
      type="button"
      className="button-quiet copy-button"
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
      {label}
      {/*
       * Announced once, and inside the button so the name changes for a screen reader
       * as well: a button that says "Copied" is the confirmation, and a separate live
       * region for two words is a second thing to keep in step.
       */}
      <span className="copy-state" role="status">
        {copied ? 'Copied' : ''}
      </span>
    </button>
  );
}
