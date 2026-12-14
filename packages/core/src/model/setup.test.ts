import {describe, expect, it} from 'vitest';

import type {ModelStatus} from './probe.js';
import {setupReport} from './setup.js';

const SERVED = 'MiniCPM5-15B-A2.5B-Q4_K_M.gguf';

function status(overrides: Partial<ModelStatus> = {}): ModelStatus {
  return {
    url: 'http://127.0.0.1:8080/v1',
    ok: true,
    checkedAt: '2026-01-01T00:00:00.000Z',
    model: SERVED,
    contextTokens: 32_768,
    contextSource: 'server',
    tools: true,
    sampling: {temperature: 1, topP: 0.95, minP: 0},
    ...overrides,
  };
}

const ids = (checks: ReturnType<typeof setupReport>['checks']): string[] =>
  checks.map((check) => check.id);

describe('the setup report', () => {
  it('is all green for the reference setup', () => {
    const report = setupReport(status());
    expect(report.checks.every((check) => check.state === 'ok')).toBe(true);
    expect(report.profile?.id).toBe('minicpm5-15b-a2p5b');
    expect(report.mode?.label).toBe('Thinking');
  });

  it('puts what a person must fix above what is already fine', () => {
    /*
     * Somebody opens this card because something is wrong. Three green lines above the
     * one sentence that matters is the failure this ordering exists to prevent.
     */
    const report = setupReport(status({tools: false, sampling: {minP: 0.05}}));
    expect(ids(report.checks).slice(0, 2)).toEqual(['tools', 'sampling']);
    expect(report.checks.at(-1)?.state).toBe('ok');
  });

  it('names the repetition trap with the number the server reported', () => {
    const report = setupReport(
      status({sampling: {temperature: 0.8, minP: 0.05}}),
    );
    const sampling = report.checks.find((check) => check.id === 'sampling');
    expect(sampling?.state).toBe('warn');
    expect(sampling?.owner).toBe('person');
    expect(sampling?.title).toContain('0.05');
    expect(sampling?.fix).toContain('--min-p 0');
  });

  it('does not claim a server is fine when it did not answer', () => {
    const report = setupReport(
      status({
        ok: false,
        error: 'Nothing answered at that address.',
        model: undefined,
      }),
    );
    const reachable = report.checks.find((check) => check.id === 'reachable');
    expect(reachable?.state).toBe('problem');
    expect(reachable?.fix).toContain('Start a model server');
    /*
     * And the command to start is there anyway. It used to live inside the matched
     * profile, which is the one thing a fresh install cannot have — so the window that
     * needed a launch line had none, and the person was told to go and find one.
     */
    expect(report.profile).toBeUndefined();
    expect(report.start.command).toContain('llama-server');
    expect(report.start.command).toContain('--jinja');
    expect(report.start.label).toContain('MiniCPM5');
    // And nothing else claims a pass: the window, tools and sampling are unknown.
    expect(ids(report.checks)).not.toContain('tools');
    expect(ids(report.checks)).not.toContain('sampling');
  });

  it('offers the same server whether one answered or not', () => {
    // The card draws one command block, so the reference cannot depend on a match.
    const down = setupReport(status({ok: false, model: undefined}));
    const up = setupReport(status({model: 'MiniCPM5-15B-A2.5B-Q4_K_M.gguf'}));
    expect(up.profile).not.toBeUndefined();
    expect(up.start.command).toBe(down.start.command);
    expect(up.start.notes).toEqual(down.start.notes);
  });

  it('says the window is an assumption when the server did not report one', () => {
    const report = setupReport(status({contextSource: 'settings'}));
    const window = report.checks.find((check) => check.id === 'window');
    expect(window?.state).toBe('warn');
    expect(window?.title).toContain('assumption');
  });

  it('treats an unrecognised model as a fact, not a fault', () => {
    const report = setupReport(status({model: 'Qwen3-32B-Q4_K_M.gguf'}));
    const model = report.checks.find((check) => check.id === 'model');
    expect(model?.state).toBe('unknown');
    expect(report.profile).toBeUndefined();
    expect(report.checks.some((check) => check.state === 'problem')).toBe(
      false,
    );
  });

  it('states the read limit it actually enforces', () => {
    // The card and the tool have to agree, which is why both come from the same file.
    const wide = setupReport(status({contextTokens: 32_768}));
    const narrow = setupReport(status({contextTokens: 8192}));
    expect(wide.readLimit).toBe(16_384);
    expect(narrow.readLimit).toBe(8192);
    expect(
      wide.checks.find((check) => check.id === 'read-limit')?.title,
    ).toContain('16 KB');
  });
});
