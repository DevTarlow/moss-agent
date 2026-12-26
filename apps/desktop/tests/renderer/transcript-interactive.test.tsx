// @vitest-environment jsdom
import {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {afterEach, describe, expect, it, vi} from 'vitest';

import type {
  PendingGate,
  QuestionRequested,
  RestoreResult,
  SessionEvent,
} from '@moss/core';

import {Transcript} from '../../src/renderer/Transcript';
import type {Live} from '../../src/renderer/useAgent';

(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT =
  true;

const SESSION = 's-int';
const AT = '2026-06-01T12:00:00.000Z';
const NO_LIVE: Live = {text: '', reasoning: ''};

let roots: Root[] = [];
let containers: HTMLElement[] = [];

async function mountTranscript(
  props: Partial<Parameters<typeof Transcript>[0]> & {events: SessionEvent[]},
): Promise<{container: HTMLElement; root: Root}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <Transcript
        gates={[]}
        live={NO_LIVE}
        scripted={false}
        onRetry={vi.fn()}
        onOpenSettings={vi.fn()}
        onAnswer={vi.fn()}
        {...props}
      />,
    );
  });
  return {container, root};
}

function buttonNamed(container: HTMLElement, text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(
    (b) =>
      b.textContent?.trim() === text || b.getAttribute('aria-label') === text,
  );
  if (found === undefined) {
    throw new Error(`button not found: ${text}`);
  }
  return found as HTMLButtonElement;
}

afterEach(() => {
  act(() => {
    for (const root of roots) {
      root.unmount();
    }
  });
  for (const container of containers) {
    container.remove();
  }
  roots = [];
  containers = [];
});

