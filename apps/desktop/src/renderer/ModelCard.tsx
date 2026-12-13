import {useState} from 'react';

import type {ModelStatus, SetupReport} from '@moss/core';

/**
 * The one setting this build has: where the model server is.
 *
 * It reports what the server says about itself rather than what the address looks
 * like, because the two disagree in the way that matters. A green dot over a
 * model whose template cannot render a tool call is the failure this card exists
 * to prevent — the person would be told everything was fine and then watch the
 * agent narrate edits it cannot make.
 */
/** Copying without a permission prompt: the window is the only writer here. */
function copy(text: string): void {
  void navigator.clipboard.writeText(text).catch(() => undefined);
}

export function ModelCard({
  initialUrl,
  scripted,
  onClose,
  onTest,
  onSetup,
}: {
  initialUrl: string;
  scripted: boolean;
  onClose: () => void;
  onTest: (url: string) => Promise<ModelStatus>;
  /** The diagnosis, computed in the main process beside the values it describes. */
  onSetup: () => Promise<SetupReport>;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [status, setStatus] = useState<ModelStatus>();
  const [report, setReport] = useState<SetupReport>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const test = async (): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    try {
      const next = await onTest(url);
      setStatus(next);
      setReport(await onSetup());
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="sheet-backdrop"
      onClick={() => {
        onClose();
      }}
    >
      <div
        className="sheet"
        role="dialog"
        aria-label="Model server"
        onClick={(event) => {
          event.stopPropagation();
        }}
      >
        <div className="sheet-head">
          <h2>Model server</h2>
          <button type="button" className="button-quiet" onClick={onClose}>
            Close
          </button>
        </div>

        <p className="sheet-note">
          The app does not start or download a model. Point it at the server you
          run — llama.cpp on port 8080 by default — and it reads back the model
          and the context window from there.
        </p>

        <label className="field">
          <span>Address</span>
          <input
            className="field-input"
            value={url}
            spellCheck={false}
            onChange={(event) => {
              setUrl(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void test();
              }
            }}
          />
        </label>

        <div className="sheet-actions">
          <button
            type="button"
            className="button-primary"
            disabled={busy}
            onClick={() => {
              void test();
            }}
          >
            {busy ? 'Checking…' : 'Test connection'}
          </button>
          {scripted ? (
            <span className="status-quiet">
              This build answers with the scripted turn, so nothing is sent to
              that server. The address is still saved and still tested.
            </span>
          ) : null}
        </div>

        {problem === undefined ? null : <p className="status-bad">{problem}</p>}

        {status === undefined ? null : status.ok ? (
          <dl className="facts">
            <dt>Model</dt>
            <dd>{status.model ?? '(the server did not name one)'}</dd>
            <dt>Context window</dt>
            <dd>
              {status.contextTokens === undefined
                ? 'unknown'
                : `${status.contextTokens} tokens`}
              {status.contextSource === 'settings'
                ? ' (assumed)'
                : ' (from the server)'}
            </dd>
            <dt>Tool calls</dt>
            <dd>
              {status.tools === undefined
                ? 'the server did not say'
                : status.tools
                  ? 'supported by this model template'
                  : 'not supported by this model template'}
            </dd>
          </dl>
        ) : (
          <p className="status-bad">
            {status.error ?? 'That address did not answer.'}
          </p>
        )}

        {report === undefined ? null : <Setup report={report} onCopy={copy} />}
      </div>
    </div>
  );
}

/**
 * What is wrong, and who fixes it.
 *
 * Drawn in the order the report came in, which is worst first: somebody who opens
 * this card has a reason, and should not read three green lines before the sentence
 * that matters. The order is the report's rather than this component's because it is
 * the report that is tested — a card that re-sorted would be a second copy of the rule,
 * and the copy that drifts is the one nobody runs.
 *
 * Each row names an owner. A launch flag, a build or a download cannot be fixed from
 * here, so those come with the command to paste; the ones the app has already handled
 * are stated too, so nobody goes hunting for a flag that is covered.
 */
function Setup({
  report,
  onCopy,
}: {
  report: SetupReport;
  onCopy: (text: string) => void;
}) {
  return (
    <div className="setup">
      <h3>This server</h3>
      <ul className="setup-list">
        {report.checks.map((check) => (
          <li key={check.id} className={`setup-row setup-${check.state}`}>
            <span className="setup-dot" aria-hidden="true" />
            <div>
              <p className="setup-title">{check.title}</p>
              <p className="setup-detail">{check.detail}</p>
              {check.fix === undefined ? null : (
                <p className="setup-detail setup-fix">{check.fix}</p>
              )}
            </div>
          </li>
        ))}
      </ul>

      {report.profile === undefined ? null : (
        <>
          <h3>What a turn sends for this model</h3>
          {report.mode === undefined ? null : (
            <p className="setup-detail">
              <strong>{report.mode.label}.</strong> {report.mode.note}
            </p>
          )}
          <div className="setup-command">
            <pre>{report.profile.server.command}</pre>
            <button
              type="button"
              className="button-quiet"
              onClick={() => {
                onCopy(report.profile?.server.command ?? '');
              }}
            >
              Copy the command
            </button>
          </div>
          <ul className="setup-notes">
            {report.profile.server.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
