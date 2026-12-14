/**
 * The window's last resort.
 *
 * A render that throws unmounts everything above it, and React's unmount is total: the
 * window went blank, with nothing on screen to say what happened and no way back except
 * quitting. A conversation is a file, so the recovery is cheap and honest — reload the
 * window and the log is still there, which is the same property that lets a reload
 * answer a card raised by a dead process.
 */
import {Component} from 'react';
import type {ErrorInfo, ReactNode} from 'react';

export class ErrorBoundary extends Component<
  {children: ReactNode},
  {error?: Error}
> {
  override state: {error?: Error} = {};

  static getDerivedStateFromError(error: Error): {error: Error} {
    return {error};
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    /* The console is the only place left: the transcript is the thing that broke. */
    console.error('the window could not draw', error, info);
  }

  override render(): ReactNode {
    const {error} = this.state;
    if (error === undefined) {
      return this.props.children;
    }
    return (
      <div className="note note-first" role="alert">
        <h3>This window ran into something it could not draw</h3>
        <p>
          Nothing was lost. The conversation is a file on disk, and reloading reads it
          back — a turn that was running when this happened is stopped rather than
          resumed.
        </p>
        <p className="note-detail">
          <code>{error.message}</code>
        </p>
        <div className="note-actions">
          <button
            type="button"
            className="button-primary"
            onClick={() => {
              location.reload();
            }}
          >
            Reload the window
          </button>
        </div>
      </div>
    );
  }
}
