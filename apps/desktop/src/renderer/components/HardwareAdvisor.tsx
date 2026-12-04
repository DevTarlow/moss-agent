/**
 * Settings → Model server: the setup this computer can hold.
 *
 * The app starts no chat model, so this panel cannot start one either. What it
 * does is read the machine, hold 1 GB of its VRAM back, pick the OpenBMB tier
 * that fits and print the command — the missing half of "point Settings at your
 * server", which used to be a command for one developer's machine.
 *
 * The four tiers are a switcher rather than a paragraph so the difference
 * between them is visible: a person deciding whether a card upgrade matters can
 * see what the next tier would buy, and the line under it says plainly when
 * that tier would not fit here. The detector is called when the card is open,
 * not when the window opens, because `system_profiler` is slow on a Mac and a
 * folded card owes nobody a probe.
 */
import {useEffect, useState} from 'react';

import {SETUP_TIER_LABELS} from '@marimo/protocol';
import type {
  CompanionModelSuggestion,
  HardwareAdvisorReport,
  ModelSuggestion,
  PublicSettings,
  SetupTierId,
} from '@marimo/protocol';

import {copyLabel, useCopy} from '../clipboard.js';
import {describe} from '../describe.js';
import {
  describeBudget,
  describeFit,
  describeHardware,
  secondPortApplied,
  secondPortPatch,
} from '../hardware-copy.js';

