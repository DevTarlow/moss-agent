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

    const finish = (result: CommandResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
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
    };

    const timer = setTimeout(() => {
      stopped = true;
      terminate();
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
    child.on('close', (code) => {
      if (stopped) {
        finish({
          ok: false,
          problem: options.signal?.aborted === true
            ? 'The command was stopped.'
            : `The command did not finish within ${String(options.command.timeoutMs)} ms.`,
        });
        return;
      }
      if (code !== 0) {
        const first = stderr.split('\n')[0]?.trim() ?? '';
        finish({
          ok: false,
          problem:
            `The command exited with code ${String(code)}` +
            (first.length === 0 ? '.' : `: ${first}`),
        });
        return;
      }
      finish({ok: true, stdout: stdout.slice(0, MAX_STDOUT)});
    });

    child.stdin?.end(options.input);
  });
}
