/*
 * `pnpm dev`: the renderer from Vite, the main process from the build.
 *
 * The two halves have different lifetimes — only the renderer is hot — so this
 * starts Vite first, then Electron pointed at it, and closes the server when the
 * window does. Nothing here watches the main process: a save under `src/main`
 * changes nothing until the app is restarted, which is the one thing about this
 * loop worth knowing.
 *
 * `MOSS_NO_SANDBOX=1` passes `--no-sandbox` through, for a container whose SUID
 * helper is missing. `scripts/launch.mjs` holds that rule for every launcher, so a
 * check cannot end up asking for it and not passing it on.
 */
import {spawn} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import electronPath from 'electron';
import {createServer} from 'vite';

import {withSandboxFlag} from './launch.mjs';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEV_PORT = 5273;

const server = await createServer({
  configFile: resolve(appRoot, 'vite.config.ts'),
  root: appRoot,
});
await server.listen();
server.printUrls();

const args = withSandboxFlag(['.']);

const child = spawn(electronPath, args, {
  cwd: appRoot,
  stdio: 'inherit',
  env: {
    ...process.env,
    MOSS_DEV_SERVER: `http://localhost:${DEV_PORT}`,
  },
});

let closing = false;
const shutdown = async (code) => {
  if (closing) {
    return;
  }
  closing = true;
  await server.close();
  process.exit(code ?? 0);
};

child.on('exit', (code) => {
  void shutdown(code ?? 0);
});
child.on('error', (error) => {
  console.error('Electron did not start:', error.message);
  void shutdown(1);
});
process.on('SIGINT', () => {
  child.kill('SIGINT');
});
process.on('SIGTERM', () => {
  child.kill('SIGTERM');
});