describe('Transcript interactive flows', () => {
  it('calls onAnswer for Approve and Decline on a pending gate', async () => {
    const onAnswer = vi.fn();
    const events: SessionEvent[] = [
      {
        id: 'c1',
        sessionId: SESSION,
        at: AT,
        turnId: 't1',
        type: 'tool.call',
        callId: 'call-1',
        tool: 'delete_file',
        args: {path: 'notes.txt'},
      },
    ];
    const gates: PendingGate[] = [
      {
        callId: 'call-1',
        tool: 'delete_file',
        args: {path: 'notes.txt'},
        hint: 'Delete notes.txt?',
      },
    ];
    const {container} = await mountTranscript({events, gates, onAnswer});
    await act(async () => {
      buttonNamed(container, 'Approve').click();
    });
    expect(onAnswer).toHaveBeenCalledWith('call-1', true);

    await act(async () => {
      buttonNamed(container, 'Decline').click();
    });
    expect(onAnswer).toHaveBeenCalledWith('call-1', false);
  });

  it('submits ask_user option and IME-safe freeform reply', async () => {
    const onAnswerQuestion = vi.fn();
    const questions: QuestionRequested[] = [
      {
        id: 'q1',
        sessionId: SESSION,
        at: AT,
        turnId: 't1',
        type: 'question.requested',
        callId: 'q-call-1',
        question: 'Which format?',
        options: ['JSON', 'TOML'],
        allowFreeform: true,
      },
    ];
    const {container} = await mountTranscript({
      events: [
        {
          id: 'u1',
          sessionId: SESSION,
          at: AT,
          turnId: 't1',
          type: 'user.message',
          text: 'Export config',
        },
      ],
      questions,
      onAnswerQuestion,
    });

    await act(async () => {
      buttonNamed(container, 'JSON').click();
    });
    expect(onAnswerQuestion).toHaveBeenCalledWith('q-call-1', 'JSON');

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Your reply"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      setter?.call(input, 'YAML');
      input.dispatchEvent(new Event('input', {bubbles: true}));
    });
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onAnswerQuestion).toHaveBeenCalledTimes(1);

    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onAnswerQuestion).toHaveBeenCalledWith('q-call-1', 'YAML');
  });

  it('prompts for confirmation when Undo reports file drift', async () => {
    const onUndo = vi.fn(
      async (_id: string, force?: boolean): Promise<RestoreResult> =>
        force === true
          ? {ok: true, restored: ['a.ts']}
          : {ok: false, drifted: true, message: 'a.ts changed since edit.'},
    );
    const events: SessionEvent[] = [
      {
        id: 'c1',
        sessionId: SESSION,
        at: AT,
        turnId: 't1',
        type: 'tool.call',
        callId: 'call-edit',
        tool: 'edit_file',
        args: {path: 'a.ts'},
      },
      {
        id: 'cp1',
        sessionId: SESSION,
        at: AT,
        turnId: 't1',
        type: 'checkpoint.created',
        checkpointId: 'ckpt-1',
        callId: 'call-edit',
        tool: 'edit_file',
        paths: ['a.ts'],
      },
    ];
    const {container} = await mountTranscript({events, onUndo});
    await act(async () => {
      buttonNamed(container, 'Undo').click();
    });
    expect(onUndo).toHaveBeenCalledWith('ckpt-1');
    expect(container.textContent).toContain('a.ts changed since edit.');

    await act(async () => {
      buttonNamed(container, 'Undo anyway').click();
    });
    expect(onUndo).toHaveBeenCalledWith('ckpt-1', true);
  });

  it('shows Ollama/LM Studio hints when offline and Back to parent for delegated traces', async () => {
    const onRetry = vi.fn();
    const offline = await mountTranscript({
      events: [],
      model: {
        url: 'http://127.0.0.1:8080/v1',
        ok: false,
        checkedAt: AT,
        error: 'connection refused',
      },
      onRetry,
    });
    expect(offline.container.textContent).toContain(
      'http://127.0.0.1:11434/v1',
    );
    expect(offline.container.textContent).toContain('http://127.0.0.1:1234/v1');
    await act(async () => {
      buttonNamed(offline.container, 'Test again').click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    const onOpenSession = vi.fn();
    const delegated = await mountTranscript({
      events: [
        {
          id: 'sc1',
          sessionId: 'child-1',
          at: AT,
          type: 'session.created',
          title: 'Subtask',
          kind: 'delegation',
          parentSessionId: 'parent-1',
        },
        {
          id: 'u1',
          sessionId: 'child-1',
          at: AT,
          turnId: 't1',
          type: 'user.message',
          text: 'Inspect module',
        },
      ],
      onOpenSession,
    });
    await act(async () => {
      buttonNamed(delegated.container, 'Back to parent').click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('parent-1');
  });

  it('does not force auto-scroll on re-render when user scrolled up during a gate, and offers Scroll to bottom', async () => {
    const events: SessionEvent[] = [
      {
        id: 'c1',
        sessionId: SESSION,
        at: AT,
        turnId: 't1',
        type: 'tool.call',
        callId: 'call-1',
        tool: 'delete_file',
        args: {path: 'notes.txt'},
      },
    ];
    const gates: PendingGate[] = [
      {callId: 'call-1', tool: 'delete_file', args: {path: 'notes.txt'}},
    ];
    const {container, root} = await mountTranscript({events, gates});
    const scroller = container.querySelector<HTMLDivElement>('.transcript')!;

    Object.defineProperty(scroller, 'scrollHeight', {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(scroller, 'clientHeight', {
      value: 400,
      configurable: true,
    });
    scroller.scrollTop = 100;

    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
    });

    const scrollBtn = buttonNamed(container, 'Scroll to bottom');
    expect(scrollBtn).toBeDefined();

    // Re-render with the SAME gate still open (e.g. parent re-renders or token arrives).
    await act(async () => {
      root.render(
        <Transcript
          events={events}
          gates={gates}
          live={{text: 'extra', reasoning: ''}}
          scripted={false}
          onRetry={vi.fn()}
          onOpenSettings={vi.fn()}
          onAnswer={vi.fn()}
        />,
      );
    });
    expect(scroller.scrollTop).toBe(100);

    await act(async () => {
      scrollBtn.click();
    });
    expect(scroller.scrollTop).toBe(1000);
  });

  it('renders reasoning-only assistant messages without empty prose or copy button', async () => {
    const events: SessionEvent[] = [
      {
        id: 'r1',
        sessionId: SESSION,
        at: AT,
        turnId: 't1',
        type: 'assistant.message',
        author: 'Moss',
        text: '',
        reasoning: 'Let me inspect the file first.',
        reasoningMs: 1200,
      },
      {
        id: 'r2',
        sessionId: SESSION,
        at: AT,
        turnId: 't1',
        type: 'assistant.message',
        author: 'Moss',
        text: '   ',
      },
    ];
    const {container} = await mountTranscript({events});
    const bubbles = container.querySelectorAll('.bubble-agent');
    expect(bubbles.length).toBe(1);
    expect(bubbles[0]?.className).toContain('bubble-thinking');
    expect(container.querySelector('.prose')).toBeNull();
    expect(
      container.querySelector('button[aria-label="Copy the answer"]'),
    ).toBeNull();
    expect(container.textContent).toContain('Let me inspect the file first.');
  });
});
