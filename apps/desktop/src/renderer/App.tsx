import {useEffect, useState} from 'react';

import {BotDialog} from './BotDialog';
import {CommandPalette} from './CommandPalette';
import {Composer} from './Composer';
import {ErrorBoundary} from './ErrorBoundary';
import {InspectorPane} from './InspectorPane';
import {Rail} from './Rail';
import {RoomDialog} from './RoomDialog';
import {SettingsCard} from './SettingsCard';
import {Transcript} from './Transcript';
import {GearIcon} from './icons';
import {useAgent} from './useAgent';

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
  const [showModel, setShowModel] = useState(false);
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

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setShowPalette(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);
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
          <button
            type="button"
            className="chip palette-trigger"
            title="Command palette (Ctrl/Cmd+K)"
            aria-label="Open command palette"
            onClick={() => {
              setShowPalette(true);
            }}
          >
            Search · ⌘K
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
            title={agent.info?.modelUrl ?? ''}
            onClick={() => {
              setShowModel(true);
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
            title="Settings"
            aria-label="Settings"
            onClick={() => {
              setShowModel(true);
            }}
          >
            <GearIcon />
          </button>
        </div>
      </header>
      <main className="panes">
        {/*
         * The boundary renders its children as they are, so the grid still has exactly
         * three children. It is here rather than around the whole shell so a pane that
         * throws leaves the header, the composer and the status line answering.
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

          <section className="pane pane-chat">
            <div className="pane-head">
              <div className="chat-head-title">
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
              </div>
              {agent.problem === undefined ? null : (
                <span className="status-bad" role="alert">
                  {agent.problem}
                </span>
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
                setShowModel(true);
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

          <aside className="pane pane-files">
            <InspectorPane
              agent={agent}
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

      {showModel ? (
        <SettingsCard
          agent={agent}
          onClose={() => {
            setShowModel(false);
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
          onOpenSettings={() => {
            setShowModel(true);
          }}
          onNewBot={() => {
            setShowNewBot(true);
          }}
          onNewRoom={() => {
            setShowNewRoom(true);
          }}
        />
      ) : null}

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