export function HardwareAdvisor({
  settings,
  variant,
  active = true,
  onSettings,
}: {
  settings: PublicSettings;
  /**
   * `full` is the Settings card — switcher, companions, apply button. `compact`
   * is the first run's server step, where the question is only "what do I
   * launch" and the rest belongs to the card it leads to.
   */
  variant: 'full' | 'compact';
  /** False while the card is folded, so a closed card does not probe the machine. */
  active?: boolean;
  /** The write's own answer, so this panel and the window cannot disagree. */
  onSettings: (next: PublicSettings) => void;
}): React.JSX.Element {
  const [report, setReport] = useState<HardwareAdvisorReport | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [selectedTier, setSelectedTier] = useState<SetupTierId | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyProblem, setApplyProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!active) {
      return;
    }
    let cancelled = false;
    setProblem(null);
    void window.marimo
      .call('hardware.detect', {})
      .then((next) => {
        if (!cancelled) {
          setReport(next);
        }
      })
      .catch((failure) => {
        if (!cancelled) {
          setProblem(describe(failure));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active]);

  if (report === null) {
    return (
      <div className="server-advisor" data-hardware-advisor="">
        <p className="server-advisor-head">
          Recommended setup for this computer
        </p>
        <p className="settings-muted">
          {problem ?? 'Looking at this computer’s graphics and memory…'}
        </p>
      </div>
    );
  }

  const chosen = selectedTier ?? report.recommendation.tier;
  const recommendation =
    report.tiers.find((entry) => entry.tier === chosen) ??
    report.recommendation;
  const companion = recommendation.companionModels.find(
    (model) => model.routingTarget === 'capabilities.vision',
  );
  const applied =
    companion !== undefined && secondPortApplied(settings, companion);
  const plan =
    companion === undefined ? undefined : secondPortPatch(settings, companion);

  const applyPorts = async (): Promise<void> => {
    if (plan === undefined || !plan.ok) {
      return;
    }
    setApplying(true);
    setApplyProblem(null);
    try {
      const {settings: updated} = await window.marimo.call('settings.set', {
        patch: plan.patch,
      });
      onSettings(updated);
      setSelectedTier(recommendation.tier);
    } catch (failure) {
      setApplyProblem(describe(failure));
    } finally {
      setApplying(false);
    }
  };

  return (
    <div
      className="server-advisor"
      data-hardware-advisor=""
      data-hardware-tier={recommendation.tier}
    >
      <p className="server-advisor-head">Recommended setup for this computer</p>
      <p className="server-advisor-facts">{describeHardware(report.profile)}</p>
      <em className="settings-why">{describeBudget(report.profile)}</em>

      {variant === 'full' && (
        <div
          className="server-advisor-tiers"
          role="group"
          aria-label="Setups to compare"
        >
          {report.tiers.map((tier) => (
            <button
              key={tier.tier}
              type="button"
              className="server-advisor-tier"
              aria-pressed={tier.tier === chosen}
              onClick={() => {
                setSelectedTier(tier.tier);
              }}
            >
              <span>{SETUP_TIER_LABELS[tier.tier]}</span>
              {tier.tier === report.recommendation.tier && (
                <em>this computer</em>
              )}
            </button>
          ))}
        </div>
      )}

      <div className="server-advisor-body">
        <p className="server-advisor-title">{recommendation.title}</p>
        <p className="settings-muted">{recommendation.summary}</p>
        <p className="settings-why">
          {describeFit(recommendation, report.profile)}
        </p>

        <ModelBlock model={recommendation.primaryModel} />
        {variant === 'full' &&
          recommendation.companionModels.map((model) => (
            <ModelBlock key={`${model.name}:${model.role}`} model={model} />
          ))}

        {variant === 'full' && (
          <p className="settings-why">{recommendation.sampling.note}</p>
        )}

        {variant === 'full' && companion !== undefined && (
          <div className="server-advisor-apply">
            {applied ? (
              <p className="settings-why">
                Pictures use the server at {companion.baseUrl}.
                {settings.routing.enabled
                  ? ' Quick follows it when that tier has no model of its own.'
                  : ' Routing is off, so only the pictures row was pointed here.'}
              </p>
            ) : (
              <>
                <button
                  type="button"
                  className="button button-quiet button-small"
                  disabled={applying || plan === undefined || !plan.ok}
                  onClick={() => {
                    void applyPorts();
                  }}
                >
                  {applying
                    ? 'Applying…'
                    : 'Apply Vision / Quick routing ports'}
                </button>
                {plan !== undefined && !plan.ok && (
                  <p className="settings-why">{plan.problem}</p>
                )}
                {plan !== undefined && plan.ok && (
                  <p className="settings-why">
                    Points Reading pictures at {companion.baseUrl}
                    {settings.routing.enabled
                      ? ', and Quick when it has no model of its own'
                      : ''}
                    . The chat endpoint stays on :8080.
                  </p>
                )}
              </>
            )}
            {applyProblem !== null && (
              <p className="settings-problem">{applyProblem}</p>
            )}
          </div>
        )}

        {variant === 'compact' && (
          <p className="settings-why">
            Settings → Model server compares the other setups and has the
            command for the picture server.
          </p>
        )}
      </div>
    </div>
  );
}

/** One model, its command and the button that puts it on the clipboard. */
function ModelBlock({
  model,
}: {
  model: ModelSuggestion | CompanionModelSuggestion;
}): React.JSX.Element {
  const notes = 'notes' in model ? model.notes : undefined;
  return (
    <div className="server-advisor-model">
      <div className="server-advisor-model-head">
        <span className="settings-tool">
          {model.name} · {model.quant}
        </span>
        <em className="settings-why">{model.role}</em>
      </div>
      {model.command !== undefined && (
        <>
          <pre className="model-server-command">
            <code>{model.command}</code>
          </pre>
          <div className="server-advisor-actions">
            <CopyCommand label={model.name} command={model.command} />
          </div>
        </>
      )}
      {notes !== undefined && <p className="settings-why">{notes}</p>}
    </div>
  );
}

/** The copy state machine is the shared one, so a failure still says so. */
function CopyCommand({
  label,
  command,
}: {
  label: string;
  command: string;
}): React.JSX.Element {
  const {state, copy} = useCopy();
  return (
    <button
      type="button"
      className="button button-quiet button-small"
      aria-label={`Copy the ${label} command`}
      onClick={() => {
        copy(command);
      }}
    >
      {copyLabel(state)}
    </button>
  );
}
