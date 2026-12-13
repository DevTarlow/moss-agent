import {useState} from 'react';

import type {ModelStatus} from '@moss/core';

/**
 * The one setting this build has: where the model server is.
 *
 * It reports what the server says about itself rather than what the address looks
 * like, because the two disagree in the way that matters. A green dot over a
 * model whose template cannot render a tool call is the failure this card exists
 * to prevent — the person would be told everything was fine and then watch the
 * agent narrate edits it cannot make.
 */
export function ModelCard({
  initialUrl,
  scripted,
  onClose,
  onTest,
}: {
  initialUrl: string;
  scripted: boolean;
  onClose: () => void;
  onTest: (url: string) => Promise<ModelStatus>;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [status, setStatus] = useState<ModelStatus>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const test = async (): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    try {
      setStatus(await onTest(url));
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
              This build answers with the scripted turn; the address is saved
              for when the model is wired in.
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

        {status?.ok === true && status.tools === false ? (
          <p className="sheet-warn">
            This model's template cannot render tool calls, so it will answer in
            prose and never touch a file. Use a model whose template renders
            them, and start the server with <code>--jinja</code>.
          </p>
        ) : null}
      </div>
    </div>
  );
}
