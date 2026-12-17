// @vitest-environment jsdom
import {act} from 'react';
import {createRoot} from 'react-dom/client';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {
  AdoptionNotice,
  adoptionNoticeText,
} from '../../src/renderer/AdoptionNotice';

(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT =
  true;

afterEach(() => {
  document.body.innerHTML = '';
});

describe('the previous-install notice', () => {
  it('names what a takeover copied', () => {
    const text = adoptionNoticeText({
      kind: 'copied',
      from: '/old/Moss Agent',
      entries: ['settings.json', 'memory.md', 'sessions', 'bots'],
    });
    expect(text).toContain('/old/Moss Agent');
    expect(text).toContain('settings');
    expect(text).toContain('memory');
    expect(text).toContain('sessions');
    expect(text).toContain('bots');
  });

  it('says why a skipped takeover was left alone', () => {
    expect(
      adoptionNoticeText({
        kind: 'left',
        reason: 'its settings were written by a newer build (version 9)',
      }),
    ).toContain('written by a newer build (version 9)');
  });

  it('renders a dismissible banner', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onDismiss = vi.fn();
    await act(async () => {
      root.render(
        <AdoptionNotice
          report={{
            kind: 'copied',
            from: '/old/Moss Agent',
            entries: ['settings.json', 'sessions'],
          }}
          onDismiss={onDismiss}
        />,
      );
    });
    expect(container.textContent).toContain('settings');
    expect(container.textContent).toContain('sessions');
    const dismiss = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss previous install notice"]',
    );
    expect(dismiss).not.toBeNull();
    await act(async () => {
      dismiss!.click();
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    act(() => {
      root.unmount();
    });
  });
});
