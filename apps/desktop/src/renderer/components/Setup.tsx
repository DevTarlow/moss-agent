/**
 * The first run, in three questions.
 *
 * A fresh install is missing two things the app cannot invent: a model server
 * that answers, and a folder to work in. The third question is how much the
 * assistant may do. Everything else has a sensible default and a home in
 * Settings, so the flow asks these, writes as it goes, and closes.
 *
 * The rules that shape it:
 *
 * - **The server is the only required step.** Until the address answers and
 *   names a model, Continue stays disabled. The app does not start that server
 *   or download a model, so the step tests what the person has already started.
 * - **The folder defaults to one the app made.** Skipping the step keeps the
 *   starter Space; picking one moves the rail there and opens the first chat
 *   in it.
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
  Workspace,
} from '@marimo/protocol';

import {chosenPreset} from '../capabilities.js';
import {describe} from '../describe.js';
import {ControlChoice} from './ControlChoice.js';
import {SetupModelServer} from './SetupModelServer.js';

type Stage = 'server' | 'space' | 'access' | 'finish';

/**
 * What the flow needs from the window it runs in.
 *
 * A narrow shape rather than the whole `AgentController`, because the splash
 * window has no transcript, no sessions and no turns — it only needs to know
 * which Spaces exist and how to add one.
 */
export interface SetupSession {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  loadWorkspace: () => Promise<{
    added: boolean;
    activeWorkspaceId: string | null;
  }>;
}

export function Setup({
  settings,
  session,
  onSettings,
  onFinish,
  onLater,
}: {
  settings: PublicSettings;
  /** The Spaces this window can see, and the way to add one. */
  session: SetupSession;
  /** Every write's own answer, so one copy of the settings is live. */
  onSettings: (next: PublicSettings) => void;
  /**
   * Finishes the flow.
   *
   * The argument is the Space the person chose, when they chose one: the
   * workspace opens a new chat there rather than leaving them in the starter
   * conversation the app made before the flow ran. The splash ignores it and
   * hands over to the moss instead.
   */
  onFinish: (pickedSpaceId?: string) => void;
  /** Defers the rest. The splash treats this as "quit"; the workspace, as "close". */
  onLater: () => void;
}): React.JSX.Element {
  const [stage, setStage] = useState<Stage>('server');
  const [catalog, setCatalog] = useState<ProfileCatalog | null>(null);
  /** The Space the person chose here, if they chose one. */
  const [pickedSpaceId, setPickedSpaceId] = useState<string | null>(null);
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

  const pickSpace = async (): Promise<void> => {
    setProblem(null);
    try {
      const answer = await session.loadWorkspace();
      if (answer.added) {
        setPickedSpaceId(answer.activeWorkspaceId);
      }
    } catch (failure) {
      setProblem(describe(failure));
    }
  };

  if (stage === 'server') {
    return (
      <SetupModelServer
        settings={settings}
        onSettings={onSettings}
        onBack={() => undefined}
        onNext={() => setStage('space')}
        onLater={onLater}
      />
    );
  }

  if (stage === 'space') {
    const chosenSpace =
      pickedSpaceId === null
        ? undefined
        : session.workspaces.find((space) => space.id === pickedSpaceId);
    const current =
      chosenSpace?.path ??
      session.workspaces.find((space) => space.id === session.activeWorkspaceId)
        ?.path ??
      'the folder the app started in';
    return (
      <div className="setup-body">
        <h2>Where should it work?</h2>
        <p className="onboarding-lead">
          Its files, documents and code live in a folder called a Space. You can
          add another whenever you like, and switch between them in the rail.
        </p>
        <p className="settings-muted">Now: {current}</p>
        {problem !== null && <p className="settings-problem">{problem}</p>}
        <div className="setup-actions">
          <button
            type="button"
            className="button button-quiet"
            onClick={() => {
              void pickSpace();
            }}
          >
            Choose a folder…
          </button>
          <button
            type="button"
            className="button"
            onClick={() => setStage('access')}
          >
            Continue
          </button>
        </div>
      </div>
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
            onClick={() => setStage('space')}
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
          <dt>Space</dt>
          <dd>
            {session.workspaces.find(
              (space) => space.id === session.activeWorkspaceId,
            )?.name ?? 'The starter folder'}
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
        <button
          type="button"
          className="button"
          onClick={() => onFinish(pickedSpaceId ?? undefined)}
        >
          Start chatting
        </button>
      </div>
    </div>
  );
}
