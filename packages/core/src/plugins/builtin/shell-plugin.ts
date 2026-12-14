/**
 * First-party `plugin-shell`: gated shell command execution (`run_command`) started
 * inside the conversation's Space folder.
 *
 * Opt-in only (`defaultEnabled: false`). Every invocation is gated by `needsApproval: () => true`
 * (even under `workspace-auto` — see `policy.ts`). The folder is only the starting
 * directory: the command runs as the user and can reach anything that account can,
 * so the approval card says so plainly. It strips sensitive environment variables so
 * secrets in the host environment cannot leak to child commands, kills the entire
 * process group on timeout or abort, and caps captured stdout/stderr proportionally to
 * the model's context window.
 */
import {spawn} from 'node:child_process';
import {z} from 'zod';

import {failed, ok} from '../../tools/contract.js';
import {readLimitBytes} from '../../tools/limits.js';
import type {MossPlugin} from '../kernel.js';

export const SHELL_PLUGIN_NAME = 'plugin-shell';

const DEFAULT_TIMEOUT_SECONDS = 30;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 120;
const MAX_OUTPUT_BYTES = 32_768;
const MIN_OUTPUT_BYTES = 2_048;

const SENSITIVE_ENV_PATTERN =
  /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|PRIVATE)(?:$|_)|^(?:AWS|OPENAI|ANTHROPIC|GEMINI|GOOGLE_APPLICATION|DISCORD|SLACK|TELEGRAM|FIREBASE|GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN)/i;

/** Returns a sanitized copy of `env` with secret-shaped variables removed. */
export function sanitizeShellEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    if (SENSITIVE_ENV_PATTERN.test(key)) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

export interface ShellRunResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
  truncatedBytes: number;
}

/**
 * Executes a shell command starting in `cwd`, killing the whole process group on
 * timeout or abort and capping captured output to `maxBytes`. This is not an OS
 * sandbox: the child inherits the user's filesystem and network access.
 */
export function runShellCommand(input: {
  command: string;
  cwd: string;
  timeoutMs: number;
  maxBytes: number;
  signal: AbortSignal;
  env?: Record<string, string>;
}): Promise<ShellRunResult> {
  return new Promise((resolve, reject) => {
    if (input.signal.aborted) {
      resolve({
        exitCode: null,
        timedOut: false,
        aborted: true,
        stdout: '',
        stderr: '',
        truncatedBytes: 0,
      });
      return;
    }

    const isWin = process.platform === 'win32';
    const shell = isWin ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh';
    const shellArgs = isWin ? ['/d', '/s', '/c', input.command] : ['-c', input.command];

    const child = spawn(shell, shellArgs, {
      cwd: input.cwd,
      env: input.env ?? sanitizeShellEnv(),
      detached: !isWin,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let truncatedBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const killTree = (): void => {
      const pid = child.pid;
      if (pid === undefined) {
        return;
      }
      if (!isWin) {
        try {
          process.kill(-pid, 'SIGKILL');
          return;
        } catch {
          // Process group already exited; fall through to direct kill.
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited child.
      }
    };

    const appendChunk = (target: Buffer[], chunk: Buffer): void => {
      const remaining = input.maxBytes - totalBytes;
      if (remaining <= 0) {
        truncatedBytes += chunk.length;
        return;
      }
      if (chunk.length <= remaining) {
        target.push(chunk);
        totalBytes += chunk.length;
      } else {
        target.push(chunk.subarray(0, remaining));
        totalBytes += remaining;
        truncatedBytes += chunk.length - remaining;
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => appendChunk(stdoutChunks, chunk));
    child.stderr?.on('data', (chunk: Buffer) => appendChunk(stderrChunks, chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, input.timeoutMs);

    const onAbort = (): void => {
      aborted = true;
      killTree();
    };
    input.signal.addEventListener('abort', onAbort, {once: true});

    const cleanup = (): void => {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
    };

    child.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        timedOut,
        aborted,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        truncatedBytes,
      });
    });
  });
}

export const shellPlugin: MossPlugin = {
  name: SHELL_PLUGIN_NAME,
  version: '1.0.0',
  description:
    'Adds gated shell command execution (`run_command`) that starts in the active Space folder but can access the host as your user. Every command pauses for your approval, strips secret env vars, and enforces a timeout and output cap.',

  apply(ctx) {
    ctx.registerTool({
      name: 'run_command',
      description:
        'Run a shell command starting in the active Space folder (for example tests, linters, or git status). ' +
        'It runs with your user account\'s access to the host, not confined to the Space. ' +
        'Every command requires explicit user approval before running and is bounded by a timeout and output cap.',
      parameters: z.object({
        command: z
          .string()
          .min(1)
          .max(4000)
          .describe('The shell command to run inside the active Space folder.'),
        timeoutSeconds: z
          .number()
          .int()
          .min(MIN_TIMEOUT_SECONDS)
          .max(MAX_TIMEOUT_SECONDS)
          .optional()
          .describe('Maximum seconds to allow before terminating the command (default 30, max 120).'),
      }),
      needsApproval: () => true,
      requiresWorkspace: true,
      execute: async (args, context) => {
        if (context.workspaceRoot.length === 0) {
          return failed(
            'run_command requires an active Space folder. Choose or add a Space first.',
          );
        }
        const command = typeof args.command === 'string' ? args.command.trim() : '';
        if (command.length === 0) {
          return failed('run_command requires a non-empty command.');
        }
        const rawTimeout =
          typeof args.timeoutSeconds === 'number' && Number.isFinite(args.timeoutSeconds)
            ? Math.round(args.timeoutSeconds)
            : DEFAULT_TIMEOUT_SECONDS;
        const timeoutSeconds = Math.min(
          MAX_TIMEOUT_SECONDS,
          Math.max(MIN_TIMEOUT_SECONDS, rawTimeout),
        );
        const maxBytes = Math.max(
          MIN_OUTPUT_BYTES,
          Math.min(MAX_OUTPUT_BYTES, readLimitBytes(context.contextTokens)),
        );

        try {
          const res = await runShellCommand({
            command,
            cwd: context.workspaceRoot,
            timeoutMs: timeoutSeconds * 1000,
            maxBytes,
            signal: context.signal,
          });
          const parts: string[] = [];
          if (res.stdout.length > 0) {
            parts.push(res.stdout.trimEnd());
          }
          if (res.stderr.length > 0) {
            parts.push(`[stderr]\n${res.stderr.trimEnd()}`);
          }
          if (res.truncatedBytes > 0) {
            parts.push(
              `[output truncated: omitted ${String(res.truncatedBytes)} additional bytes to fit the context window]`,
            );
          }
          const body = parts.join('\n').trim() || '(no output)';

          if (res.aborted) {
            return failed(`Command stopped by user.\n${body}`);
          }
          if (res.timedOut) {
            return failed(
              `Command timed out after ${String(timeoutSeconds)}s.\n${body}`,
            );
          }
          if (res.exitCode !== 0) {
            return failed(
              `Command exited with code ${String(res.exitCode ?? 'unknown')}.\n${body}`,
            );
          }
          return ok(body);
        } catch (err) {
          return failed(
            `Could not start command: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    });
  },
};
