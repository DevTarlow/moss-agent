// @vitest-environment jsdom
import {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';

import {ConfirmDialog, type ConfirmRequest} from '../../src/renderer/ConfirmDialog';

(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT =
  true;

let roots: Root[] = [];
let containers: HTMLElement[] = [];

beforeAll(() => {
  if (typeof HTMLDialogElement !== 'undefined') {
    if (typeof HTMLDialogElement.prototype.showModal !== 'function') {
      HTMLDialogElement.prototype.showModal = function showModal(
        this: HTMLDialogElement,
      ) {
        this.open = true;
      };
    }
    if (typeof HTMLDialogElement.prototype.close !== 'function') {
      HTMLDialogElement.prototype.close = function close(
        this: HTMLDialogElement,
        returnValue?: string,
      ) {
        this.open = false;
        this.returnValue = returnValue ?? '';
        this.dispatchEvent(new Event('close'));
      };
    }
  }
});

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

async function mountConfirm(
  request: ConfirmRequest,
  onDecide: (confirmed: boolean) => void,
): Promise<HTMLDialogElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<ConfirmDialog request={request} onDecide={onDecide} />);
  });
  const dialog = container.querySelector('dialog');
  if (dialog === null) {
    throw new Error('expected dialog element');
  }
  return dialog;
}

describe('ConfirmDialog', () => {
  const baseRequest: ConfirmRequest = {
    id: 1,
    title: 'Delete "hello"?',
    path: '/home/tarlow/.local/share/Moss Agent Dev/sessions/abc.jsonl',
    notes: [
      'The conversation and everything said in it are removed for good. There is no bin to get it back from — "Archive" hides it instead and keeps the file.',
    ],
    confirmLabel: 'Delete the conversation',
    cancelLabel: 'Keep it',
    danger: true,
  };

  it('opens as a native modal dialog, focuses the safe action, and links accessible labels', async () => {
    const onDecide = vi.fn();
    const dialog = await mountConfirm(baseRequest, onDecide);

    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute('role')).toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBeNull();

    const labelledBy = dialog.getAttribute('aria-labelledby');
    const describedBy = dialog.getAttribute('aria-describedby');
    expect(labelledBy).toBeTruthy();
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)?.textContent).toBe(
      'Delete "hello"?',
    );
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      baseRequest.path,
    );

    const buttons = [...dialog.querySelectorAll('button')];
    const cancel = buttons.find((b) => b.value === 'cancel');
    const confirm = buttons.find((b) => b.value === 'confirm');
    expect(cancel).toBeDefined();
    expect(confirm).toBeDefined();
    expect(document.activeElement).toBe(cancel);
    expect(confirm?.className).toContain('button-danger');
  });

  it('resolves true when the destructive button is clicked and resets returnValue', async () => {
    const onDecide = vi.fn();
    const dialog = await mountConfirm(baseRequest, onDecide);
    const confirm = dialog.querySelector<HTMLButtonElement>(
      'button[value="confirm"]',
    )!;

    await act(async () => {
      confirm.click();
    });

    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith(true);
    expect(dialog.returnValue).toBe('');
  });

  it('resolves false when the safe button is clicked', async () => {
    const onDecide = vi.fn();
    const dialog = await mountConfirm(baseRequest, onDecide);
    const cancel = dialog.querySelector<HTMLButtonElement>(
      'button[value="cancel"]',
    )!;

    await act(async () => {
      cancel.click();
    });

    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith(false);
    expect(dialog.returnValue).toBe('');
  });

  it('treats Escape / backdrop close (empty returnValue) as cancellation', async () => {
    const onDecide = vi.fn();
    const dialog = await mountConfirm(
      {...baseRequest, id: 2, path: undefined, danger: false},
      onDecide,
    );

    const confirm = dialog.querySelector<HTMLButtonElement>(
      'button[value="confirm"]',
    )!;
    expect(confirm.className).toContain('button-primary');
    expect(dialog.querySelector('.confirm-path')).toBeNull();

    await act(async () => {
      dialog.close();
    });

    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith(false);
    expect(dialog.returnValue).toBe('');
  });
});
