/**
 * Computer use: one switch, what this session can do, and the screenshots it
 * has already taken.
 *
 * The switch is the install's consent; a bot still has to be given
 * **Look at the screen** or **Control the computer** in its own tool list, and
 * every call asks unless the chat is Full Access. The card says all three
 * things, because a switch that looked like the whole permission is how
 * somebody ends up surprised by a click.
 *
 * The status is read, not guessed: Electron's capture and the input backend are
 * two different questions, and the input half names the backend that answered
 * on this machine — xdotool, ydotool or dotool — and what it cannot do.
 * **Test screen capture** is an explicit probe; it throws the picture away and
 * keeps nothing.
 */
import {useEffect, useState} from 'react';

import type {ComputerStatus} from '@marimo/protocol';

import {formatBytes} from '../bytes.js';
import {describe} from '../describe.js';
import {SettingsSection} from './SettingsSection.js';

export function Computer({
  enabled,
  opened,
  onToggle,
  onChange,
}: {
  enabled: boolean;
  opened: ReadonlySet<string>;
  onToggle: (title: string, expanded: boolean) => void;
  onChange: () => void;
}): React.JSX.Element {
  const [status, setStatus] = useState<ComputerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [probe, setProbe] = useState<string | null>(null);
  const [cleared, setCleared] = useState<string | null>(null);

  const refresh = async (): Promise<void> => {
    try {
      setStatus(await window.marimo.call('computer.status', {}));
    } catch (failure) {
      setProblem(describe(failure));
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const toggle = async (next: boolean): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await window.marimo.call('settings.set', {
        patch: {computer: {enabled: next}},
      });
      onChange();
    } catch (failure) {
      setProblem(describe(failure));
    } finally {
      setBusy(false);
    }
  };

  const test = async (): Promise<void> => {
    setBusy(true);
    setProbe(null);
    try {
      const result = await window.marimo.call('computer.test', {});
      setProbe(result.ok ? result.detail : `Not available: ${result.detail}`);
    } catch (failure) {
      setProbe(`Not available: ${describe(failure)}`);
    } finally {
      setBusy(false);
    }
  };

  const clear = async (): Promise<void> => {
    setBusy(true);
    setCleared(null);
    try {
      const result = await window.marimo.call('computer.clear', {});
      setCleared(`Freed ${formatBytes(result.freedBytes)}.`);
      await refresh();
    } catch (failure) {
      setProblem(describe(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection title="Computer use" opened={opened} onToggle={onToggle}>
      <label className="settings-check">
        <input
          type="checkbox"
          checked={enabled}
          disabled={busy}
          aria-label="Let this app use the computer"
          onChange={(event) => {
            void toggle(event.target.checked);
          }}
        />
        <span>
          <span className="settings-tool">Let this app use the computer</span>
        </span>
      </label>
      <em className="settings-why">
        This is only the install’s permission. The two tools still have to be
        switched on for a bot in Your bots → Tools, and a Read Only chat may
        look but never act.
      </em>

      {status !== null && (
        <div className="computer-status">
          <div className="computer-status-row">
            <span
              className={`computer-dot${status.screen.available ? ' is-ok' : ''}`}
              aria-hidden="true"
            />
            <span>{status.screen.detail}</span>
          </div>
          <div className="computer-status-row">
            <span
              className={`computer-dot${status.input.available ? ' is-ok' : ''}`}
              aria-hidden="true"
            />
            <span>{status.input.detail}</span>
          </div>
          {/*
            The other way to reach a window: the accessibility tree, which needs
            `pyatspi` rather than an input backend. It is drawn only when the
            probe answered, because a build without the port is a build with no
            tree to report rather than one without a tree.
          */}
          {status.a11y !== undefined && (
            <div className="computer-status-row">
              <span
                className={`computer-dot${status.a11y.available ? ' is-ok' : ''}`}
                aria-hidden="true"
              />
              <span>{status.a11y.detail}</span>
            </div>
          )}
        </div>
      )}

      <p className="settings-muted">
        A look is a picture of whatever is on the screen — other apps, messages
        and notifications included. It goes to the model that answers the turn,
        and to its provider when the turn is routed there. Pictures are kept in
        the app’s data folder, deleted with the conversation, and only the newest
        one is sent again on a later turn.
      </p>

      <div className="computer-actions">
        <button
          type="button"
          className="button button-quiet"
          disabled={busy}
          onClick={() => {
            void test();
          }}
        >
          Test screen capture
        </button>
        <button
          type="button"
          className="button button-quiet"
          disabled={busy}
          onClick={() => {
            void clear();
          }}
        >
          Clear screenshots
        </button>
        <span className="settings-muted">
          {status?.screenshotsBytes === undefined
            ? ''
            : `${formatBytes(status.screenshotsBytes)} stored`}
        </span>
      </div>
      {probe !== null && <p className="settings-muted">{probe}</p>}
      {cleared !== null && <p className="settings-muted">{cleared}</p>}
      {problem !== null && <p className="settings-problem">{problem}</p>}

      <p className="settings-muted">
        Every look and every action asks for approval unless the chat is Full
        Access. A scheduled job in the headless runner has no computer tools at
        all, and this build has no input driver for Windows or macOS yet.
      </p>
    </SettingsSection>
  );
}
