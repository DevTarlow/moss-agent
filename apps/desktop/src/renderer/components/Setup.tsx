/**
 * The first run, in two questions.
 *
 * A fresh install is missing one thing the app cannot invent: a model server
 * that answers. The second question is how much the assistant may do.
 * Everything else has a sensible default and a home in Settings — including the
 * folder it works in, which is the app's own and not a choice — so the flow asks
 * these, writes as it goes, and closes.
 *
 * The rules that shape it:
 *
 * - **The server is the only required step.** Until the address answers and
 *   names a model, Continue stays disabled. The app does not start that server
 *   or download a model, so the step tests what the person has already started.
 * - **Access is a grant, not a mode.** Standard and Full assistant write the
 *   same `enabledTools` the switches in Settings show, and every switch stays on
 *   the one screen afterwards.
 * - **It writes as it goes.** Every control writes the moment it is used,
 *   exactly as Settings does, so quitting mid-flow loses only an unwritten
 *   answer.
 */
import {useCallback, useEffect, useState} from 'react';

import type {
  CapabilityPreset,
  ProfileCatalog,
  PublicSettings,
} from '@marimo/protocol';

import {chosenPreset} from '../capabilities.js';
import {describe} from '../describe.js';
import {ControlChoice} from './ControlChoice.js';
import {SetupModelServer} from './SetupModelServer.js';

type Stage = 'server' | 'access' | 'finish';

export function Setup({
  settings,
  onSettings,
  onFinish,
  onLater,
}: {
  settings: PublicSettings;
  /** Every write's own answer, so one copy of the settings is live. */
  onSettings: (next: PublicSettings) => void;
  /** Finishes the flow: the splash closes and the moss appears. */
  onFinish: () => void;
  /** Defers the rest. The splash treats this as "quit". */
  onLater: () => void;
}): React.JSX.Element {
  const [stage, setStage] = useState<Stage>('server');
  const [catalog, setCatalog] = useState<ProfileCatalog | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const loadCatalog = useCallback((): void => {
    setProblem(null);
    void window.marimo
      .call('profiles.catalog', {})
      .then((loaded) => {
        setCatalog(loaded);
      })
      .catch((failure: unknown) => {
        setProblem(describe(failure));
      });
  }, []);

  useEffect(() => {
    loadCatalog();
  }, [loadCatalog]);

  const presets = catalog?.controlPresets ?? [];
  const chosen = chosenPreset(presets, settings.profile.enabledTools);

  const choosePreset = (preset: CapabilityPreset): void => {
    setBusy(true);
    setProblem(null);
    void window.marimo
      .call('profiles.update', {patch: {enabledTools: preset.tools}})
      .then(() => {
        setBusy(false);
      })
      .catch((failure: unknown) => {
        setBusy(false);
        setProblem(describe(failure));
      });
  };

  if (stage === 'server') {
    return (
      <SetupModelServer
        settings={settings}
        onSettings={onSettings}
        onBack={() => undefined}
        onNext={() => setStage('access')}
        onLater={onLater}
      />
    );
  }

  if (stage === 'access') {
    return (
      <div className="setup-body">
        <h2>How much should it do?</h2>
        <p className="onboarding-lead">
          This decides which tools it may use. You can change any of them
          afterwards in Settings, and it still asks before changing a file or
          running a command.
        </p>
        {catalog === null ? (
          <p className="settings-muted">
            {problem ?? 'Reading the tool list…'}{' '}
            <button
              type="button"
              className="button button-quiet button-small"
              onClick={loadCatalog}
            >
              Try again
            </button>
          </p>
        ) : (
          <ControlChoice
            presets={presets}
            chosenId={chosen?.id}
            disabled={busy}
            onChoose={choosePreset}
          />
        )}
        <div className="setup-actions">
          <button
            type="button"
            className="button button-quiet"
            onClick={() => setStage('server')}
          >
            Back
          </button>
          <button
            type="button"
            className="button"
            onClick={() => setStage('finish')}
          >
            Continue
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="setup-body">
      <h2>You&rsquo;re ready</h2>
      <p className="onboarding-lead">
        {settings.modelReady
          ? 'The model server answers, and the assistant is ready to talk.'
          : 'The model server is not answering yet. Opening it will explain where to look.'}
      </p>
      <dl className="setup-summary">
        <div className="setup-summary-row">
          <dt>Model</dt>
          <dd>
            {settings.modelServerStatus.model ??
              'Whatever the endpoint reports first'}
          </dd>
        </div>
        <div className="setup-summary-row">
          <dt>Access</dt>
          <dd>{chosen?.label ?? 'A custom mix you set yourself'}</dd>
        </div>
      </dl>
      <div className="setup-actions">
        <button
          type="button"
          className="button button-quiet"
          onClick={() => setStage('access')}
        >
          Back
        </button>
        <button type="button" className="button" onClick={onFinish}>
          Start chatting
        </button>
      </div>
    </div>
  );
}
