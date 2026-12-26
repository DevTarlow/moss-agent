// @vitest-environment jsdom
import {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {afterEach, describe, expect, it, vi} from 'vitest';

import type {BotProfile} from '@moss/core';

import {Composer} from '../../src/renderer/Composer';

(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT =
  true;

const BOTS: BotProfile[] = [
  {
    id: 'moss',
    name: 'Moss',
    role: 'Coordinator',
    avatar: {glyph: 'M', color: 'moss'},
    instructions: '',
    isMain: true,
    permissionPreset: 'ask-writes',
    enabledPlugins: [],
  },
  {
    id: 'ada',
    name: 'Ada',
    role: 'Code',
    avatar: {glyph: 'A', color: 'sky'},
    instructions: '',
    isMain: false,
    permissionPreset: 'ask-writes',
    enabledPlugins: [],
  },
];

let roots: Root[] = [];
let containers: HTMLElement[] = [];

async function mountComposer(props: {
  running?: boolean;
  planMode?: boolean;
  mentionBots?: readonly BotProfile[];
  onTogglePlan?: () => void;
  onSend?: (text: string) => void;
  onSteer?: (text: string) => void;
  onStop?: () => void;
}): Promise<{
  container: HTMLElement;
  textarea: HTMLTextAreaElement;
  onSend: ReturnType<typeof vi.fn>;
  onSteer: ReturnType<typeof vi.fn>;
  onStop: ReturnType<typeof vi.fn>;
  onTogglePlan: ReturnType<typeof vi.fn>;
}> {
  const onSend = props.onSend ? vi.fn(props.onSend) : vi.fn();
  const onSteer = props.onSteer ? vi.fn(props.onSteer) : vi.fn();
  const onStop = props.onStop ? vi.fn(props.onStop) : vi.fn();
  const onTogglePlan = props.onTogglePlan ? vi.fn(props.onTogglePlan) : vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <Composer
        running={props.running ?? false}
        planMode={props.planMode ?? false}
        mentionBots={props.mentionBots ?? []}
        onTogglePlan={onTogglePlan}
        onSend={onSend}
        onSteer={onSteer}
        onStop={onStop}
      />,
    );
  });
  const textarea = container.querySelector('textarea');
  if (textarea === null) {
    throw new Error('expected textarea');
  }
  return {container, textarea, onSend, onSteer, onStop, onTogglePlan};
}

async function typeText(el: HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', {bubbles: true}));
  });
}

async function key(
  el: HTMLElement,
  init: KeyboardEventInit,
): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    el.dispatchEvent(event);
  });
  return event;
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

describe('Composer', () => {
  it('sends on Enter and preserves newline on Shift+Enter', async () => {
    const {textarea, onSend} = await mountComposer({});
    await typeText(textarea, 'hello world');
    const shifted = await key(textarea, {key: 'Enter', shiftKey: true});
    expect(onSend).not.toHaveBeenCalled();
    expect(shifted.defaultPrevented).toBe(false);

    const enter = await key(textarea, {key: 'Enter', shiftKey: false});
    expect(enter.defaultPrevented).toBe(true);
    expect(onSend).toHaveBeenCalledWith('hello world');
    expect(textarea.value).toBe('');
  });

  it('guards Enter submit during IME composition (isComposing and keyCode 229)', async () => {
    const {textarea, onSend} = await mountComposer({});
    await typeText(textarea, 'こんにちは');

    await key(textarea, {key: 'Enter', isComposing: true});
    expect(onSend).not.toHaveBeenCalled();

    const ime229 = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ime229, 'keyCode', {value: 229});
    await act(async () => {
      textarea.dispatchEvent(ime229);
    });
    expect(onSend).not.toHaveBeenCalled();

    await key(textarea, {key: 'Enter'});
    expect(onSend).toHaveBeenCalledWith('こんにちは');
  });

  it('toggles Plan mode and shows Stop / Steer controls while running', async () => {
    const idle = await mountComposer({running: false, planMode: false});
    const planBtn =
      idle.container.querySelector<HTMLButtonElement>('.composer-toggle')!;
    expect(planBtn.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      planBtn.click();
    });
    expect(idle.onTogglePlan).toHaveBeenCalledTimes(1);

    const active = await mountComposer({running: true});
    const buttons = () =>
      [...active.container.querySelectorAll('button')].map((b) =>
        b.textContent?.trim(),
      );
    expect(buttons()).toContain('Stop');
    expect(buttons()).not.toContain('Steer');

    const stopBtn = [...active.container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Stop',
    )!;
    await act(async () => {
      stopBtn.click();
    });
    expect(active.onStop).toHaveBeenCalledTimes(1);

    await typeText(active.textarea, 'check tests instead');
    expect(buttons()).toContain('Steer');
    await key(active.textarea, {key: 'Enter'});
    expect(active.onSteer).toHaveBeenCalledWith('check tests instead');
    expect(active.onSend).not.toHaveBeenCalled();
  });

  it('wires combobox ARIA and inserts @Bot mentions on Enter/ArrowDown', async () => {
    const {container, textarea, onSend} = await mountComposer({
      mentionBots: BOTS,
    });
    expect(textarea.getAttribute('role')).toBe('combobox');
    expect(textarea.getAttribute('aria-expanded')).toBe('false');

    await typeText(textarea, 'ask @');
    expect(textarea.getAttribute('aria-expanded')).toBe('true');
    expect(textarea.getAttribute('aria-controls')).toBe('mention-listbox');
    expect(container.querySelector('#mention-listbox')).not.toBeNull();
    expect(textarea.getAttribute('aria-activedescendant')).toBe(
      'mention-opt-0',
    );

    await key(textarea, {key: 'ArrowDown'});
    expect(textarea.getAttribute('aria-activedescendant')).toBe(
      'mention-opt-1',
    );

    // Guard IME Enter inside mention popup too.
    await key(textarea, {key: 'Enter', isComposing: true});
    expect(textarea.value).toBe('ask @');

    await key(textarea, {key: 'Enter'});
    expect(textarea.value).toBe('ask @Ada ');
    expect(onSend).not.toHaveBeenCalled();
  });
});
