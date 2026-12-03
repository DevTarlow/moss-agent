/**
 * One plugin command, run with JSON on stdin and a bounded answer.
 *
 * There is no shell: the command and its arguments are separate, the working
 * directory is the plugin's folder, and the process group is killed on timeout
 * or Stop. A plugin command is arbitrary code with the person's permissions;
 * enabling the plugin is the consent, and the timeout is what keeps a hook from
 * holding a turn open forever.
 */
import {spawn} from 'node:child_process';

import type {PluginCommand} from '@marimo/protocol';

const MAX_STDIN = 1024 * 1024;
const MAX_STDOUT = 1024 * 1024;
const MAX_STDERR = 64 * 1024;

export interface CommandSuccess {
  ok: true;
  stdout: string;
}

export interface CommandFailure {
  ok: false;
  problem: string;
}

export type CommandResult = CommandSuccess | CommandFailure;

export function runPluginCommand(options: {
  cwd: string;
  command: PluginCommand;
  input: string;
  signal?: AbortSignal;
}): Promise<CommandResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted === true) {
      resolve({ok: false, problem: 'The command was stopped before it ran.'});
      return;
    }
    if (options.input.length > MAX_STDIN) {
      resolve({
        ok: false,
        problem: 'The input for this plugin command is too large.',
      });
      return;
    }

    const child = spawn(options.command.command, options.command.args, {
      cwd: options.cwd,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {...process.env, MARIMO_PLUGIN_COMMAND: options.command.command},
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let stopped = false;
    let exitFallback: NodeJS.Timeout | undefined;

    const finish = (result: CommandResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (exitFallback !== undefined) {
        clearTimeout(exitFallback);
      }
      options.signal?.removeEventListener('abort', abort);
      resolve(result);
    };

    const terminate = (): void => {
      try {
        if (child.pid === undefined) {
          return;
        }
        if (process.platform === 'win32') {
          child.kill('SIGKILL');
        } else {
          process.kill(-child.pid, 'SIGKILL');
        }
      } catch {
        child.kill('SIGKILL');
      }
    };

    const abort = (): void => {
      stopped = true;
      terminate();
      finish({ok: false, problem: 'The command was stopped.'});
    };

    const timer = setTimeout(() => {
      stopped = true;
      terminate();
      /*
       * `close` waits for stdout and stderr to drain, and a grandchild can keep
       * them open after this process was killed. Settling here rather than only
       * from `close` is what keeps that pipe from holding the turn — and the
       * one-turn lock — forever.
       */
      finish({
        ok: false,
        problem: `The command did not finish within ${String(options.command.timeoutMs)} ms.`,
      });
    }, options.command.timeoutMs);

    options.signal?.addEventListener('abort', abort, {once: true});

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_STDOUT) {
        stdout += chunk.toString('utf8');
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR) {
        stderr += chunk.toString('utf8');
      }
    });
    /*
     * A command that exits without reading stdin is normal — a deny decision
     * does not need the tool arguments — and the write would otherwise raise an
     * EPIPE nobody is listening for.
     */
    child.stdin?.on('error', () => undefined);
    child.on('error', (error) => {
      finish({
        ok: false,
        problem: `Could not run "${options.command.command}": ${error.message}`,
      });
    });
    const resultFor = (code: number | null): CommandResult => {
      if (stopped) {
        return {
          ok: false,
          problem:
            options.signal?.aborted === true
              ? 'The command was stopped.'
              : `The command did not finish within ${String(options.command.timeoutMs)} ms.`,
        };
      }
      if (code !== 0) {
        const first = stderr.split('\n')[0]?.trim() ?? '';
        return {
          ok: false,
          problem:
            `The command exited with code ${String(code)}` +
            (first.length === 0 ? '.' : `: ${first}`),
        };
      }
      return {ok: true, stdout: stdout.slice(0, MAX_STDOUT)};
    };
    child.on('close', (code) => {
      finish(resultFor(code));
    });
    /*
     * `close` can be held open by a pipe a grandchild inherited. `exit` is the
     * process itself ending; after a short grace period — long enough for the
     * ordinary case where `close` is one tick away — settle from it, so a
     * command that finished cannot keep its caller waiting on somebody else's
     * descriptor.
     */
    child.on('exit', (code) => {
      if (settled) {
        return;
      }
      exitFallback = setTimeout(() => {
        finish(resultFor(code));
      }, 100);
    });

    child.stdin?.end(options.input);
  });
}
