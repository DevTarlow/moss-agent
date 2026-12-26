import {useEffect, useState} from 'react';

import {AdoptionNotice} from './AdoptionNotice';
import {BotDialog} from './BotDialog';
import {CommandPalette} from './CommandPalette';
import {Composer} from './Composer';
import {ConfirmDialog} from './ConfirmDialog';
import {ErrorBoundary} from './ErrorBoundary';
import {InspectorPane} from './InspectorPane';
import {PaneSplitter} from './PaneSplitter';
import {Rail} from './Rail';
import {RoomDialog} from './RoomDialog';
import {SettingsCard, type SettingsSection} from './SettingsCard';
import {Transcript} from './Transcript';
import {GearIcon, InspectorIcon, RailIcon} from './icons';
import {useAgent} from './useAgent';
import {usePanes} from './usePanes';

/**
 * The window.
 *
 * Three panes, because they answer the three questions a person asks of an agent
 * like this: which conversations do I have, what did it say, and what folder is it
 * allowed to touch. Nothing here holds state that a file owns — the rail is a list
 * the main process reads, and the transcript is the log a turn appended to — so a
 * reload can never show something the conversation does not contain.
 */
export function App() {
  const agent = useAgent();
  /*
   * The frame: how wide each side pane is and whether it is open. Remembered in the
   * settings document beside the theme, because both are the app's own shape rather than a
   * conversation's — so a reload finds the window the way it was left.
   */
  const panes = usePanes({
    load: agent.settings,
    save: async (next) => agent.saveSettings({panes: next}),
  });
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection | null>(null);
  const [settingsRefreshKey, setSettingsRefreshKey] = useState(0);
  const [adoptionDismissed, setAdoptionDismissed] = useState(false);
  const [showNewBot, setShowNewBot] = useState(false);
  const [showNewRoom, setShowNewRoom] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [pendingInsert, setPendingInsert] = useState<{
    text: string;
    seq: number;
  }>();

  useEffect(() => {
    if (agent.command?.name === 'command-palette') {
      setShowPalette(true);
    }
  }, [agent.command]);

  const isMac =
    typeof navigator !== 'undefined' &&
    /mac/i.test(navigator.platform || navigator.userAgent);
  const modKey = isMac ? '⌘' : 'Ctrl+';
  const defaultSettingsSection: SettingsSection =
    agent.model?.ok === false ? 'model' : 'appearance';

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setShowPalette(true);
      } else if ((event.ctrlKey || event.metaKey) && event.key === ',') {
        event.preventDefault();
        setSettingsSection((prev) => prev ?? defaultSettingsSection);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [defaultSettingsSection]);
  const activeBot = agent.bots.find((bot) => bot.id === agent.shownBotId);
  const model = agent.model;
  const window2048 =
    model?.contextTokens === undefined
      ? undefined
      : `${Math.round(model.contextTokens / 1024)}K`;
  /*
   * The last path segment, because a llama.cpp server reports the file it loaded
   * — a path as long as the header is wide, and the filename is the part that
   * distinguishes one model from another.
   */
  const modelName = model?.model?.split('/').pop();
  const badge =
    model === undefined
      ? 'checking the server'
      : model.ok
        ? `${modelName ?? 'a model'} · ${window2048 ?? '?'}`
        : 'model server not answering';
  const selected = agent.sessions.find(
    (session) => session.id === agent.selectedId,
  );
  const title = selected?.title ?? 'New conversation';
  const roomMembers =
    selected?.kind === 'room' && selected.memberBotIds !== undefined
      ? agent.bots.filter((b) => selected.memberBotIds!.includes(b.id))
      : agent.bots;

  return (
    <div className="shell">
      <header className="header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">Moss Agent</span>
        </div>
        <div className="header-meta">
          {/*
           * The two doors to a pane nobody can see. Collapsing is a click on the pane's
           * own edge away — the drag line's double-click resets a width — but nothing on
           * screen can bring a hidden pane back, so the way back is here, always in the
           * same place. `aria-expanded` rather than a name that changes: a button called
           * "Hide the rail" is called "Show the rail" a moment later, and a screen reader
           * reads a list of controls that rename themselves as it lists them.
           */}
          <button
            type="button"
            className={panes.railOpen ? 'icon-button' : 'icon-button is-off'}
            aria-label="Spaces and conversations"
            aria-expanded={panes.railOpen}
            title={panes.railOpen ? 'Hide the rail' : 'Show the rail'}
            onClick={() => {
              panes.toggle('rail');
            }}
          >
            <RailIcon />
          </button>
          <button
            type="button"
            className={
              panes.inspectorOpen ? 'icon-button' : 'icon-button is-off'
            }
            aria-label="Files, bots and activity"
            aria-expanded={panes.inspectorOpen}
            title={panes.inspectorOpen ? 'Hide the panel' : 'Show the panel'}
            onClick={() => {
              panes.toggle('inspector');
            }}
          >
            <InspectorIcon />
          </button>
          <button
            type="button"
            className="chip palette-trigger"
            title={`Command palette (${modKey}K)`}
            aria-label="Open command palette"
            onClick={() => {
              setShowPalette(true);
            }}
          >
            Search · {modKey}K
          </button>
          {agent.info?.scripted === true ? (
            <span className="chip chip-warn">scripted turn</span>
          ) : null}
          <button
            type="button"
            className={
              model?.ok === true
                ? 'chip chip-button chip-good'
                : 'chip chip-button chip-bad'
            }
            title={model?.url ?? agent.info?.modelUrl ?? ''}
            onClick={() => {
              setSettingsSection('model');
            }}
          >
            {badge}
          </button>
          {/*
           * The explicit way in. The badge above opens the same screen, because a
           * status a person wants to change should answer to being clicked, but a
           * dot that also happens to be a door is not a thing anybody can find —
           * so the door is drawn as one, in the corner where doors are.
           */}
          <button
            type="button"
            className="icon-button"
            title={`Settings (${modKey},)`}
            aria-label="Settings"
            onClick={() => {
              setSettingsSection(defaultSettingsSection);
            }}
          >
            <GearIcon />
          </button>
        </div>
      </header>
      {agent.info?.adoption !== undefined && !adoptionDismissed ? (
        <AdoptionNotice
          report={agent.info.adoption}
          onDismiss={() => {
            setAdoptionDismissed(true);
          }}
        />
      ) : null}
      <main
        className="panes"
        ref={panes.containerRef}
        style={panes.style}
        data-rail={panes.railOpen ? 'open' : 'closed'}
        data-inspector={panes.inspectorOpen ? 'open' : 'closed'}
      >
        {/*
         * The boundary renders its children as they are, so the grid still has exactly the
         * five children it places by name. It is here rather than around the whole shell so
         * a pane that throws leaves the header, the composer and the status line answering.
         */}
        <ErrorBoundary>
          <Rail
            agent={agent}
            onNewBot={() => {
              setShowNewBot(true);
            }}
            onNewRoom={() => {
              setShowNewRoom(true);
            }}
          />

          {panes.railOpen ? (
            <PaneSplitter side="rail" {...panes.handleFor('rail')} />
          ) : null}

          <section className="pane pane-chat">
            <div className="pane-head">
              <div className="chat-head-title">
                {selected?.kind === 'room' ? (
                  <>
                    <h2 className="chat-title">{title}</h2>
                    <span className="chip">
                      Room · {String(roomMembers.length)} bots
                    </span>
                  </>
                ) : (
                  <>
                    {activeBot === undefined ? null : (
                      <span
                        className={`bot-dot bot-dot-sm bot-color-${activeBot.avatar.color}`}
                        aria-hidden="true"
                      >
                        {activeBot.avatar.glyph}
                      </span>
                    )}
                    <h2 className="chat-title">{title}</h2>
                    {activeBot !== undefined && activeBot.id !== 'moss' ? (
                      <span className="chip">{activeBot.name}</span>
                    ) : null}
                  </>
                )}
              </div>
              {agent.problem === undefined ? null : (
                <div className="problem-banner" role="alert">
                  <span className="status-bad">{agent.problem}</span>
                  <button
                    type="button"
                    className="button-quiet problem-dismiss"
                    aria-label="Dismiss error"
                    onClick={agent.clearProblem}
                  >
                    Dismiss
                  </button>
                </div>
              )}
            </div>
            <Transcript
              scripted={agent.info?.scripted === true}
              events={agent.events}
              gates={agent.gates}
              questions={agent.questions}
              bots={agent.bots}
              interrupted={agent.interrupted}
              live={agent.live}
              model={agent.model}
              start={agent.startServer}
              running={agent.running}
              onRetry={() => {
                void agent.retryModel();
              }}
              onOpenSettings={() => {
                setSettingsSection('model');
              }}
              onAnswer={(callId, confirmed) => {
                void agent.answer(callId, confirmed);
              }}
              onAnswerQuestion={(callId, answerText) => {
                void agent.answerQuestion(callId, answerText);
              }}
              onOpenSession={(sessionId) => {
                void agent.open(sessionId);
              }}
              onRunAgain={(text) => {
                void agent.send(text);
              }}
              onUndo={(checkpointId, force) =>
                agent.undoCheckpoint(checkpointId, force)
              }
              onResumeInterrupted={() => {
                void agent.send('Continue where you left off.');
              }}
              onDismissInterrupted={() => {
                void agent.dismissInterrupted();
              }}
            />
            <Composer
              running={agent.running}
              planMode={agent.planMode}
              mentionBots={roomMembers}
              pendingInsert={pendingInsert}
              onTogglePlan={() => {
                agent.setPlanMode((prev) => !prev);
              }}
              onSend={(text) => {
                void agent.send(text);
              }}
              onSteer={(text) => {
                void agent.steer(text);
              }}
              onStop={() => {
                void agent.stop();
              }}
            />
          </section>

          {panes.inspectorOpen ? (
            <PaneSplitter side="inspector" {...panes.handleFor('inspector')} />
          ) : null}

          <aside className="pane pane-files">
            <InspectorPane
              agent={agent}
              refreshKey={settingsRefreshKey}
              onMentionFile={(relativePath) => {
                setPendingInsert((prev) => ({
                  text: `\`${relativePath}\``,
                  seq: (prev?.seq ?? 0) + 1,
                }));
              }}
            />
          </aside>
        </ErrorBoundary>
      </main>

      {settingsSection !== null ? (
        <SettingsCard
          agent={agent}
          initialSection={settingsSection}
          adoption={adoptionDismissed ? undefined : agent.info?.adoption}
          onDismissAdoption={() => {
            setAdoptionDismissed(true);
          }}
          onClose={() => {
            setSettingsSection(null);
            setSettingsRefreshKey((k) => k + 1);
          }}
        />
      ) : null}

      {showNewBot ? (
        <BotDialog
          agent={agent}
          onClose={() => {
            setShowNewBot(false);
          }}
        />
      ) : null}

      {showNewRoom ? (
        <RoomDialog
          agent={agent}
          onClose={() => {
            setShowNewRoom(false);
          }}
        />
      ) : null}

      {showPalette ? (
        <CommandPalette
          agent={agent}
          onClose={() => {
            setShowPalette(false);
          }}
          onOpenSettings={(section) => {
            setSettingsSection(section ?? defaultSettingsSection);
          }}
          onNewBot={() => {
            setShowNewBot(true);
          }}
          onNewRoom={() => {
            setShowNewRoom(true);
          }}
        />
      ) : null}

      {agent.confirmRequest === undefined ? null : (
        <ConfirmDialog
          key={agent.confirmRequest.id}
          request={agent.confirmRequest}
          onDecide={agent.resolveConfirm}
        />
      )}

      <footer className="statusbar">
        {/*
         * The one line the main process pushes: "Ready." at load. A polite region
         * rather than decoration, because it is the only thing that says the app came
         * up, and a window that is silent is a window a screen reader user cannot
         * tell from one that crashed.
         */}
        <span role="status">{agent.status ?? 'Starting'}</span>
        <span className="statusbar-path" title={agent.info?.dataDir}>
          {agent.info?.dataDir ?? ''}
        </span>
      </footer>
    </div>
  );
}
