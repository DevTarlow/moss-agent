import {useEffect, useId, useRef} from 'react';

/** Parameters for an app-styled modal confirmation dialog. */
export interface ConfirmRequest {
  id: number;
  title: string;
  /** Optional filesystem path displayed in a monospace box. */
  path?: string;
  /** Explanatory paragraphs shown below the title and optional path. */
  notes: readonly string[];
  confirmLabel: string;
  cancelLabel: string;
  danger?: boolean;
}

/**
 * In-app modal confirmation dialog built on native `<dialog>`.
 *
 * Replaces OS message boxes so every confirmation inherits Moss Agent's
 * Grounded Organic surfaces, theme (`light-dark()`), and typography. Opens via
 * `showModal()`, focuses the safe action by default, supports `Esc` and
 * light-dismiss (`closedby="any"` with pointerdown/pointerup fallback), and
 * reads + resets `dialog.returnValue` on `close`.
 */
export function ConfirmDialog({
  request,
  onDecide,
}: {
  request: ConfirmRequest;
  onDecide: (confirmed: boolean) => void;
}) {
  const titleId = useId();
  const bodyId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const onDecideRef = useRef(onDecide);

  useEffect(() => {
    onDecideRef.current = onDecide;
  });

  useEffect(() => {
    const node = dialogRef.current;
    if (node === null) {
      return;
    }
    node.showModal();
    cancelRef.current?.focus();

    const onClosed = (): void => {
      const confirmed = node.returnValue === 'confirm';
      node.returnValue = '';
      onDecideRef.current(confirmed);
    };
    node.addEventListener('close', onClosed);

    const hasNativeClosedBy = 'closedBy' in HTMLDialogElement.prototype;
    let pressedOutside = false;
    const isOutside = (event: PointerEvent): boolean => {
      const rect = node.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };
    const onPointerDown = (event: PointerEvent): void => {
      pressedOutside = isOutside(event);
    };
    const onPointerUp = (event: PointerEvent): void => {
      if (pressedOutside && isOutside(event)) {
        node.close();
      }
      pressedOutside = false;
    };
    if (!hasNativeClosedBy) {
      node.addEventListener('pointerdown', onPointerDown);
      node.addEventListener('pointerup', onPointerUp);
    }

    return () => {
      node.removeEventListener('close', onClosed);
      if (!hasNativeClosedBy) {
        node.removeEventListener('pointerdown', onPointerDown);
        node.removeEventListener('pointerup', onPointerUp);
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog confirm-dialog"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      {...({closedby: 'any'} as Record<string, string>)}
    >
      <form
        method="dialog"
        className="sheet confirm-sheet"
        onSubmit={(event) => {
          const submitter = (event.nativeEvent as SubmitEvent)
            .submitter as HTMLButtonElement | null;
          const value = submitter?.value ?? '';
          const node = dialogRef.current;
          if (node !== null && node.open) {
            event.preventDefault();
            node.close(value);
          }
        }}
      >
        <div className="sheet-head confirm-head">
          <h2 id={titleId}>{request.title}</h2>
        </div>

        <div id={bodyId} className="confirm-body">
          {request.path === undefined ? null : (
            <p className="confirm-path" title={request.path}>
              {request.path}
            </p>
          )}
          {request.notes.map((note, index) => (
            <p key={index} className="confirm-note">
              {note}
            </p>
          ))}
        </div>

        <div className="confirm-actions">
          <button
            ref={cancelRef}
            type="submit"
            value="cancel"
            className="button-quiet"
            autoFocus
          >
            {request.cancelLabel}
          </button>
          <button
            type="submit"
            value="confirm"
            className={
              request.danger === true ? 'button-danger' : 'button-primary'
            }
          >
            {request.confirmLabel}
          </button>
        </div>
      </form>
    </dialog>
  );
}
