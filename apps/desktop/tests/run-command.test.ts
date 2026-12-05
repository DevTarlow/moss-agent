/**
 * The one child-process helper the computer driver runs.
 *
 * The failure this file exists for was reported from the real app: a
 * `write EPIPE` uncaught exception in the main process, raised by
 * `child.stdin.end()` when the backend had already exited. An unhandled `error`
 * on a child's stdin is not a rejected promise — it takes the whole main process
 * down, and Electron draws its "A JavaScript error occurred in the main process"
 * dialog over the app. The child closing first is the ordinary case for the
 * probes (`which`, `ydotool debug`, `dotool`), so it happened repeatedly.
 */
import {describe, expect, it} from 'vitest';

import {runCommand} from '../src/main/run-command.js';

/** Node itself, which is always present and costs nothing to start. */
const node = process.execPath;

describe('runCommand', () => {
  it('writes stdin, closes it, and answers the output', async () => {
    const result = await runCommand(
      node,
      ['-e', 'process.stdin.pipe(process.stdout)'],
      {timeoutMs: 5_000, stdin: 'hello from the parent\n'},
    );
    expect(result.stdout).toBe('hello from the parent\n');
    expect(result.stderr).toBe('');
  });

  it('answers a non-zero exit with the sentence and no stdin', async () => {
    await expect(
      runCommand(node, ['-e', 'process.exit(3)'], {timeoutMs: 5_000}),
    ).rejects.toThrow(/exited with 3/u);
  });

  it('does not crash when the child closes its input before the write', async () => {
    /*
     * The child closes its read end at once and only then exits, so the parent's
     * write fails with EPIPE while the child is still alive — the exact race
     * `which`, `ydotool debug` and `dotool` lose. The answer must be a rejected
     * promise naming the input, not an uncaught exception; the payload is large
     * enough that the write cannot fit in a pipe buffer and be forgotten.
     */
    const payload = 'moss\n'.repeat(200_000);
    await expect(
      runCommand(
        node,
        [
          '-e',
          'process.stdin.destroy(); setTimeout(() => process.exit(0), 300);',
        ],
        {timeoutMs: 5_000, stdin: payload},
      ),
    ).rejects.toThrow(/Could not send the action/u);
  });

  it('answers a command that does not exist rather than throwing', async () => {
    await expect(
      runCommand('marimo-command-that-does-not-exist', [], {timeoutMs: 5_000}),
    ).rejects.toThrow(/ENOENT/u);
  });

  it('stops a child that will not finish', async () => {
    await expect(
      runCommand(node, ['-e', 'setTimeout(() => {}, 10_000)'], {
        timeoutMs: 300,
      }),
    ).rejects.toThrow(/did not finish/u);
  });
});
