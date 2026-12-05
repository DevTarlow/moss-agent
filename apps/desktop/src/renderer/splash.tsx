/**
 * The welcome window's entry point.
 *
 * The three questions are the same component the workspace uses, so there is one
 * first run rather than two that can drift. This file only supplies what the
 * splash has: the settings, the Spaces, and the two endings — finish, which the
 * main process turns into the moss, and later, which quits.
 */
import {StrictMode, useCallback, useEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';

import type {PublicSettings, Workspace} from '@marimo/protocol';

import {describe} from './describe.js';
import {Setup} from './components/Setup.js';
import type {SetupSession} from './components/Setup.js';

import './styles/tokens.css';
import './styles/global.css';
import './styles/settings.css';

document.documentElement.dataset['density'] = 'comfortable';

function Splash(): React.JSX.Element {
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(
    null,
  );
  const [problem, setProblem] = useState<string | null>(null);

  const loadWorkspaces = useCallback(async (): Promise<void> => {
    const state = await window.marimo.call('workspaces.list', {});
    setWorkspaces(state.workspaces);
    setActiveWorkspaceId(state.activeWorkspaceId);
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const loaded = await window.marimo.call('settings.get', {});
        setSettings(loaded.settings);
        await loadWorkspaces();
      } catch (failure) {
        setProblem(describe(failure));
      }
    })();
  }, [loadWorkspaces]);

  const loadWorkspace = useCallback(async () => {
    try {
      const state = await window.marimo.call('workspaces.add', {});
      setWorkspaces(state.workspaces);
      setActiveWorkspaceId(state.activeWorkspaceId);
      return {
        added: state.added,
        activeWorkspaceId: state.activeWorkspaceId,
      };
    } catch (failure) {
      setProblem(describe(failure));
      return {added: false, activeWorkspaceId: null};
    }
  }, []);

  const session: SetupSession = {
    workspaces,
    activeWorkspaceId,
    loadWorkspace,
  };

  if (settings === null) {
    return (
      <div className="splash-body">
        <p className="settings-muted">
          {problem ?? 'Starting Marimo Bot…'}
        </p>
      </div>
    );
  }

  return (
    <div className="splash-body">
      <header className="splash-head">
        <h1>Marimo Bot</h1>
        <p>Three questions, then it is yours.</p>
      </header>
      <Setup
        settings={settings}
        session={session}
        onSettings={setSettings}
        onFinish={() => {
          void window.marimo.call('app.finishSetup', {});
        }}
        onLater={() => {
          /*
           * "Set this up later" means the app is usable now: the moss appears
           * and the Model server card keeps saying what is missing. It does not
           * mean "hide the window and ask again next time".
           */
          void window.marimo.call('app.finishSetup', {});
        }}
      />
    </div>
  );
}

const container = document.getElementById('root');
if (container === null) {
  throw new Error('the splash has no #root to mount into');
}

createRoot(container).render(
  <StrictMode>
    <Splash />
  </StrictMode>,
);
