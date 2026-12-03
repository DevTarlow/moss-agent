/**
 * The Usage card: what this bot's turns used, and what the app knows they cost.
 *
 * Read from the canonical logs through `usage.report`, now and then, rather than
 * live: a cost that ticked while a turn streamed would be a number the person
 * cannot reconcile with anything. The card is a report, not a control, and the
 * only action it names is where to add a price.
 *
 * Two unknowns are drawn differently. A model nobody priced shows its tokens and
 * "not priced"; a provider that reports no token counts shows "no usage
 * reported". Neither is a zero, and a local turn says it runs on this computer
 * rather than claiming it was free at a price.
 */
import {useEffect, useState} from 'react';

import type {UsageReport, UsageTotals} from '@marimo/protocol';

import {describe} from '../describe.js';
import {formatCost, formatTokenPrice, formatTokens} from '../money.js';

const PERIODS = [
  ['Today', 'today'],
  ['7 days', 'week'],
  ['30 days', 'month'],
  ['All time', 'all'],
] as const;

function turnsLabel(turns: number): string {
  return turns === 1 ? '1 turn' : `${formatTokens(turns)} turns`;
}

/**
 * The cost cell.
 *
 * `unpriced` is the count of turns whose tokens were real and whose model had no
 * price. When every turn is in that state the cell says so rather than showing
 * `$0`; when some are, the priced part is the figure and the rest is named.
 */
function costLabel(totals: UsageTotals, localTurns: number): string {
  if (totals.totalTokens === 0 && totals.turns > 0) {
    return 'No usage reported';
  }
  if (totals.unpricedTurns === 0) {
    return formatCost(totals.costMicroUsd);
  }
  if (totals.unpricedTurns === totals.turns) {
    return totals.turns === localTurns && localTurns > 0
      ? 'This computer'
      : 'Not priced';
  }
  return `${formatCost(totals.costMicroUsd)} + ${String(totals.unpricedTurns)} unpriced`;
}

export function UsageCard({profileId}: {profileId: string}): React.JSX.Element {
  const [report, setReport] = useState<UsageReport | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setReport(null);
    setProblem(null);
    window.marimo
      .call('usage.report', {profileId})
      .then((next) => {
        if (live) {
          setReport(next);
        }
      })
      .catch((failure: unknown) => {
        if (live) {
          setProblem(describe(failure));
        }
      });
    return () => {
      live = false;
    };
  }, [profileId]);

  if (problem !== null) {
    return <p className="settings-problem">{problem}</p>;
  }
  if (report === null) {
    return <p className="settings-muted">Reading the logs…</p>;
  }

  return (
    <div className="usage-card" data-usage-card="">
      {report.install.turns > 0 && (
        <div className="usage-summary" data-usage-summary="">
          <span className="usage-summary-label">All bots</span>
          <span>{turnsLabel(report.install.turns)}</span>
          <span>{formatTokens(report.install.totalTokens)} tokens</span>
          <span className="usage-summary-cost">
            {costLabel(report.install, report.install.localTurns)}
          </span>
        </div>
      )}

      <div className="usage-periods">
        {PERIODS.map(([label, key]) => (
          <div className="usage-period" key={key} data-usage-period={key}>
            <span className="usage-period-label">{label}</span>
            <span className="usage-period-turns">
              {turnsLabel(report[key].turns)}
            </span>
            <span className="usage-period-tokens">
              {formatTokens(report[key].totalTokens)} tokens
            </span>
            <span className="usage-period-cost">
              {costLabel(report[key], report[key].localTurns)}
            </span>
          </div>
        ))}
      </div>

      {report.all.turns === 0 ? (
        <p className="settings-muted">
          {report.install.turns === 0
            ? 'No turn has finished yet.'
            : 'This bot has no finished turn yet.'}
        </p>
      ) : (
        <>
          <h4 className="usage-heading">By model</h4>
          <div className="usage-table" data-usage-models="">
            <div className="usage-row is-head">
              <span>Model</span>
              <span>Turns</span>
              <span>Tokens</span>
              <span>Price</span>
              <span>Cost</span>
            </div>
            {report.byModel.map((row) => (
              <div
                className="usage-row"
                key={`${row.provider}/${row.model}`}
                data-usage-model={row.model}
              >
                <span className="usage-model">
                  {row.model}
                  <em>{row.provider === 'local' ? 'This computer' : row.provider}</em>
                </span>
                <span>{formatTokens(row.turns)}</span>
                <span>
                  {formatTokens(row.promptTokens)} in ·{' '}
                  {formatTokens(row.completionTokens)} out
                </span>
                <span>
                  {row.price === undefined
                    ? '—'
                    : row.provider === 'local'
                      ? 'This computer'
                      : formatTokenPrice(row.price)}
                </span>
                <span>{costLabel(row, row.localTurns)}</span>
              </div>
            ))}
          </div>

          <h4 className="usage-heading">By conversation</h4>
          <ul className="usage-conversations">
            {report.byConversation.slice(0, 8).map((row) => (
              <li key={row.sessionId}>
                <span className="usage-conversation-title">{row.title}</span>
                <span>
                  {turnsLabel(row.turns)}
                  {' · '}
                  {formatTokens(row.totalTokens)} tokens
                </span>
                <span>
                  {row.unpricedTurns === row.turns
                    ? 'Not priced'
                    : formatCost(row.costMicroUsd)}
                </span>
              </li>
            ))}
          </ul>

          {report.unattended.turns > 0 && (
            <p className="settings-muted">
              {turnsLabel(report.unattended.turns)} came from scheduled jobs, and
              cost{' '}
              {costLabel(report.unattended, report.unattended.localTurns)}.
            </p>
          )}
        </>
      )}

      <p className="settings-why">
        Dollar figures are the price each turn was <em>started</em> under, from
        the endpoint’s own listing or the price you typed in Settings → Model
        server. A turn that has no price is counted by tokens only, and a local
        server has no bill to cost.
      </p>
    </div>
  );
}
