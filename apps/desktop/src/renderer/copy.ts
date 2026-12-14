/**
 * Copying, without a permission prompt.
 *
 * The window is the only writer here — nothing a person copies changes a file — and a
 * clipboard prompt in front of "paste this command" would stand in the way of the one
 * thing a first window asks them to do. Shared rather than written twice, because the
 * setup card and the first-run panel offer the same command.
 */
export function copyText(text: string): void {
  void navigator.clipboard.writeText(text).catch(() => undefined);
}
