/**
 * One child process, with bounded output, optional stdin and a stop signal.
 *
 * `execFile` cannot write to stdin, and two of the input backends read their
 * action from it, so the computer driver needs a real `spawn` with a pipe. The
 * helper lives here rather than inside `computer.ts` because it is the one part
 * of that file that can be tested without Electron — and because its failure
 * mode is a crash in the main process rather than a wrong click.
 *
 * **A child may close its input before the write lands.** `which xdotool`,
 * `ydotool debug` and `dotool` all exit quickly, and a spawn that has already
 * ended turns the write into `EPIPE` on the stdin socket. An unhandled `error`
 * event there is not a rejected promise — it is an uncaught exception in the
 * main process, which Electron reports as a JavaScript error dialog over the
 * app. So the stdin failure is recorded and folded into the answer: an action
 * whose input never arrived is a failure, even if the child happened to exit 0.
 */
import {spawn} from 'node:child_process';

/** The most stdout or stderr one child may return, in bytes. */
const COMMAND_MAX_BUFFER = 1024 * 1024;

export interface RunOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Written to the child's stdin, which is then closed. */
  stdin?: string;
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

export function runCommand(
  file: string,
  args: readonly string[],
  options: RunOptions,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {stdio: ['pipe', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    /** The first stdin failure, if the child closed its input before we wrote. */
    let stdinFailure: Error | undefined;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onAbort !== undefined) {
        options.signal?.removeEventListener('abort', onAbort);
      }
      if (error === undefined) {
        resolve({stdout, stderr});
      } else {
        reject(error);
      }
    };
    onAbort = (): void => {
      child.kill('SIGKILL');
      finish(new Error('The action was stopped.'));
    };
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(
        new Error(`${file} did not finish in ${String(options.timeoutMs)}ms.`),
      );
    }, options.timeoutMs);
    options.signal?.addEventListener('abort', onAbort, {once: true});
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < COMMAND_MAX_BUFFER) {
        stdout += chunk;
      }
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < COMMAND_MAX_BUFFER) {
        stderr += chunk;
      }
    });
    /*
     * Registered before the write, because the failure arrives as an event on
     * this stream and an unhandled one takes the process with it. The close
     * handler decides the answer; this only remembers that the input did not
     * land, so an exit of 0 cannot be read as "the action ran".
     */
    child.stdin?.on('error', (error) => {
      stdinFailure ??= error;
    });
    child.on('error', (error) => {
      finish(error);
    });
    child.on('close', (code) => {
      if (code === 0 && stdinFailure === undefined) {
        finish();
        return;
      }
      if (code === 0) {
        finish(
          new Error(
            `Could not send the action to ${file}: ${stdinFailure?.message ?? 'the process closed its input.'}`,
          ),
        );
        return;
      }
      finish(
        new Error(
          stderr.trim().length > 0
            ? stderr.trim().slice(0, 300)
            : `${file} exited with ${String(code)}.`,
        ),
      );
    });
    child.stdin?.end(options.stdin ?? '');
  });
}
