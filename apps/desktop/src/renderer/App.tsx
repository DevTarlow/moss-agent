import {useState} from 'react';

import {Composer} from './Composer';
import {SettingsCard} from './SettingsCard';
import {Transcript} from './Transcript';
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

  return (
    <div className="shell">
      <header className="header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">Moss Agent</span>
        </div>
        <div className="header-meta">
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
          <span className="chip chip-quiet">
            core {agent.info?.coreVersion ?? '—'}
          </span>
        </div>
      </header>

      <main className="panes">
        <aside className="pane pane-rail">
          <div className="pane-head">
            <h2>Conversations</h2>
          </div>
          <button type="button" className="rail-new" onClick={agent.startNew}>
            New conversation
          </button>
          {agent.sessions.length === 0 ? (
            <p className="empty">
              Nothing here yet. A conversation appears once a turn writes its
              first line to disk.
            </p>
          ) : (
            <ul className="session-list">
              {agent.sessions.map((session) => (
                <li
                  key={session.id}
                  className={
                    session.id === agent.selectedId
                      ? 'session-item is-selected'
                      : 'session-item'
                  }
                  onClick={() => {
                    void agent.open(session.id);
                  }}
                >
                  <span className="session-title">{session.title}</span>
                  <span className="session-count">{session.messageCount}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="rail-foot">
            <span className="dot" aria-hidden="true" />
            one turn at a time
          </div>
        </aside>

        <section className="pane pane-chat">
          <div className="pane-head">
            <h2 className="chat-title">{title}</h2>
            {agent.problem === undefined ? null : (
              <span className="status-bad">{agent.problem}</span>
            )}
          </div>
          <Transcript
            scripted={agent.info?.scripted === true}
            events={agent.events}
            gates={agent.gates}
            live={agent.live}
            model={agent.model}
            start={agent.startServer}
            onRetry={() => {
              void agent.retryModel();
            }}
            onOpenSettings={() => {
              setShowModel(true);
            }}
            onAnswer={(callId, confirmed) => {
              void agent.answer(callId, confirmed);
            }}
          />
          <Composer
            disabled={agent.running}
            running={agent.running}
            onSend={(text) => {
              void agent.send(text);
            }}
            onStop={() => {
              void agent.stop();
            }}
          />
        </section>

        <aside className="pane pane-files">
          <div className="pane-head">
            <h2>Space</h2>
          </div>
          {agent.space.root === undefined ? (
            <p className="empty">
              No folder chosen. Every file tool is confined to the folder you
              pick here, and a path that leaves it is refused rather than
              resolved.
            </p>
          ) : (
            <>
              <p className="space-root" title={agent.space.root}>
                {agent.space.root.split('/').pop()}
              </p>
              {agent.space.problem === undefined ? null : (
                <p className="status-bad">{agent.space.problem}</p>
              )}
              <ul className="space-list">
                {agent.space.entries.map((entry) => (
                  <li
                    key={entry.name}
                    className={entry.dir ? 'space-dir' : 'space-file'}
                  >
                    {entry.name}
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="pane-foot">
            <button
              type="button"
              className="button-quiet"
              onClick={() => {
                void agent.chooseSpace();
              }}
            >
              {agent.space.root === undefined
                ? 'Choose a folder'
                : 'Change folder'}
            </button>
          </div>
        </aside>
      </main>

      {showModel ? (
        <SettingsCard
          agent={agent}
          onClose={() => {
            setShowModel(false);
          }}
        />
      ) : null}

      <footer className="statusbar">
        <span>{agent.status ?? 'Starting'}</span>
        <span className="statusbar-path" title={agent.info?.dataDir}>
          {agent.info?.dataDir ?? ''}
        </span>
      </footer>
    </div>
  );
}
