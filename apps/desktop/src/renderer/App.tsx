import {useEffect, useState} from 'react';

import type {AppInfo, SessionSummary} from '@moss/core';

import {latestUiEvent, onUiEvent} from './events';

/**
 * The window.
 *
 * Three panes, because they answer the three questions a person asks of an
 * agent like this: which conversations do I have, what did it say, and what
 * folder is it allowed to touch. Nothing here holds state that a file on disk
 * owns — the rail is a list the main process reads, and the transcript will be
 * the log a turn appended to — so a reload can never show something the
 * conversation does not contain.
 */
export function App() {
  const [info, setInfo] = useState<AppInfo>();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [status, setStatus] = useState<string>();

  useEffect(() => {
    void (async () => {
      const [loaded, listed] = await Promise.all([
        window.moss.call('app.info', undefined),
        window.moss.call('sessions.list', undefined),
      ]);
      setInfo(loaded);
      setSessions(listed);
    })();
  }, []);

  useEffect(() => {
    const first = latestUiEvent();
    if (first?.type === 'app.status') {
      setStatus(first.text);
    }
    return onUiEvent((event) => {
      if (event.type === 'app.status') {
        setStatus(event.text);
      }
    });
  }, []);

  return (
    <div className="shell">
      <header className="header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">Moss Agent</span>
        </div>
        <div className="header-meta">
          <span className="chip">{info?.modelUrl ?? 'no endpoint'}</span>
          <span className="chip chip-quiet">
            core {info?.coreVersion ?? '—'}
          </span>
        </div>
      </header>

      <main className="panes">
        <aside className="pane pane-rail">
          <div className="pane-head">
            <h2>Conversations</h2>
          </div>
          {sessions.length === 0 ? (
            <p className="empty">
              Nothing here yet. A conversation appears the moment a turn writes
              its first line to disk.
            </p>
          ) : (
            <ul className="session-list">
              {sessions.map((session) => (
                <li key={session.id}>
                  <span className="session-title">{session.title}</span>
                  <span className="session-count">{session.messageCount}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="rail-foot">
            <span className="dot" aria-hidden="true" />
            one conversation at a time
          </div>
        </aside>

        <section className="pane pane-chat">
          <div className="pane-head">
            <h2>New conversation</h2>
          </div>
          <div className="transcript">
            <div className="note">
              <h3>The turn machine lands next</h3>
              <p>
                This window is the shell. Typing here will stream an answer once
                the engine can run a turn — first against a scripted driver, so
                the log, the tool lines and the approval cards can be tested
                without a model behind them.
              </p>
            </div>
          </div>
          <div className="composer">
            <textarea
              rows={2}
              disabled
              placeholder="Ask anything — the composer opens when the engine can answer."
              aria-label="Message"
            />
            <button type="button" disabled>
              Send
            </button>
          </div>
        </section>

        <aside className="pane pane-files">
          <div className="pane-head">
            <h2>Space</h2>
          </div>
          <p className="empty">
            No folder chosen. Every file tool is confined to the folder you pick
            here, and a path that leaves it is refused rather than resolved.
          </p>
          <div className="pane-foot">
            <button type="button" disabled>
              Choose a folder
            </button>
          </div>
        </aside>
      </main>

      <footer className="statusbar">
        <span>{status ?? 'Starting'}</span>
        <span className="statusbar-path" title={info?.dataDir}>
          {info?.dataDir ?? ''}
        </span>
      </footer>
    </div>
  );
}
