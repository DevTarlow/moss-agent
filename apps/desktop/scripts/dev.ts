/**
 * The development launcher.
 *
 * Compiles the main process, preload and runner, starts Vite for the renderer,
 * and opens Electron pointed at the dev server. The point of doing it in one
 * command is that the three parts have to agree: a preload that was not rebuilt
 * fails in a way that looks like a renderer bug, and a main process started
 * before Vite is ready opens a window that never paints.
 *
 * The environment is passed through deliberately, so `MARIMO_USER_DATA_DIR`
 * works here exactly as it does everywhere else.
 */
import {spawn} from 'node:child_process';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import electronPath from 'electron';
import {createServer} from 'vite';

const appRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * How long the app gets to stop on its own before it is killed.
 *
 * The app holds its quit while the agent stops — MCP children, a conversation
 * mid-write — so one `kill` is a request rather than a guarantee. A launcher with
 * no deadline is the trap `app-process.mjs` documents: one native dialog, one
 * held turn, and Ctrl+C does nothing at all, the app keeps the single-instance
 * lock and the command never returns.
 */
const STOP_GRACE_MS = 6_000;

async function main(): Promise<void> {
  const server = await createServer({
    configFile: join(appRoot, 'vite.config.ts'),
  });
  await server.listen();

  const url = server.resolvedUrls?.local[0];
  if (url === undefined) {
    throw new Error('Vite did not report a local URL to load.');
  }

  server.printUrls();

  const child = spawn(electronPath as unknown as string, [appRoot], {
    stdio: 'inherit',
    env: {...process.env, MARIMO_DEV_SERVER_URL: url},
  });

  /** Whether the app is being stopped on purpose, rather than having exited. */
  let stopping = false;

  const close = async (code: number | null): Promise<void> => {
    /*
     * The app's own exit code is kept when it left by itself, so a crash at
     * launch is still a failure. A stop that was asked for is a normal end, and
     * reporting it as one is what keeps a dev loop from looking broken to
     * whatever is watching it.
     */
    await server.close().catch(() => undefined);
    process.exit(stopping ? 0 : (code ?? 0));
  };

  child.on('close', (code) => {
    void close(code);
  });

  const stop = (): void => {
    if (stopping) {
      // The second Ctrl+C is somebody saying the first did nothing.
      child.kill('SIGKILL');
      return;
    }
    stopping = true;
    console.log('Stopping the app…');
    // SIGTERM is the graceful path: the app stops its agent, then quits.
    child.kill();
    setTimeout(() => {
      child.kill('SIGKILL');
    }, STOP_GRACE_MS);
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, stop);
  }
}

await main();
